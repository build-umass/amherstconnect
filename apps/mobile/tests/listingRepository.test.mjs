import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createFixtureListingRepository,
  FIXTURE_CATEGORIES,
  FIXTURE_ORGANIZER_ID,
  FIXTURE_VENUES,
} from '../src/services/listingRepository.ts';

const event = (requestKey, overrides = {}) => ({
  organizerId: FIXTURE_ORGANIZER_ID,
  requestKey,
  title: 'Author reading',
  description: 'Meet a local author.',
  listingUrl: null,
  location: { venueId: null, streetAddress: '1 Main St, Amherst' },
  categoryIds: [FIXTURE_CATEGORIES[0].id],
  startsAt: '2026-12-05T23:00:00.000Z',
  endsAt: null,
  timezone: 'America/New_York',
  ...overrides,
});

test('fixture starts with 2 of 3 listings left and counts down per publish', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  const ctx = await repo.getPublishingContext(FIXTURE_ORGANIZER_ID);
  assert.deepEqual(ctx, {
    organizerId: FIXTURE_ORGANIZER_ID,
    organizerName: 'Sample Bookshop',
    weeklyCap: 3,
    remainingThisWeek: 2,
  });

  const first = await repo.publishEvent(event('k1'));
  assert.equal(first.ok, true);
  assert.equal(first.remainingThisWeek, 1);
  const second = await repo.publishDeal({ ...event('k2'), categoryId: 'c', validFrom: 'a', validUntil: 'b', terms: 't', eligibilityNote: null });
  assert.equal(second.remainingThisWeek, 0);
  assert.deepEqual(repo.published.map((p) => p.type), ['event', 'deal']);

  const third = await repo.publishEvent(event('k3'));
  assert.equal(third.ok, false);
  assert.equal(third.code, 'weekly_cap_reached');
});

test('the same request key never publishes twice', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  const a = await repo.publishEvent(event('same'));
  const b = await repo.publishEvent(event('same'));
  assert.deepEqual(a, b);
  assert.equal(repo.published.length, 1);
});

test('a retry after a simulated network error succeeds once', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  repo.simulateError('network');
  const failed = await repo.publishEvent(event('retry'));
  assert.equal(failed.code, 'network');
  repo.simulateError(null);
  const ok = await repo.publishEvent(event('retry'));
  assert.equal(ok.ok, true);
  assert.equal(repo.published.length, 1);
});

test('simulated validation errors carry field errors', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  repo.simulateError('validation');
  const result = await repo.publishEvent(event('v'));
  assert.equal(result.code, 'validation');
  assert.ok(result.fieldErrors.title);
});

test('another organizer is refused as not a member', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  const result = await repo.publishEvent(event('x', { organizerId: 'someone-else' }));
  assert.equal(result.code, 'not_member');
});

test('venue search matches name or address and is empty for a blank query', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  assert.deepEqual((await repo.searchVenues('jones')).map((v) => v.name), ['Jones Library']);
  assert.deepEqual((await repo.searchVenues('amity')).map((v) => v.name), ['Jones Library']);
  assert.deepEqual(await repo.searchVenues('  '), []);
});

test('publishing context reflects listings used so far', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, organizerName: 'Kestrel Cafe', remainingThisWeek: 3 });
  await repo.publishEvent(event('a'));
  const ctx = await repo.getPublishingContext(FIXTURE_ORGANIZER_ID);
  assert.equal(ctx.organizerName, 'Kestrel Cafe');
  assert.equal(ctx.remainingThisWeek, 2);
});

test('a cap of 0 pauses posting', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, weeklyCap: 0 });
  assert.equal((await repo.getPublishingContext(FIXTURE_ORGANIZER_ID)).remainingThisWeek, 0);
  assert.equal((await repo.publishEvent(event('p'))).code, 'weekly_cap_reached');
});

test('a simulated error does not use up a listing', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  repo.simulateError('posting_revoked');
  assert.equal(repo.simulatedError, 'posting_revoked');
  assert.equal((await repo.publishEvent(event('r'))).code, 'posting_revoked');
  assert.equal((await repo.getPublishingContext(FIXTURE_ORGANIZER_ID)).remainingThisWeek, 2);
  assert.equal(repo.published.length, 0);
});

