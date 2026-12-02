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
  'not_found',
  'not_editable',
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

const updateDealInput = (overrides = {}) => {
  const { requestKey: _ignored, ...rest } = dealInput();
  return { ...rest, listingId: LISTING_ID, ...overrides };
};

const updateInput = (overrides = {}) => {
  const { requestKey: _ignored, ...rest } = eventInput();
  return { ...rest, listingId: LISTING_ID, ...overrides };
};

const listingRow = (overrides = {}) => ({
  listingType: 'event',
  listingId: LISTING_ID,
  status: 'live',
  title: 'Author reading',
  description: 'Meet a local author.',
  listingUrl: 'https://example.com/reading',
  categoryIds: [CATEGORY_ID],
  startsAt: '2026-12-05T23:00:00+00:00',
  endsAt: null,
  location: { venueId: VENUE_ID, venueName: 'Jones Library', streetAddress: null },
  publishedAt: '2026-11-30T15:00:00+00:00',
  updatedAt: '2026-11-30T16:00:00+00:00',
  statusChangedAt: null,
  removalReason: null,
  canEdit: true,
  canWithdraw: true,
  saveCount: 4,
  ...overrides,
});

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
  for (const code of ['no_such_code', 'toString', '', 7, null, undefined]) {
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
  const repo = createSupabaseListingRepository(fakeRpc(ok({ ok: false, code: 'no_such_code', message: 'gone' })).rpc);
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
      case 'list_my_organizer_listings':
        return ok([listingRow()]);
      default:
        return ok({ ok: true, listingId: LISTING_ID, remainingThisWeek: 2 });
    }
  });
  const {
    listCategories,
    searchVenues,
    getPublishingContext,
    publishEvent,
    publishDeal,
    updateEvent,
    updateDeal,
    withdrawListing,
    listMyListings,
  } = createSupabaseListingRepository(rpc);
  assert.equal((await listCategories()).length, 1);
  assert.equal((await searchVenues('jones')).length, 1);
  assert.equal((await getPublishingContext(ORG_ID)).remainingThisWeek, 3);
  assert.equal((await publishEvent(eventInput())).ok, true);
  assert.equal((await publishDeal(dealInput())).ok, true);
  assert.equal((await updateEvent(updateInput())).ok, true);
  assert.equal((await updateDeal(updateDealInput())).ok, true);
  assert.equal((await withdrawListing({ organizerId: ORG_ID, listingType: 'event', listingId: LISTING_ID })).ok, true);
  assert.equal((await listMyListings(ORG_ID)).length, 1);
});

// ---------------------------------------------------------------------------
// updateEvent / withdrawListing

test('updateEvent calls update_organizer_event with the input as p_input', async () => {
  const { rpc, calls } = fakeRpc(ok({ ok: true, listingId: LISTING_ID, remainingThisWeek: 1 }));
  const input = updateInput();
  const result = await createSupabaseListingRepository(rpc).updateEvent(input);
  assert.deepEqual(result, { ok: true, listingId: LISTING_ID, remainingThisWeek: 1 });
  assert.deepEqual(calls, [{ fn: 'update_organizer_event', args: { p_input: input } }]);
});

test('updateDeal calls update_organizer_deal with the input as p_input', async () => {
  const { rpc, calls } = fakeRpc(ok({ ok: true, listingId: LISTING_ID, remainingThisWeek: 1 }));
  const input = updateDealInput();
  const result = await createSupabaseListingRepository(rpc).updateDeal(input);
  assert.deepEqual(result, { ok: true, listingId: LISTING_ID, remainingThisWeek: 1 });
  assert.deepEqual(calls, [{ fn: 'update_organizer_deal', args: { p_input: input } }]);
  assert.equal('requestKey' in calls[0].args.p_input, false);
});

test('updateDeal passes server errors and field errors through and never throws', async () => {
  for (const code of ['not_member', 'not_found', 'not_editable', 'validation', 'posting_revoked', 'organizer_content_disabled']) {
    const body = { ok: false, code, message: `msg ${code}`, fieldErrors: { validFrom: 'This deal has started, so its start date can\'t change.' } };
    const repo = createSupabaseListingRepository(fakeRpc(ok(body)).rpc);
    assert.deepEqual(await repo.updateDeal(updateDealInput()), body);
  }
  const cases = [
    [() => failed({ message: 'boom' }), 'unknown'],
    [() => failed({ message: 'TypeError: Failed to fetch' }), 'network'],
    [() => ok(null), 'unknown'],
    [() => {
      throw new TypeError('Network request failed');
    }, 'network'],
    [() => Promise.reject(new Error('weird')), 'unknown'],
  ];
  for (const [respond, code] of cases) {
    const repo = createSupabaseListingRepository(fakeRpc(respond).rpc);
    assert.equal((await repo.updateDeal(updateDealInput())).code, code);
  }
});

