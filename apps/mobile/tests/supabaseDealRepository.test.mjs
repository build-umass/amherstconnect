import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSupabaseDealRepository,
  DealQueryError,
  listAllDeals,
  toDealListing,
  DEFAULT_DEAL_LIMIT,
} from '../src/services/supabaseDealRepository.ts';

const DEAL_ID = '11111111-2222-4333-8444-555555555555';
const ORG_ID = 'b0000000-0000-4000-8000-000000000099';
const CATEGORY_ID = 'd0000000-0000-4000-8000-000000000005';
const VENUE_ID = 'c0000000-0000-4000-8000-000000000006';

const row = (overrides = {}) => ({
  deal_id: DEAL_ID,
  title: '10% off',
  description: 'Students save.',
  terms: 'Show a student ID.',
  eligibility_note: 'UMass students only',
  listing_url: 'https://example.com/deal',
  valid_from: '2026-12-01T05:00:00+00:00',
  valid_until: '2026-12-31T05:00:00+00:00',
  is_active: true,
  category_id: CATEGORY_ID,
  category_name: 'Food & Drink',
  category_slug: 'food-drink',
  organizer_id: ORG_ID,
  organizer_name: 'Sample Bookshop',
  venue_id: VENUE_ID,
  venue_name: 'Jones Library',
  address_line_1: '43 Amity St',
  street_address: null,
  latitude: 42.375,
  longitude: -72.519,
  ...overrides,
});

const mapped = (overrides = {}) => ({
  dealId: DEAL_ID,
  title: '10% off',
  description: 'Students save.',
  terms: 'Show a student ID.',
  eligibilityNote: 'UMass students only',
  listingUrl: 'https://example.com/deal',
  validFrom: '2026-12-01T05:00:00+00:00',
  validUntil: '2026-12-31T05:00:00+00:00',
  isActive: true,
  categoryId: CATEGORY_ID,
  categoryName: 'Food & Drink',
  categorySlug: 'food-drink',
  organizerId: ORG_ID,
  organizerName: 'Sample Bookshop',
  venueId: VENUE_ID,
  venueName: 'Jones Library',
  addressLine1: '43 Amity St',
  streetAddress: null,
  latitude: 42.375,
  longitude: -72.519,
  ...overrides,
});

function fakeRpc(response) {
  const calls = [];
  const rpc = async (fn, args) => {
    calls.push({ fn, args });
    return typeof response === 'function' ? response(fn, args) : response;
  };
  return { rpc, calls };
}
const ok = (data) => ({ data, error: null });
const failed = (error) => ({ data: null, error });

// ---------------------------------------------------------------------------
// toDealListing

test('toDealListing maps every column to camelCase', () => {
  assert.deepEqual(toDealListing(row()), mapped());
});

test('toDealListing maps a street-address deal with nulls', () => {
  const deal = toDealListing(
    row({
      eligibility_note: null,
      listing_url: null,
      is_active: false,
      venue_id: null,
      venue_name: null,
      address_line_1: null,
      street_address: '1 Main St, Amherst',
      latitude: null,
      longitude: null,
    }),
  );
  assert.deepEqual(
    deal,
    mapped({
      eligibilityNote: null,
      listingUrl: null,
      isActive: false,
      venueId: null,
      venueName: null,
      addressLine1: null,
      streetAddress: '1 Main St, Amherst',
      latitude: null,
      longitude: null,
    }),
  );
});

test('toDealListing softens optional values: blanks and bad types become null', () => {
  const deal = toDealListing(
    row({
      eligibility_note: '',
      listing_url: 5,
      venue_id: 'nope',
      venue_name: '',
      address_line_1: 7,
      street_address: '',
      latitude: '42.3',
      longitude: -72.5,
    }),
  );
  assert.equal(deal.eligibilityNote, null);
  assert.equal(deal.listingUrl, null);
  assert.equal(deal.venueId, null);
  assert.equal(deal.venueName, null);
  assert.equal(deal.addressLine1, null);
  assert.equal(deal.streetAddress, null);
  // A lone coordinate is dropped together with its partner.
  assert.equal(deal.latitude, null);
  assert.equal(deal.longitude, null);
});

test('toDealListing rejects out-of-range or non-finite coordinates', () => {
  for (const [latitude, longitude] of [[91, 0], [0, 181], [NaN, 0], [0, Infinity]]) {
    const deal = toDealListing(row({ latitude, longitude }));
    assert.equal(deal.latitude, null);
    assert.equal(deal.longitude, null);
  }
  const zero = toDealListing(row({ latitude: 0, longitude: 0 }));
  assert.equal(zero.latitude, 0);
  assert.equal(zero.longitude, 0);
});