test('an already-posted request key still returns its success while errors are simulated', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  const first = await repo.publishEvent(event('done'));
  repo.simulateError('network');
  assert.deepEqual(await repo.publishEvent(event('done')), first);
});

test('listCategories returns copies the caller can change safely', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  const first = await repo.listCategories();
  first[0].name = 'Changed';
  assert.equal((await repo.listCategories())[0].name, FIXTURE_CATEGORIES[0].name);
});

test('venue search with no match is empty', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0 });
  assert.deepEqual(await repo.searchVenues('zzz'), []);
});

test('fixture categories are the eight approved ones from the Localist importer', async () => {
  const catalog = JSON.parse(
    readFileSync(new URL('../../../scripts/importer/localist-local-catalog.json', import.meta.url), 'utf8'),
  );
  const repo = createFixtureListingRepository({ delayMs: 0 });
  assert.deepEqual(await repo.listCategories(), catalog.catalog.categories);
});

test('fixture venue IDs match supabase/seed.sql', () => {
  const seed = readFileSync(new URL('../../../supabase/seed.sql', import.meta.url), 'utf8');
  for (const v of FIXTURE_VENUES) assert.ok(seed.includes(`'${v.id}', '${v.name}'`), v.name);
});

// ---------------------------------------------------------------------------
// update, withdraw, list

// Tuesday of the week of the fixture events' publish; the events start later.
const NOW = () => new Date('2026-12-01T15:00:00.000Z');

const { requestKey: _unused, ...editFields } = event('unused');
const edit = (listingId, overrides = {}) => ({ ...editFields, listingId, ...overrides });
const withdrawal = (listingId, overrides = {}) => ({
  organizerId: FIXTURE_ORGANIZER_ID,
  listingType: 'event',
  listingId,
  ...overrides,
});

test('updateEvent replaces the stored listing and keeps its request key and slot', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const posted = await repo.publishEvent(event('k1'));
  const result = await repo.updateEvent(edit(posted.listingId, { title: 'New title', categoryIds: [FIXTURE_CATEGORIES[2].id] }));
  assert.deepEqual(result, { ok: true, listingId: posted.listingId, remainingThisWeek: 1 });
  assert.equal(repo.published.length, 1);
  assert.equal(repo.published[0].input.title, 'New title');
  assert.equal(repo.published[0].input.requestKey, 'k1');
  // Replaying the original publish still answers with the original result.
  assert.deepEqual(await repo.publishEvent(event('k1')), posted);
});

test('updateEvent refuses other organizers, unknown ids, deals and withdrawn listings', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const posted = await repo.publishEvent(event('k1'));
  const deal = await repo.publishDeal({ ...event('k2'), categoryId: 'c', validFrom: 'a', validUntil: 'b', terms: 't', eligibilityNote: null });
  assert.equal((await repo.updateEvent(edit(posted.listingId, { organizerId: 'someone-else' }))).code, 'not_member');
  assert.equal((await repo.updateEvent(edit('f1000000-0000-4000-8000-0000000000ff'))).code, 'not_found');
  assert.equal((await repo.updateEvent(edit(deal.listingId))).code, 'not_found');
  await repo.withdrawListing(withdrawal(posted.listingId));
  assert.equal((await repo.updateEvent(edit(posted.listingId))).code, 'not_editable');
});

const dealFields = {
  organizerId: FIXTURE_ORGANIZER_ID,
  title: '10% off',
  description: 'Students save.',
  listingUrl: null,
  location: { venueId: FIXTURE_VENUES[5].id, streetAddress: null },
  categoryId: FIXTURE_CATEGORIES[4].id,
  validFrom: '2026-12-01T05:00:00.000Z',
  validUntil: '2026-12-31T05:00:00.000Z',
  terms: 'Show a student ID.',
  eligibilityNote: null,
};
const dealEdit = (listingId, overrides = {}) => ({ ...dealFields, listingId, ...overrides });