test('withdrawListing calls withdraw_organizer_listing with the input as p_input', async () => {
  const { rpc, calls } = fakeRpc(ok({ ok: true, listingId: LISTING_ID, remainingThisWeek: 3 }));
  const input = { organizerId: ORG_ID, listingType: 'event', listingId: LISTING_ID };
  const result = await createSupabaseListingRepository(rpc).withdrawListing(input);
  assert.deepEqual(result, { ok: true, listingId: LISTING_ID, remainingThisWeek: 3 });
  assert.deepEqual(calls, [{ fn: 'withdraw_organizer_listing', args: { p_input: input } }]);
});

test('update and withdraw pass not_found, not_editable and field errors through', async () => {
  for (const code of ['not_found', 'not_editable', 'validation', 'posting_revoked', 'organizer_content_disabled']) {
    const body = { ok: false, code, message: `msg ${code}`, fieldErrors: { title: 'Bad title' } };
    const repo = createSupabaseListingRepository(fakeRpc(ok(body)).rpc);
    const expected = { ok: false, code, message: `msg ${code}`, fieldErrors: { title: 'Bad title' } };
    assert.deepEqual(await repo.updateEvent(updateInput()), expected);
    assert.deepEqual(
      await repo.withdrawListing({ organizerId: ORG_ID, listingType: 'deal', listingId: LISTING_ID }),
      expected,
    );
  }
});

test('update and withdraw never throw: errors, malformed data and rejected calls become results', async () => {
  const withdrawInput = { organizerId: ORG_ID, listingType: 'event', listingId: LISTING_ID };
  const cases = [
    [() => failed({ message: 'boom' }), 'unknown'],
    [() => failed({ message: 'TypeError: Failed to fetch' }), 'network'],
    [() => ok({ ok: true }), 'unknown'],
    [() => ok(null), 'unknown'],
    [() => ({ data: null, error: null, status: 0 }), 'network'],
    [() => {
      throw new TypeError('Network request failed');
    }, 'network'],
    [() => Promise.reject(new Error('weird')), 'unknown'],
  ];
  for (const [respond, code] of cases) {
    const repo = createSupabaseListingRepository(fakeRpc(respond).rpc);
    assert.equal((await repo.updateEvent(updateInput())).code, code);
    assert.equal((await repo.withdrawListing(withdrawInput)).code, code);
  }
});

// ---------------------------------------------------------------------------
// listMyListings

test('listMyListings sends p_organizer_id and maps rows', async () => {
  const { rpc, calls } = fakeRpc(ok([listingRow()]));
  const listings = await createSupabaseListingRepository(rpc).listMyListings(ORG_ID);
  assert.deepEqual(calls, [{ fn: 'list_my_organizer_listings', args: { p_organizer_id: ORG_ID } }]);
  assert.deepEqual(listings, [listingRow()]);
});

test('listMyListings returns an empty array for an empty list', async () => {
  const repo = createSupabaseListingRepository(fakeRpc(ok([])).rpc);
  assert.deepEqual(await repo.listMyListings(ORG_ID), []);
});

test('listMyListings maps every status and keeps a removal reason', async () => {
  const rows = ['live', 'withdrawn', 'removed', 'expired'].map((status, i) =>
    listingRow({
      status,
      listingId: `11111111-2222-4333-8444-55555555555${i}`,
      removalReason: status === 'removed' ? 'Spam' : null,
      statusChangedAt: status === 'live' ? null : '2026-11-30T17:00:00+00:00',
      canEdit: status === 'live',
      canWithdraw: status === 'live',
    }),
  );
  const listings = await createSupabaseListingRepository(fakeRpc(ok(rows)).rpc).listMyListings(ORG_ID);
  assert.deepEqual(listings.map((l) => l.status), ['live', 'withdrawn', 'removed', 'expired']);
  assert.equal(listings[2].removalReason, 'Spam');
  assert.equal(listings[1].removalReason, null);
  assert.equal(listings[1].statusChangedAt, '2026-11-30T17:00:00+00:00');
});