test('toDealListing returns null for malformed rows', () => {
  const bad = [
    null,
    undefined,
    'text',
    42,
    [],
    {},
    row({ deal_id: 'not-a-uuid' }),
    row({ deal_id: undefined }),
    row({ title: '' }),
    row({ title: 5 }),
    row({ description: null }),
    row({ terms: undefined }),
    row({ valid_from: null }),
    row({ valid_from: 'garbage' }),
    row({ valid_until: 7 }),
    row({ is_active: 'true' }),
    row({ is_active: undefined }),
    row({ category_id: 'x' }),
    row({ category_name: '' }),
    row({ category_slug: null }),
    row({ organizer_id: 'x' }),
    row({ organizer_name: '' }),
  ];
  for (const value of bad) assert.equal(toDealListing(value), null, JSON.stringify(value));
});

// ---------------------------------------------------------------------------
// listDeals

test('listDeals with no filters sends nulls, the default limit and offset 0', async () => {
  const { rpc, calls } = fakeRpc(ok([row()]));
  const deals = await createSupabaseDealRepository(rpc).listDeals();
  assert.deepEqual(deals, [mapped()]);
  assert.deepEqual(calls, [
    { fn: 'deal_feed', args: { p_category_slugs: null, p_search: null, p_limit: DEFAULT_DEAL_LIMIT, p_offset: 0 } },
  ]);
});

test('listDeals sends slugs, trimmed search, limit and offset', async () => {
  const { rpc, calls } = fakeRpc(ok([]));
  const repo = createSupabaseDealRepository(rpc);
  assert.deepEqual(
    await repo.listDeals({ categorySlugs: ['food-drink', 'arts-culture'], search: '  coffee ', limit: 10, offset: 20 }),
    [],
  );
  assert.deepEqual(calls[0].args, {
    p_category_slugs: ['food-drink', 'arts-culture'],
    p_search: 'coffee',
    p_limit: 10,
    p_offset: 20,
  });
});

test('listDeals treats empty slugs and blank search as no filter', async () => {
  const { rpc, calls } = fakeRpc(ok([]));
  const repo = createSupabaseDealRepository(rpc);
  await repo.listDeals({ categorySlugs: [], search: '   ' });
  await repo.listDeals({ categorySlugs: ['', 'food-drink', 3] });
  assert.equal(calls[0].args.p_category_slugs, null);
  assert.equal(calls[0].args.p_search, null);
  assert.deepEqual(calls[1].args.p_category_slugs, ['food-drink']);
});

test('listDeals clamps the limit to 1..100 and the offset to 0 or more', async () => {
  const { rpc, calls } = fakeRpc(ok([]));
  const repo = createSupabaseDealRepository(rpc);
  await repo.listDeals({ limit: 0, offset: -5 });
  await repo.listDeals({ limit: 1000, offset: 2.9 });
  await repo.listDeals({ limit: 7.8 });
  await repo.listDeals({ limit: NaN, offset: NaN });
  assert.deepEqual(
    calls.map((c) => [c.args.p_limit, c.args.p_offset]),
    [[1, 0], [100, 2], [7, 0], [DEFAULT_DEAL_LIMIT, 0]],
  );
});

test('listAllDeals applies server filters on every page and includes matches beyond the first 100', async () => {
  const rows = Array.from({ length: 240 }, (_, index) => {
    const matching = index >= 105 && index < 225;
    const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    return row({
      deal_id: id,
      title: matching ? `Free coffee ${index}` : `Other deal ${index}`,
      category_slug: matching ? 'food-drink' : 'arts-culture',
    });
  });
  const { rpc, calls } = fakeRpc((fn, args) => {
    assert.equal(fn, 'deal_feed');
    const filtered = rows.filter((item) =>
      item.category_slug === args.p_category_slugs?.[0] && item.title.toLowerCase().includes(args.p_search),
    );
    return ok(filtered.slice(args.p_offset, args.p_offset + args.p_limit));
  });
  const repository = createSupabaseDealRepository(rpc);

  const deals = await listAllDeals(repository, { categorySlugs: ['food-drink'], search: 'coffee' });

  assert.equal(deals.length, 120);
  assert.equal(deals[0].title, 'Free coffee 105');
  assert.equal(deals.at(-1).title, 'Free coffee 224');
  assert.deepEqual(calls.map(({ args }) => [args.p_category_slugs, args.p_search, args.p_limit, args.p_offset]), [
    [['food-drink'], 'coffee', 100, 0],
    [['food-drink'], 'coffee', 100, 100],
  ]);
});