test('updateDeal replaces the stored deal and keeps its request key and slot', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const posted = await repo.publishDeal({ ...dealFields, requestKey: 'd1' });
  const result = await repo.updateDeal(dealEdit(posted.listingId, { title: 'New title', terms: 'New terms', eligibilityNote: 'Seniors' }));
  assert.deepEqual(result, { ok: true, listingId: posted.listingId, remainingThisWeek: 1 });
  assert.equal(repo.published.length, 1);
  assert.equal(repo.published[0].type, 'deal');
  assert.equal(repo.published[0].input.title, 'New title');
  assert.equal(repo.published[0].input.requestKey, 'd1');
  assert.deepEqual(await repo.publishDeal({ ...dealFields, requestKey: 'd1' }), posted);
  const [listing] = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
  assert.equal(listing.title, 'New title');
  assert.equal(listing.terms, 'New terms');
  assert.equal(listing.eligibilityNote, 'Seniors');
  assert.equal(listing.startsAt, listing.validFrom);
  assert.deepEqual(listing.categoryIds, [listing.categoryId]);
});

test('updateDeal refuses other organizers, unknown ids, events and withdrawn deals', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW, remainingThisWeek: 3 });
  const deal = await repo.publishDeal({ ...dealFields, requestKey: 'd1' });
  const posted = await repo.publishEvent(event('k1'));
  assert.equal((await repo.updateDeal(dealEdit(deal.listingId, { organizerId: 'someone-else' }))).code, 'not_member');
  assert.equal((await repo.updateDeal(dealEdit('f1000000-0000-4000-8000-0000000000ff'))).code, 'not_found');
  assert.equal((await repo.updateDeal(dealEdit(posted.listingId))).code, 'not_found');
  await repo.withdrawListing(withdrawal(deal.listingId, { listingType: 'deal' }));
  assert.equal((await repo.updateDeal(dealEdit(deal.listingId))).code, 'not_editable');
});

test('a simulated error fails updateDeal without changing anything', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const deal = await repo.publishDeal({ ...dealFields, requestKey: 'd1' });
  for (const code of ['organizer_content_disabled', 'posting_revoked', 'validation', 'network', 'unknown']) {
    repo.simulateError(code);
    assert.equal((await repo.updateDeal(dealEdit(deal.listingId, { title: 'X' }))).code, code);
  }
  assert.equal(repo.published[0].input.title, '10% off');
  // The cap never applies to an edit.
  repo.simulateError('weekly_cap_reached');
  assert.equal((await repo.updateDeal(dealEdit(deal.listingId, { title: 'Y' }))).ok, true);
});

test('withdrawListing gives the slot back once and is safe to repeat', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const posted = await repo.publishEvent(event('k1'));
  assert.equal(posted.remainingThisWeek, 1);
  const first = await repo.withdrawListing(withdrawal(posted.listingId));
  assert.deepEqual(first, { ok: true, listingId: posted.listingId, remainingThisWeek: 2 });
  const again = await repo.withdrawListing(withdrawal(posted.listingId));
  assert.equal(again.ok, true);
  assert.equal(again.remainingThisWeek, 2);
  assert.equal((await repo.getPublishingContext(FIXTURE_ORGANIZER_ID)).remainingThisWeek, 2);
});

test('withdrawListing never goes above the weekly cap', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW, weeklyCap: 3, remainingThisWeek: 3 });
  const posted = await repo.publishEvent(event('k1'));
  await repo.publishEvent(event('k2'));
  await repo.withdrawListing(withdrawal(posted.listingId));
  assert.equal((await repo.getPublishingContext(FIXTURE_ORGANIZER_ID)).remainingThisWeek, 2);
});

test('withdrawListing refuses other organizers, unknown ids and a mismatched type', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const posted = await repo.publishEvent(event('k1'));
  assert.equal((await repo.withdrawListing(withdrawal(posted.listingId, { organizerId: 'someone-else' }))).code, 'not_member');
  assert.equal((await repo.withdrawListing(withdrawal('f1000000-0000-4000-8000-0000000000ff'))).code, 'not_found');
  assert.equal((await repo.withdrawListing(withdrawal(posted.listingId, { listingType: 'deal' }))).code, 'not_found');
});

test('a simulated error fails update and withdraw per operation, without changing anything', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const posted = await repo.publishEvent(event('k1'));
  // Kill switch: editing is refused, taking the listing down is not.
  repo.simulateError('organizer_content_disabled');
  assert.equal((await repo.updateEvent(edit(posted.listingId, { title: 'X' }))).code, 'organizer_content_disabled');
  assert.equal(repo.published[0].input.title, 'Author reading');
  const down = await repo.withdrawListing(withdrawal(posted.listingId));
  assert.deepEqual(down, { ok: true, listingId: posted.listingId, remainingThisWeek: 2 });
  assert.equal((await repo.listMyListings(FIXTURE_ORGANIZER_ID))[0].status, 'withdrawn');
});