test('listMyListings softens optional values: blanks and bad types become null', async () => {
  const row = listingRow({
    listingUrl: '',
    endsAt: 'not a date',
    statusChangedAt: 5,
    removalReason: '',
    location: { venueId: 'nope', venueName: 7, streetAddress: '1 Main St, Amherst' },
  });
  const [listing] = await createSupabaseListingRepository(fakeRpc(ok([row])).rpc).listMyListings(ORG_ID);
  assert.equal(listing.listingUrl, null);
  assert.equal(listing.endsAt, null);
  assert.equal(listing.statusChangedAt, null);
  assert.equal(listing.removalReason, null);
  assert.deepEqual(listing.location, { venueId: null, venueName: null, streetAddress: '1 Main St, Amherst' });
});

test('listMyListings drops malformed rows and keeps the good ones', async () => {
  const good = listingRow();
  const bad = [
    null,
    'text',
    [],
    {},
    listingRow({ listingId: 'not-a-uuid' }),
    listingRow({ listingType: 'party' }),
    listingRow({ status: 'draft' }),
    listingRow({ title: '' }),
    listingRow({ title: 5 }),
    listingRow({ description: null }),
    listingRow({ categoryIds: 'x' }),
    listingRow({ categoryIds: ['nope'] }),
    listingRow({ startsAt: null }),
    listingRow({ startsAt: 'garbage' }),
    listingRow({ publishedAt: undefined }),
    listingRow({ updatedAt: 7 }),
    listingRow({ location: null }),
    listingRow({ canEdit: 'yes' }),
    listingRow({ canWithdraw: undefined }),
    listingRow({ saveCount: -1 }),
    listingRow({ saveCount: 1.5 }),
    listingRow({ saveCount: '3' }),
  ];
  const listings = await createSupabaseListingRepository(fakeRpc(ok([...bad, good])).rpc).listMyListings(ORG_ID);
  assert.deepEqual(listings, [good]);
});

test('listMyListings accepts the deal-only optional fields and ignores malformed ones', async () => {
  const deal = listingRow({
    listingType: 'deal',
    validFrom: '2026-12-01T05:00:00+00:00',
    validUntil: '2026-12-31T05:00:00+00:00',
    terms: 'Show a student ID.',
    eligibilityNote: null,
    categoryId: CATEGORY_ID,
  });
  const repo = createSupabaseListingRepository(fakeRpc(ok([deal])).rpc);
  assert.deepEqual(await repo.listMyListings(ORG_ID), [deal]);

  const messy = listingRow({ listingType: 'deal', validFrom: 'x', validUntil: 3, terms: 9, eligibilityNote: 4, categoryId: 'no' });
  const [listing] = await createSupabaseListingRepository(fakeRpc(ok([messy])).rpc).listMyListings(ORG_ID);
  for (const key of ['validFrom', 'validUntil', 'terms', 'eligibilityNote', 'categoryId']) {
    assert.equal(Object.hasOwn(listing, key), false, key);
  }
  // Event rows carry none of them.
  const [plain] = await createSupabaseListingRepository(fakeRpc(ok([listingRow()])).rpc).listMyListings(ORG_ID);
  assert.equal(Object.hasOwn(plain, 'terms'), false);
});

test('listMyListings maps a server deal item as sent by list_my_organizer_listings', async () => {
  const deal = listingRow({
    listingType: 'deal',
    description: 'Students save.',
    categoryIds: [CATEGORY_ID],
    categoryId: CATEGORY_ID,
    startsAt: '2026-12-01T05:00:00+00:00',
    endsAt: '2026-12-31T05:00:00+00:00',
    validFrom: '2026-12-01T05:00:00+00:00',
    validUntil: '2026-12-31T05:00:00+00:00',
    terms: 'Show a student ID.',
    eligibilityNote: 'UMass students only',
    saveCount: 0,
  });
  const [listing] = await createSupabaseListingRepository(fakeRpc(ok([deal])).rpc).listMyListings(ORG_ID);
  assert.deepEqual(listing, deal);
  assert.equal(listing.startsAt, listing.validFrom);
  assert.equal(listing.endsAt, listing.validUntil);
  assert.deepEqual(listing.categoryIds, [listing.categoryId]);
});

test('listMyListings throws ListingQueryError on errors and non-array data', async () => {
  await assert.rejects(
    createSupabaseListingRepository(fakeRpc(failed({ message: 'not_member' })).rpc).listMyListings(ORG_ID),
    (error) => error instanceof ListingQueryError && /not_member/.test(error.message),
  );
  for (const data of [null, {}, 'x', { ok: true }]) {
    await assert.rejects(
      createSupabaseListingRepository(fakeRpc(ok(data)).rpc).listMyListings(ORG_ID),
      ListingQueryError,
    );
  }
});