test('listAllDeals uses the raw row count when malformed rows are discarded', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => row({
    deal_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    title: index === 10 ? '' : `Deal ${index}`,
  }));
  const { rpc, calls } = fakeRpc((_fn, args) => ok(rows.slice(args.p_offset, args.p_offset + args.p_limit)));
  const repository = createSupabaseDealRepository(rpc);

  const deals = await listAllDeals(repository);

  assert.equal(deals.length, 100);
  assert.equal(deals.at(-1).title, 'Deal 100');
  assert.deepEqual(calls.map(({ args }) => args.p_offset), [0, 100]);
});

test('listDeals drops malformed rows and keeps the good ones in order', async () => {
  const second = row({ deal_id: '99999999-2222-4333-8444-555555555555', title: 'Free coffee' });
  const deals = await createSupabaseDealRepository(fakeRpc(ok([null, row({ title: '' }), row(), 'x', second])).rpc).listDeals();
  assert.deepEqual(deals.map((d) => d.title), ['10% off', 'Free coffee']);
});

test('listDeals returns an empty array for an empty result', async () => {
  assert.deepEqual(await createSupabaseDealRepository(fakeRpc(ok([])).rpc).listDeals(), []);
});

test('listDeals throws DealQueryError on errors and non-array data', async () => {
  await assert.rejects(
    createSupabaseDealRepository(fakeRpc(failed({ message: 'boom' })).rpc).listDeals(),
    (error) => error instanceof DealQueryError && /boom/.test(error.message),
  );
  for (const data of [null, undefined, {}, 'x', { deal_id: DEAL_ID }]) {
    await assert.rejects(createSupabaseDealRepository(fakeRpc(ok(data)).rpc).listDeals(), DealQueryError);
  }
});

// ---------------------------------------------------------------------------
// getDealById

test('getDealById calls deal_details and maps the row', async () => {
  const { rpc, calls } = fakeRpc(ok([row()]));
  assert.deepEqual(await createSupabaseDealRepository(rpc).getDealById(DEAL_ID), mapped());
  assert.deepEqual(calls, [{ fn: 'deal_details', args: { p_deal_id: DEAL_ID } }]);
});

test('getDealById returns null for a non-UUID without calling the database', async () => {
  const { rpc, calls } = fakeRpc(ok([row()]));
  const repo = createSupabaseDealRepository(rpc);
  for (const id of ['', 'abc', '123', 'not-a-uuid', DEAL_ID + 'x', null, undefined, 42]) {
    assert.equal(await repo.getDealById(id), null);
  }
  assert.equal(calls.length, 0);
});

test('getDealById returns null when the deal is not visible or the row is malformed', async () => {
  assert.equal(await createSupabaseDealRepository(fakeRpc(ok([])).rpc).getDealById(DEAL_ID), null);
  assert.equal(await createSupabaseDealRepository(fakeRpc(ok([row({ title: '' })])).rpc).getDealById(DEAL_ID), null);
  // A row for a different deal is not an answer.
  const other = row({ deal_id: '99999999-2222-4333-8444-555555555555' });
  assert.equal(await createSupabaseDealRepository(fakeRpc(ok([other])).rpc).getDealById(DEAL_ID), null);
});

test('getDealById throws DealQueryError on errors and non-array data', async () => {
  await assert.rejects(
    createSupabaseDealRepository(fakeRpc(failed({ message: 'boom' })).rpc).getDealById(DEAL_ID),
    (error) => error instanceof DealQueryError && /boom/.test(error.message),
  );
  for (const data of [null, {}, 'x']) {
    await assert.rejects(createSupabaseDealRepository(fakeRpc(ok(data)).rpc).getDealById(DEAL_ID), DealQueryError);
  }
});

test('DealQueryError is an Error with its own name', () => {
  const error = new DealQueryError('x');
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'DealQueryError');
});

test('repository functions work when detached from the object', async () => {
  const { rpc } = fakeRpc(ok([row()]));
  const { listDeals, getDealById } = createSupabaseDealRepository(rpc);
  assert.equal((await listDeals()).length, 1);
  assert.equal((await getDealById(DEAL_ID)).dealId, DEAL_ID);
});