test('update fails on network, unknown, posting_revoked, kill switch and validation; withdraw on network, unknown and posting_revoked', async () => {
  const updateFails = ['network', 'unknown', 'posting_revoked', 'organizer_content_disabled', 'validation'];
  const withdrawFails = ['network', 'unknown', 'posting_revoked'];
  for (const code of ['network', 'unknown', 'posting_revoked', 'organizer_content_disabled', 'validation']) {
    const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
    const posted = await repo.publishEvent(event('k1'));
    repo.simulateError(code);
    assert.equal((await repo.updateEvent(edit(posted.listingId))).code, updateFails.includes(code) ? code : undefined, `update ${code}`);
    const result = await repo.withdrawListing(withdrawal(posted.listingId));
    if (withdrawFails.includes(code)) {
      assert.equal(result.code, code, `withdraw ${code}`);
      assert.equal(repo.published.length, 1);
      repo.simulateError(null);
      assert.equal((await repo.listMyListings(FIXTURE_ORGANIZER_ID))[0].status, 'live', `${code} left it live`);
    } else {
      assert.equal(result.ok, true, `withdraw ${code}`);
    }
  }
});

test('weekly_cap_reached, not_member, not_found and not_editable never fail update or withdraw', async () => {
  for (const code of ['weekly_cap_reached', 'not_member', 'not_found', 'not_editable']) {
    const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
    const posted = await repo.publishEvent(event('k1'));
    repo.simulateError(code);
    assert.equal((await repo.updateEvent(edit(posted.listingId, { title: 'Y' }))).ok, true, `update ${code}`);
    assert.equal((await repo.withdrawListing(withdrawal(posted.listingId))).ok, true, `withdraw ${code}`);
  }
});

test('withdrawing gives the slot back only for a listing published this week that has not started', async () => {
  let clock = new Date('2026-12-01T15:00:00.000Z'); // Tuesday
  const repo = createFixtureListingRepository({ delayMs: 0, now: () => clock, remainingThisWeek: 3 });
  const upcoming = await repo.publishEvent(event('k1', { startsAt: '2026-12-05T23:00:00.000Z' }));
  const started = await repo.publishEvent(event('k2', { startsAt: '2026-12-02T15:00:00.000Z' }));
  const lastWeek = await repo.publishEvent(event('k3', { startsAt: '2026-12-20T23:00:00.000Z' }));
  assert.equal(lastWeek.remainingThisWeek, 0);

  clock = new Date('2026-12-03T15:00:00.000Z'); // Thursday: k2 has started
  assert.equal((await repo.withdrawListing(withdrawal(started.listingId))).remainingThisWeek, 0);
  assert.equal((await repo.withdrawListing(withdrawal(upcoming.listingId))).remainingThisWeek, 1);
  // Withdrawing again changes nothing.
  assert.equal((await repo.withdrawListing(withdrawal(upcoming.listingId))).remainingThisWeek, 1);

  // The next Monday-week: the server counts only this week's ledger entries, so
  // the full cap is back and withdrawing a listing from last week changes nothing.
  clock = new Date('2026-12-07T15:00:00.000Z');
  assert.equal((await repo.getPublishingContext(FIXTURE_ORGANIZER_ID)).remainingThisWeek, 3);
  assert.equal((await repo.withdrawListing(withdrawal(lastWeek.listingId))).remainingThisWeek, 3);
  const listings = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
  assert.deepEqual(listings.map((l) => l.status), ['withdrawn', 'withdrawn', 'withdrawn']);
});

