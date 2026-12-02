import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSupabaseListingRepository,
  ListingQueryError,
  toPublishResult,
} from '../src/services/supabaseListingRepository.ts';

const ORG_ID = 'b0000000-0000-4000-8000-000000000099';
const LISTING_ID = '11111111-2222-4333-8444-555555555555';
const CATEGORY_ID = 'f444f2aa-461f-4e0b-8c6f-6395ee98993b';
const VENUE_ID = 'c0000000-0000-4000-8000-000000000006';

const ERROR_CODES = [
  'validation',
  'weekly_cap_reached',
  'posting_revoked',
  'organizer_content_disabled',
  'not_member',
  'network',
  'unknown',
];

const eventInput = (overrides = {}) => ({
  organizerId: ORG_ID,
  requestKey: '99999999-8888-4777-8666-555555555555',
  title: 'Author reading',
  description: 'Meet a local author.',
  listingUrl: null,
  location: { venueId: null, streetAddress: '1 Main St, Amherst' },
  categoryIds: [CATEGORY_ID],
  startsAt: '2026-12-05T23:00:00.000Z',
  endsAt: null,
  timezone: 'America/New_York',
  ...overrides,
});

const dealInput = () => ({
  organizerId: ORG_ID,
  requestKey: '99999999-8888-4777-8666-555555555555',
  title: '10% off',
  description: 'Students save.',
  listingUrl: null,
  location: { venueId: VENUE_ID, streetAddress: null },
  categoryId: CATEGORY_ID,
  validFrom: '2026-12-01T05:00:00.000Z',
  validUntil: '2026-12-31T05:00:00.000Z',
  terms: 'Show a student ID.',
  eligibilityNote: null,
});

/** A fake RpcCaller that records calls and answers with one canned response. */
function fakeRpc(response) {
  const calls = [];
  const rpc = async (fn, args) => {
    calls.push({ fn, args });
    if (typeof response === 'function') return response(fn, args);
    return response;
  };
  return { rpc, calls };
}

const ok = (data) => ({ data, error: null });
const failed = (error) => ({ data: null, error });

// ---------------------------------------------------------------------------
// toPublishResult

test('toPublishResult maps a success object', () => {
  assert.deepEqual(
    toPublishResult({ ok: true, listingId: LISTING_ID, remainingThisWeek: 2 }, null),
    { ok: true, listingId: LISTING_ID, remainingThisWeek: 2 },
  );
  assert.equal(toPublishResult({ ok: true, listingId: LISTING_ID, remainingThisWeek: 0 }, null).remainingThisWeek, 0);
});

test('toPublishResult passes every known error code through with its message', () => {
  for (const code of ERROR_CODES) {
    assert.deepEqual(toPublishResult({ ok: false, code, message: `msg ${code}` }, null), {
      ok: false,
      code,
      message: `msg ${code}`,
    });
  }
});

test('toPublishResult keeps string field errors and drops the rest', () => {
  const result = toPublishResult(
    {
      ok: false,
      code: 'validation',
      message: 'Some fields need changes.',
      fieldErrors: { title: 'Add a title.', startsAt: 3, location: null, endsAt: '' },
    },
    null,
  );
  assert.deepEqual(result, {
    ok: false,
    code: 'validation',
    message: 'Some fields need changes.',
    fieldErrors: { title: 'Add a title.' },
  });
  const empty = toPublishResult({ ok: false, code: 'validation', message: 'm', fieldErrors: {} }, null);
  assert.equal('fieldErrors' in empty, false);
  const notAnObject = toPublishResult({ ok: false, code: 'validation', message: 'm', fieldErrors: ['x'] }, null);
  assert.equal('fieldErrors' in notAnObject, false);
});

test('toPublishResult turns an unknown or missing error code into unknown', () => {
  for (const code of ['not_found', 'toString', '', 7, null, undefined]) {
    const result = toPublishResult({ ok: false, code, message: 'm' }, null);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'unknown');
  }
  const noMessage = toPublishResult({ ok: false, code: 'validation' }, null);
  assert.equal(noMessage.code, 'validation');
  assert.equal(typeof noMessage.message, 'string');
});