test('the weekly count starts over when the clock moves into a new week, for events and deals', async () => {
  let clock = new Date('2026-12-01T15:00:00.000Z'); // Tuesday
  const repo = createFixtureListingRepository({ delayMs: 0, now: () => clock, remainingThisWeek: 3 });
  const deal = (key) => ({
    ...event(key),
    categoryId: FIXTURE_CATEGORIES[1].id,
    validFrom: '2026-12-20T05:00:00.000Z',
    validUntil: '2026-12-31T05:00:00.000Z',
    terms: 'Show a student ID.',
    eligibilityNote: null,
  });
  await repo.publishEvent(event('k1'));
  await repo.publishDeal(deal('d1'));
  assert.equal((await repo.publishEvent(event('k2'))).remainingThisWeek, 0);
  assert.equal((await repo.publishDeal(deal('d2'))).code, 'weekly_cap_reached');

  clock = new Date('2026-12-07T15:00:00.000Z'); // Monday of the next week
  assert.equal((await repo.getPublishingContext(FIXTURE_ORGANIZER_ID)).remainingThisWeek, 3);
  assert.equal((await repo.publishDeal(deal('d3'))).remainingThisWeek, 2);
  assert.equal((await repo.publishEvent(event('k3'))).remainingThisWeek, 1);
});

test('a deal gives its slot back only before its validFrom', async () => {
  let clock = new Date('2026-12-01T15:00:00.000Z');
  const repo = createFixtureListingRepository({ delayMs: 0, now: () => clock, remainingThisWeek: 3 });
  const deal = (key, validFrom) => ({
    ...event(key),
    categoryId: FIXTURE_CATEGORIES[1].id,
    validFrom,
    validUntil: '2026-12-31T05:00:00.000Z',
    terms: 'Show a student ID.',
    eligibilityNote: null,
  });
  const future = await repo.publishDeal(deal('d1', '2026-12-04T05:00:00.000Z'));
  const live = await repo.publishDeal(deal('d2', '2026-11-30T05:00:00.000Z'));
  assert.equal(live.remainingThisWeek, 1);
  assert.equal((await repo.withdrawListing(withdrawal(live.listingId, { listingType: 'deal' }))).remainingThisWeek, 1);
  assert.equal((await repo.withdrawListing(withdrawal(future.listingId, { listingType: 'deal' }))).remainingThisWeek, 2);
});

test('listMyListings shows live listings first, then by start time, with withdrawn status', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW, remainingThisWeek: 3 });
  const early = await repo.publishEvent(event('k1', { title: 'Early', startsAt: '2026-12-05T23:00:00.000Z' }));
  const late = await repo.publishEvent(event('k2', { title: 'Late', startsAt: '2026-12-20T23:00:00.000Z', location: { venueId: FIXTURE_VENUES[5].id, streetAddress: null } }));
  const gone = await repo.publishEvent(event('k3', { title: 'Gone', startsAt: '2026-12-30T23:00:00.000Z' }));
  await repo.withdrawListing(withdrawal(gone.listingId));

  const listings = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
  assert.deepEqual(listings.map((l) => l.title), ['Late', 'Early', 'Gone']);
  assert.deepEqual(listings.map((l) => l.status), ['live', 'live', 'withdrawn']);
  assert.deepEqual(listings.map((l) => l.canEdit), [true, true, false]);
  assert.deepEqual(listings.map((l) => l.canWithdraw), [true, true, false]);
  assert.equal(listings[0].listingId, late.listingId);
  assert.equal(listings[1].listingId, early.listingId);
  assert.deepEqual(listings[0].location, { venueId: FIXTURE_VENUES[5].id, venueName: 'Jones Library', streetAddress: null });
  assert.deepEqual(listings[1].location, { venueId: null, venueName: null, streetAddress: '1 Main St, Amherst' });
  assert.deepEqual(listings[0].categoryIds, [FIXTURE_CATEGORIES[0].id]);
  assert.equal(listings[2].removalReason, null);
  assert.ok(listings[2].statusChangedAt);
  assert.equal(listings[0].statusChangedAt, null);
  assert.equal(listings[0].saveCount, 0);
});

test('listMyListings reflects edits and returns copies', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const posted = await repo.publishEvent(event('k1'));
  await repo.updateEvent(edit(posted.listingId, { title: 'Renamed', endsAt: '2026-12-06T01:00:00.000Z' }));
  const [listing] = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
  assert.equal(listing.title, 'Renamed');
  assert.equal(listing.endsAt, '2026-12-06T01:00:00.000Z');
  listing.categoryIds.push('x');
  assert.deepEqual((await repo.listMyListings(FIXTURE_ORGANIZER_ID))[0].categoryIds, [FIXTURE_CATEGORIES[0].id]);
});