test('toPublishResult treats malformed data as unknown', () => {
  const malformed = [
    null,
    undefined,
    'ok',
    42,
    [],
    {},
    { ok: 'true' },
    { ok: true },
    { ok: true, listingId: 'not-a-uuid', remainingThisWeek: 1 },
    { ok: true, listingId: LISTING_ID },
    { ok: true, listingId: LISTING_ID, remainingThisWeek: -1 },
    { ok: true, listingId: LISTING_ID, remainingThisWeek: 1.5 },
    { ok: true, listingId: LISTING_ID, remainingThisWeek: '2' },
  ];
  for (const data of malformed) {
    const result = toPublishResult(data, null);
    assert.equal(result.ok, false, JSON.stringify(data));
    assert.equal(result.code, 'unknown', JSON.stringify(data));
  }
});

test('toPublishResult maps fetch-style failures to network', () => {
  const networkErrors = [
    { message: 'TypeError: Failed to fetch' },
    { message: 'TypeError: Network request failed' },
    { message: 'TypeError: fetch failed' },
    { message: 'connect ECONNREFUSED 127.0.0.1:54321' },
    { message: 'Something went wrong', name: 'TypeError: Failed to fetch' },
    { message: 'anything', status: 0 },
  ];
  for (const error of networkErrors) {
    assert.equal(toPublishResult(null, error).code, 'network', JSON.stringify(error));
  }
  assert.equal(toPublishResult(null, { message: 'anything' }, 0).code, 'network');
  assert.equal(toPublishResult(null, { message: 'anything' }, 0).ok, false);
});

test('toPublishResult maps other database errors to unknown', () => {
  const errors = [
    { message: 'function public.publish_organizer_deal(jsonb) does not exist', code: 'PGRST202' },
    { message: 'permission denied for function publish_organizer_event' },
    { message: 'JWT expired', status: 401 },
    { message: 'boom', status: 500 },
  ];
  for (const error of errors) {
    const result = toPublishResult(null, error, error.status);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'unknown', error.message);
  }
});

test('toPublishResult ignores data when there is an error', () => {
  const result = toPublishResult({ ok: true, listingId: LISTING_ID, remainingThisWeek: 1 }, { message: 'boom' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unknown');
});

// ---------------------------------------------------------------------------
// publishEvent / publishDeal

test('publishEvent calls publish_organizer_event with the input as p_input', async () => {
  const { rpc, calls } = fakeRpc(ok({ ok: true, listingId: LISTING_ID, remainingThisWeek: 1 }));
  const repo = createSupabaseListingRepository(rpc);
  const input = eventInput();
  assert.deepEqual(await repo.publishEvent(input), { ok: true, listingId: LISTING_ID, remainingThisWeek: 1 });
  assert.deepEqual(calls, [{ fn: 'publish_organizer_event', args: { p_input: input } }]);
});

test('publishDeal calls publish_organizer_deal with the input as p_input', async () => {
  const { rpc, calls } = fakeRpc(ok({ ok: true, listingId: LISTING_ID, remainingThisWeek: 0 }));
  const repo = createSupabaseListingRepository(rpc);
  const input = dealInput();
  assert.deepEqual(await repo.publishDeal(input), { ok: true, listingId: LISTING_ID, remainingThisWeek: 0 });
  assert.deepEqual(calls, [{ fn: 'publish_organizer_deal', args: { p_input: input } }]);
});

test('publishEvent passes every server error code through, including field errors', async () => {
  for (const code of ERROR_CODES) {
    const data = { ok: false, code, message: `msg ${code}`, fieldErrors: { title: 'Add a title.' } };
    const repo = createSupabaseListingRepository(fakeRpc(ok(data)).rpc);
    assert.deepEqual(await repo.publishEvent(eventInput()), data);
  }
});

test('publishEvent maps an unknown server code to unknown', async () => {
  const repo = createSupabaseListingRepository(fakeRpc(ok({ ok: false, code: 'not_found', message: 'gone' })).rpc);
  const result = await repo.publishEvent(eventInput());
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unknown');
});

test('publishEvent maps malformed data to unknown', async () => {
  for (const data of [null, [], { ok: true }, { ok: true, listingId: 'x', remainingThisWeek: 1 }]) {
    const repo = createSupabaseListingRepository(fakeRpc(ok(data)).rpc);
    const result = await repo.publishEvent(eventInput());
    assert.equal(result.ok, false);
    assert.equal(result.code, 'unknown');
  }
});

test('publish maps network-like errors to network and other errors to unknown', async () => {
  const network = createSupabaseListingRepository(fakeRpc(failed({ message: 'TypeError: Failed to fetch' })).rpc);
  assert.equal((await network.publishEvent(eventInput())).code, 'network');
  assert.equal((await network.publishDeal(dealInput())).code, 'network');

  const noStatus = createSupabaseListingRepository(fakeRpc({ data: null, error: { message: 'x' }, status: 0 }).rpc);
  assert.equal((await noStatus.publishEvent(eventInput())).code, 'network');

  const missingFn = createSupabaseListingRepository(
    fakeRpc({ data: null, error: { message: 'Could not find the function public.publish_organizer_deal', code: 'PGRST202' }, status: 404 }).rpc,
  );
  const result = await missingFn.publishDeal(dealInput());
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unknown');
});

test('publish never throws, even when the caller rejects', async () => {
  const network = createSupabaseListingRepository(async () => {
    throw new TypeError('Network request failed');
  });
  const result = await network.publishEvent(eventInput());
  assert.equal(result.ok, false);
  assert.equal(result.code, 'network');

  const crash = createSupabaseListingRepository(() => {
    throw new Error('sync boom');
  });
  assert.equal((await crash.publishDeal(dealInput())).code, 'unknown');

  const weird = createSupabaseListingRepository(async () => {
    throw 'a string';
  });
  assert.equal((await weird.publishEvent(eventInput())).code, 'unknown');

  const empty = createSupabaseListingRepository(async () => undefined);
  assert.equal((await empty.publishEvent(eventInput())).code, 'unknown');
});

// ---------------------------------------------------------------------------
// reads

test('listCategories maps rows', async () => {
  const { rpc, calls } = fakeRpc(
    ok([
      { id: CATEGORY_ID, name: 'Talks & Lectures', slug: 'talks-lectures' },
      { id: 'd0000000-0000-4000-8000-000000000002', name: 'Arts & Culture', slug: 'arts-culture', extra: 1 },
    ]),
  );
  const repo = createSupabaseListingRepository(rpc);
  assert.deepEqual(await repo.listCategories(), [
    { id: CATEGORY_ID, name: 'Talks & Lectures', slug: 'talks-lectures' },
    { id: 'd0000000-0000-4000-8000-000000000002', name: 'Arts & Culture', slug: 'arts-culture' },
  ]);
  assert.deepEqual(calls, [{ fn: 'listing_categories', args: {} }]);
});

test('listCategories throws ListingQueryError on errors and bad rows', async () => {
  const bad = [
    failed({ message: 'boom' }),
    ok(null),
    ok({}),
    ok([{ id: 'nope', name: 'x', slug: 'x' }]),
    ok([{ id: CATEGORY_ID, name: '', slug: 'x' }]),
    ok([{ id: CATEGORY_ID, name: 'x' }]),
    ok(['row']),
  ];
  for (const response of bad) {
    const repo = createSupabaseListingRepository(fakeRpc(response).rpc);
    await assert.rejects(() => repo.listCategories(), ListingQueryError);
  }
});

test('searchVenues returns [] for blank queries without calling the database', async () => {
  const { rpc, calls } = fakeRpc(ok([]));
  const repo = createSupabaseListingRepository(rpc);
  assert.deepEqual(await repo.searchVenues(''), []);
  assert.deepEqual(await repo.searchVenues('   \t\n'), []);
  assert.equal(calls.length, 0);
});

test('searchVenues sends the trimmed query with a limit of 10 and maps rows', async () => {
  const { rpc, calls } = fakeRpc(
    ok([
      { id: VENUE_ID, name: 'Jones Library', address_line_1: '43 Amity St' },
      { id: 'c0000000-0000-4000-8000-000000000001', name: 'Student Union', address_line_1: null },
      { id: 'not-a-uuid', name: 'Broken', address_line_1: null },
    ]),
  );
  const repo = createSupabaseListingRepository(rpc);
  assert.deepEqual(await repo.searchVenues('  jones '), [
    { id: VENUE_ID, name: 'Jones Library', addressLine1: '43 Amity St' },
    { id: 'c0000000-0000-4000-8000-000000000001', name: 'Student Union', addressLine1: null },
  ]);
  assert.deepEqual(calls, [{ fn: 'search_listing_venues', args: { p_query: 'jones', p_limit: 10 } }]);
});

test('searchVenues throws ListingQueryError on errors and non-array data', async () => {
  for (const response of [failed({ message: 'boom' }), ok(null), ok({ id: VENUE_ID })]) {
    const repo = createSupabaseListingRepository(fakeRpc(response).rpc);
    await assert.rejects(() => repo.searchVenues('jones'), ListingQueryError);
  }
});

test('getPublishingContext maps the four fields and blockedCode', async () => {
  const { rpc, calls } = fakeRpc(
    ok({ organizerId: ORG_ID, organizerName: 'Sample Bookshop', weeklyCap: 3, remainingThisWeek: 2, blockedCode: null }),
  );
  const repo = createSupabaseListingRepository(rpc);
  assert.deepEqual(await repo.getPublishingContext(ORG_ID), {
    organizerId: ORG_ID,
    organizerName: 'Sample Bookshop',
    weeklyCap: 3,
    remainingThisWeek: 2,
    blockedCode: null,
  });
  assert.deepEqual(calls, [{ fn: 'organizer_publishing_context', args: { p_organizer_id: ORG_ID } }]);

  const blocked = createSupabaseListingRepository(
    fakeRpc(ok({ organizerId: ORG_ID, organizerName: 'Sample Bookshop', weeklyCap: 3, remainingThisWeek: 0, blockedCode: 'weekly_cap_reached' })).rpc,
  );
  assert.equal((await blocked.getPublishingContext(ORG_ID)).blockedCode, 'weekly_cap_reached');

  const odd = createSupabaseListingRepository(
    fakeRpc(ok({ organizerId: ORG_ID, organizerName: 'Sample Bookshop', weeklyCap: 3, remainingThisWeek: 2, blockedCode: 'bogus' })).rpc,
  );
  assert.equal('blockedCode' in (await odd.getPublishingContext(ORG_ID)), false);
});

test('getPublishingContext throws ListingQueryError on errors and bad data', async () => {
  const good = { organizerId: ORG_ID, organizerName: 'Sample Bookshop', weeklyCap: 3, remainingThisWeek: 2 };
  const bad = [
    failed({ message: 'not_member' }),
    ok(null),
    ok([]),
    ok({ ...good, organizerId: 'nope' }),
    ok({ ...good, organizerName: '' }),
    ok({ ...good, weeklyCap: -1 }),
    ok({ ...good, remainingThisWeek: '2' }),
    ok({ ...good, remainingThisWeek: 1.5 }),
  ];
  for (const response of bad) {
    const repo = createSupabaseListingRepository(fakeRpc(response).rpc);
    await assert.rejects(() => repo.getPublishingContext(ORG_ID), ListingQueryError);
  }
});

test('ListingQueryError is an Error with its own name', () => {
  const error = new ListingQueryError('x');
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'ListingQueryError');
});

// ---------------------------------------------------------------------------
// detached use

test('every repository function works when detached from the object', async () => {
  const { rpc } = fakeRpc((fn) => {
    switch (fn) {
      case 'listing_categories':
        return ok([{ id: CATEGORY_ID, name: 'Talks & Lectures', slug: 'talks-lectures' }]);
      case 'search_listing_venues':
        return ok([{ id: VENUE_ID, name: 'Jones Library', address_line_1: null }]);
      case 'organizer_publishing_context':
        return ok({ organizerId: ORG_ID, organizerName: 'Sample Bookshop', weeklyCap: 3, remainingThisWeek: 3 });
      default:
        return ok({ ok: true, listingId: LISTING_ID, remainingThisWeek: 2 });
    }
  });
  const { listCategories, searchVenues, getPublishingContext, publishEvent, publishDeal } =
    createSupabaseListingRepository(rpc);
  assert.equal((await listCategories()).length, 1);
  assert.equal((await searchVenues('jones')).length, 1);
  assert.equal((await getPublishingContext(ORG_ID)).remainingThisWeek, 3);
  assert.equal((await publishEvent(eventInput())).ok, true);
  assert.equal((await publishDeal(dealInput())).ok, true);
});