test('listMyListings throws for a non-member organizer and for simulated network/unknown errors', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  await repo.publishEvent(event('k1'));
  await assert.rejects(repo.listMyListings('someone-else'), /Could not load your listings/);
  for (const code of ['network', 'unknown']) {
    repo.simulateError(code);
    await assert.rejects(repo.listMyListings(FIXTURE_ORGANIZER_ID), /Could not load your listings/);
  }
  repo.simulateError(null);
  assert.equal((await repo.listMyListings(FIXTURE_ORGANIZER_ID)).length, 1);
});

test('listMyListings turns off canEdit/canWithdraw to match simulated server blocks', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  await repo.publishEvent(event('k1'));
  repo.simulateError('organizer_content_disabled');
  let [listing] = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
  assert.equal(listing.canEdit, false);
  assert.equal(listing.canWithdraw, true);
  repo.simulateError('posting_revoked');
  [listing] = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
  assert.equal(listing.canEdit, false);
  assert.equal(listing.canWithdraw, false);
  for (const code of ['weekly_cap_reached', 'validation']) {
    repo.simulateError(code);
    [listing] = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
    assert.equal(listing.canEdit, true, code);
    assert.equal(listing.canWithdraw, true, code);
  }
});

test('a deal in the fixture list carries its deal-only fields', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  await repo.publishDeal({
    ...event('d1'),
    categoryId: FIXTURE_CATEGORIES[1].id,
    validFrom: '2026-12-01T05:00:00.000Z',
    validUntil: '2026-12-31T05:00:00.000Z',
    terms: 'Show a student ID.',
    eligibilityNote: null,
  });
  const [deal] = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
  assert.equal(deal.listingType, 'deal');
  assert.equal(deal.terms, 'Show a student ID.');
  assert.equal(deal.categoryId, FIXTURE_CATEGORIES[1].id);
  assert.deepEqual(deal.categoryIds, [FIXTURE_CATEGORIES[1].id]);
});

test('replaying a publish returns the slots left now, not the earlier count', async () => {
  const repo = createFixtureListingRepository({ delayMs: 0, now: NOW });
  const posted = await repo.publishEvent(event('k1'));
  assert.equal(posted.remainingThisWeek, 1);
  await repo.withdrawListing(withdrawal(posted.listingId));
  const replay = await repo.publishEvent(event('k1'));
  assert.deepEqual(replay, { ok: true, listingId: posted.listingId, remainingThisWeek: 2 });
  assert.equal(repo.published.length, 1);
});

test('an ended event cannot be edited and is listed with canEdit false', async () => {
  let clock = new Date('2026-12-01T15:00:00.000Z');
  const repo = createFixtureListingRepository({ delayMs: 0, now: () => clock });
  const withEnd = await repo.publishEvent(event('k1', { startsAt: '2026-12-02T15:00:00.000Z', endsAt: '2026-12-02T17:00:00.000Z' }));
  const noEnd = await repo.publishEvent(event('k2', { startsAt: '2026-12-02T15:00:00.000Z' }));
  assert.equal((await repo.listMyListings(FIXTURE_ORGANIZER_ID)).every((l) => l.canEdit), true);

  clock = new Date('2026-12-02T16:00:00.000Z'); // k1 is running, k2 (no end) ended when it started
  assert.equal((await repo.updateEvent(edit(withEnd.listingId, { startsAt: '2026-12-02T15:00:00.000Z', endsAt: '2026-12-02T17:00:00.000Z' }))).ok, true);
  const ended = await repo.updateEvent(edit(noEnd.listingId));
  assert.equal(ended.code, 'not_editable');
  assert.equal(ended.message, "This listing has ended, so it can't be edited.");
  const byId = Object.fromEntries((await repo.listMyListings(FIXTURE_ORGANIZER_ID)).map((l) => [l.listingId, l]));
  assert.equal(byId[withEnd.listingId].canEdit, true);
  assert.equal(byId[noEnd.listingId].canEdit, false);
  assert.equal(byId[noEnd.listingId].canWithdraw, true);

  clock = new Date('2026-12-02T17:00:00.000Z'); // an end equal to now has ended
  assert.equal((await repo.updateEvent(edit(withEnd.listingId))).code, 'not_editable');
});

test('an ended deal cannot be edited and is listed with canEdit false', async () => {
  let clock = new Date('2026-12-01T15:00:00.000Z');
  const repo = createFixtureListingRepository({ delayMs: 0, now: () => clock });
  const live = { validFrom: '2026-12-01T05:00:00.000Z', validUntil: '2026-12-03T05:00:00.000Z' };
  const deal = await repo.publishDeal({ ...dealFields, requestKey: 'd1', ...live });
  assert.equal((await repo.listMyListings(FIXTURE_ORGANIZER_ID))[0].canEdit, true);
  assert.equal((await repo.updateDeal(dealEdit(deal.listingId, live))).ok, true);

  clock = new Date('2026-12-03T05:00:00.000Z'); // validUntil has been reached
  const result = await repo.updateDeal(dealEdit(deal.listingId, live));
  assert.equal(result.code, 'not_editable');
  assert.equal(result.message, "This listing has ended, so it can't be edited.");
  const [listed] = await repo.listMyListings(FIXTURE_ORGANIZER_ID);
  assert.equal(listed.canEdit, false);
  assert.equal(listed.canWithdraw, true);
});

test('a running event keeps its start and needs a future end, as on the server', async () => {
  let clock = new Date('2026-12-01T15:00:00.000Z');
  const repo = createFixtureListingRepository({ delayMs: 0, now: () => clock });
  const start = '2026-12-02T15:00:00.000Z';
  const posted = await repo.publishEvent(event('k1', { startsAt: start, endsAt: '2026-12-02T17:00:00.000Z' }));

  clock = new Date('2026-12-02T16:00:00.000Z'); // running
  const moved = await repo.updateEvent(edit(posted.listingId, { startsAt: '2026-12-03T15:00:00.000Z', endsAt: '2026-12-03T17:00:00.000Z' }));
  assert.equal(moved.code, 'validation');
  assert.equal(moved.fieldErrors.startsAt, "This event has started, so its start time can't change.");
  const noEnd = await repo.updateEvent(edit(posted.listingId, { startsAt: start, endsAt: null }));
  assert.equal(noEnd.fieldErrors.endsAt, 'An event that has started needs an end time in the future.');
  const pastEnd = await repo.updateEvent(edit(posted.listingId, { startsAt: start, endsAt: '2026-12-02T15:30:00.000Z' }));
  assert.equal(pastEnd.fieldErrors.endsAt, 'The end must be in the future.');
  assert.equal(repo.published[0].input.startsAt, start, 'refused edits change nothing');

  // So a refused move can't make the withdrawal look unstarted and refund the slot.
  const before = (await repo.getPublishingContext(FIXTURE_ORGANIZER_ID)).remainingThisWeek;
  await repo.withdrawListing(withdrawal(posted.listingId));
  assert.equal((await repo.getPublishingContext(FIXTURE_ORGANIZER_ID)).remainingThisWeek, before);

  const extended = await repo.updateEvent(edit(posted.listingId, { startsAt: start, endsAt: '2026-12-02T20:00:00.000Z' }));
  assert.equal(extended.code, 'not_editable', 'withdrawn by now');
});

test('a running deal keeps its validFrom and needs a future validUntil, as on the server', async () => {
  let clock = new Date('2026-12-01T15:00:00.000Z');
  const repo = createFixtureListingRepository({ delayMs: 0, now: () => clock });
  const live = { validFrom: '2026-12-01T05:00:00.000Z', validUntil: '2026-12-05T05:00:00.000Z' };
  const deal = await repo.publishDeal({ ...dealFields, requestKey: 'd1', ...live });

  const moved = await repo.updateDeal(dealEdit(deal.listingId, { ...live, validFrom: '2026-12-02T05:00:00.000Z' }));
  assert.equal(moved.code, 'validation');
  assert.equal(moved.fieldErrors.validFrom, "This deal has started, so its start date can't change.");
  const pastEnd = await repo.updateDeal(dealEdit(deal.listingId, { ...live, validUntil: '2026-12-01T10:00:00.000Z' }));
  assert.equal(pastEnd.fieldErrors.validUntil, 'That end time has passed. Choose a time in the future.');
  assert.equal(repo.published[0].input.validFrom, live.validFrom, 'refused edits change nothing');

  const extended = await repo.updateDeal(dealEdit(deal.listingId, { ...live, validUntil: '2026-12-09T05:00:00.000Z' }));
  assert.equal(extended.ok, true, JSON.stringify(extended));
});
