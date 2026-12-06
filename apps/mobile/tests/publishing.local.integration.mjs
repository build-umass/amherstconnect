// Local Supabase integration coverage for organizer publishing (Tasks 2.1, 2.2
// and 2.3: publish, edit, withdraw, the lockdown of direct writes, deals and
// reviewer moderation).
// Run from the repo root after `supabase db reset`, or through
// `npm run supabase:verify`. Signs in as the seeded demo organizer manager,
// reviewer and students (password auth), and uses the service role only to
// reset and clean up the publication ledger, the events and deals this test
// creates, and to restore the settings it changes (kill switch, weekly cap).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { localConnection } from '../../../scripts/importer/local-connection.mjs';

const PASSWORD = 'password123';
const ORGANIZER_ID = 'b0000000-0000-4000-8000-000000000099';
const ORGANIZER_EMAIL = 'seed.organizer@example.test';
const STUDENT_EMAIL = 'seed.student1@example.test';
const REVIEWER_EMAIL = 'seed.reviewer@example.test';
const WEEKLY_CAP = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const CLIENT_OPTIONS = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
// Unique per run so the feed search only finds this run's events.
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let connection;
let service;
const clients = [];

function newClient(key) {
  const client = createClient(connection.API_URL, key, CLIENT_OPTIONS);
  clients.push(client);
  return client;
}

// One password sign-in per account per run. The local Auth rate limit
// (config.toml sign_in_sign_ups = 30 per 5 minutes) is shared with every other
// suite, so later calls build a fresh client around the cached access token
// instead of signing in again. The promise is cached so concurrent callers
// (the cap race) share the first sign-in.
const sessions = new Map();

function sessionFor(email) {
  if (!sessions.has(email)) {
    sessions.set(
      email,
      (async () => {
        const client = createClient(connection.API_URL, connection.PUBLISHABLE_KEY ?? connection.ANON_KEY, CLIENT_OPTIONS);
        const { data, error } = await client.auth.signInWithPassword({ email, password: PASSWORD });
        if (error) throw error;
        assert.ok(data.session, `expected ${email} to sign in`);
        return data.session.access_token;
      })(),
    );
  }
  return sessions.get(email);
}

async function signedIn(email) {
  const accessToken = await sessionFor(email);
  const client = createClient(connection.API_URL, connection.PUBLISHABLE_KEY ?? connection.ANON_KEY, {
    ...CLIENT_OPTIONS,
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  clients.push(client);
  return client;
}

/** Remove the demo organizer's ledger rows and the events behind them. */
async function resetLedger() {
  const { data: rows, error } = await service
    .from('organizer_publications')
    .select('id, event_id, deal_id')
    .eq('organizer_id', ORGANIZER_ID);
  if (error) throw error;
  const eventIds = rows.map((row) => row.event_id).filter(Boolean);
  if (eventIds.length > 0) {
    const removed = await service.from('events').delete().in('id', eventIds);
    if (removed.error) throw removed.error;
  }
  const dealIds = rows.map((row) => row.deal_id).filter(Boolean);
  if (dealIds.length > 0) {
    const removed = await service.from('deals').delete().in('id', dealIds);
    if (removed.error) throw removed.error;
  }
  const ledger = await service.from('organizer_publications').delete().eq('organizer_id', ORGANIZER_ID);
  if (ledger.error) throw ledger.error;
}

/** Also removes events and deals created by this run whose ledger row is already gone. */
async function removeRunEvents() {
  const { error } = await service.from('events').delete().like('title', `%[${RUN}]%`);
  if (error) throw error;
  const deals = await service.from('deals').delete().like('title', `%[${RUN}]%`);
  if (deals.error) throw deals.error;
}

/** Puts back everything the reviewer tests change, whatever happened. */
async function restoreSettings() {
  const config = await service.from('app_config').upsert([
    { key: 'organizer_content_enabled', value: true },
    { key: 'localist_sync_enabled', value: true },
  ]);
  if (config.error) throw config.error;
  const cap = await service.from('organizer_publishing_settings')
    .update({ weekly_cap: WEEKLY_CAP }).eq('organizer_id', ORGANIZER_ID);
  if (cap.error) throw cap.error;
}

async function ledgerRows() {
  const { data, error } = await service
    .from('organizer_publications')
    .select('id, request_key, event_id, week_start, counts_toward_cap')
    .eq('organizer_id', ORGANIZER_ID);
  if (error) throw error;
  return data;
}

async function runEvents() {
  const { data, error } = await service.from('events').select('id').like('title', `%[${RUN}]%`);
  if (error) throw error;
  return data;
}

/** Builds the payload the way listingForm.prepareListing does for an event. */
function eventInput({ categoryIds, title, location, daysAhead = 3, endsAfterHours = null, requestKey = randomUUID() }) {
  const startsAt = new Date(Date.now() + daysAhead * DAY_MS);
  return {
    organizerId: ORGANIZER_ID,
    requestKey,
    title: `${title} [${RUN}]`,
    description: 'Created by the local publishing integration test.',
    listingUrl: null,
    location,
    categoryIds,
    startsAt: startsAt.toISOString(),
    endsAt: endsAfterHours ? new Date(startsAt.getTime() + endsAfterHours * 60 * 60 * 1000).toISOString() : null,
    timezone: 'America/New_York',
  };
}

async function publish(client, input) {
  const { data, error } = await client.rpc('publish_organizer_event', { p_input: input });
  if (error) throw new Error(`publish_organizer_event raised: ${error.message}`);
  return data;
}

async function updateListing(client, listingId, input) {
  const { requestKey, ...fields } = input;
  const { data, error } = await client.rpc('update_organizer_event', { p_input: { ...fields, listingId } });
  if (error) throw new Error(`update_organizer_event raised: ${error.message}`);
  return data;
}

async function withdraw(client, listingId) {
  const { data, error } = await client.rpc('withdraw_organizer_listing', {
    p_input: { organizerId: ORGANIZER_ID, listingType: 'event', listingId },
  });
  if (error) throw new Error(`withdraw_organizer_listing raised: ${error.message}`);
  return data;
}

/** Builds the payload the way listingForm.prepareListing does for a deal. */
function dealInput({ title, categoryId, location, validFromDays = 1, validForDays = 9, requestKey = randomUUID() }) {
  const validFrom = new Date(Date.now() + validFromDays * DAY_MS);
  return {
    organizerId: ORGANIZER_ID,
    requestKey,
    title: `${title} [${RUN}]`,
    description: 'Created by the local publishing integration test.',
    listingUrl: null,
    location,
    categoryId,
    validFrom: validFrom.toISOString(),
    validUntil: new Date(validFrom.getTime() + validForDays * DAY_MS).toISOString(),
    terms: 'Show a student ID.',
    eligibilityNote: null,
  };
}

async function publishDeal(client, input) {
  const { data, error } = await client.rpc('publish_organizer_deal', { p_input: input });
  if (error) throw new Error(`publish_organizer_deal raised: ${error.message}`);
  return data;
}

async function updateDeal(client, listingId, input) {
  const { requestKey, ...fields } = input;
  const { data, error } = await client.rpc('update_organizer_deal', { p_input: { ...fields, listingId } });
  if (error) throw new Error(`update_organizer_deal raised: ${error.message}`);
  return data;
}

async function dealFeed(student, search) {
  const feed = await student.rpc('deal_feed', { p_search: search, p_limit: 50 });
  assert.equal(feed.error, null);
  return feed.data;
}

async function myListings(client) {
  const listed = await client.rpc('list_my_organizer_listings', { p_organizer_id: ORGANIZER_ID });
  assert.equal(listed.error, null);
  return listed.data;
}

/** First listing category, and a venue to put the listing at. */
async function categoryAndLocation(organizer) {
  const categories = await organizer.rpc('listing_categories', {});
  assert.equal(categories.error, null);
  return { categoryId: categories.data[0].id, location: { venueId: null, streetAddress: '2 Deal Drive, Amherst, MA' } };
}

/** Event ids a student can find in the feed for this run's search text. */
async function studentFeedIds(student, search) {
  const feed = await student.rpc('event_feed_filtered', {
    p_from: new Date().toISOString(),
    p_search: search,
    p_limit: 20,
  });
  assert.equal(feed.error, null);
  return feed.data.map((row) => row.event_id);
}

before(async () => {
  connection = localConnection();
  service = newClient(connection.SERVICE_ROLE_KEY ?? connection.SECRET_KEY);
  await restoreSettings();
  await resetLedger();
});

after(async () => {
  try {
    await resetLedger();
    await removeRunEvents();
    await restoreSettings();
  } finally {
    // Drop the clients without a global sign-out: the seed users are shared.
    await Promise.all(clients.map((client) => client.auth.signOut({ scope: 'local' }).catch(() => {})));
  }
});

test('organizer publishes events that students then see in the feed and details', async () => {
  await resetLedger();
  const organizer = await signedIn(ORGANIZER_EMAIL);

  const context = await organizer.rpc('organizer_publishing_context', { p_organizer_id: ORGANIZER_ID });
  assert.equal(context.error, null);
  assert.equal(context.data.organizerId, ORGANIZER_ID);
  assert.equal(context.data.organizerName, 'Sample Bookshop');
  assert.equal(context.data.weeklyCap, WEEKLY_CAP);
  assert.equal(context.data.remainingThisWeek, WEEKLY_CAP);

  const categories = await organizer.rpc('listing_categories', {});
  assert.equal(categories.error, null);
  assert.ok(categories.data.length >= 2, 'listing categories are available');
  const categoryIds = [categories.data[0].id, categories.data[1].id];

  const venue = await organizer.rpc('search_listing_venues', { p_query: '', p_limit: 1 });
  assert.equal(venue.error, null);
  let venueId = venue.data?.[0]?.id;
  if (!venueId) {
    const anyVenue = await service.from('venues').select('id').limit(1).single();
    if (anyVenue.error) throw anyVenue.error;
    venueId = anyVenue.data.id;
  }

  const byVenue = await publish(organizer, eventInput({
    categoryIds,
    title: 'Venue Reading',
    location: { venueId, streetAddress: null },
    endsAfterHours: 2,
  }));
  assert.equal(byVenue.ok, true, JSON.stringify(byVenue));
  assert.match(byVenue.listingId, UUID);
  assert.equal(byVenue.remainingThisWeek, WEEKLY_CAP - 1);

  const byAddress = await publish(organizer, eventInput({
    categoryIds: [categoryIds[0]],
    title: 'Address Signing',
    location: { venueId: null, streetAddress: '12 Main Street, Amherst, MA' },
    daysAhead: 4,
  }));
  assert.equal(byAddress.ok, true, JSON.stringify(byAddress));
  assert.match(byAddress.listingId, UUID);
  assert.notEqual(byAddress.listingId, byVenue.listingId);
  assert.equal(byAddress.remainingThisWeek, WEEKLY_CAP - 2);

  const after = await organizer.rpc('organizer_publishing_context', { p_organizer_id: ORGANIZER_ID });
  assert.equal(after.data.remainingThisWeek, WEEKLY_CAP - 2);

  // A different user, in a separate client and session.
  const student = await signedIn(STUDENT_EMAIL);
  const feed = await student.rpc('event_feed_filtered', {
    p_from: new Date().toISOString(),
    p_search: RUN,
    p_limit: 20,
  });
  assert.equal(feed.error, null);
  const feedById = new Map(feed.data.map((row) => [row.event_id, row]));
  assert.ok(feedById.has(byVenue.listingId), 'venue event is in the student feed');
  assert.ok(feedById.has(byAddress.listingId), 'street-address event is in the student feed');
  assert.equal(feedById.get(byVenue.listingId).organizer_name, 'Sample Bookshop');
  assert.equal(feedById.get(byAddress.listingId).location_name, '12 Main Street, Amherst, MA');

  for (const [id, title] of [[byVenue.listingId, 'Venue Reading'], [byAddress.listingId, 'Address Signing']]) {
    const details = await student.rpc('event_details', { p_event_id: id });
    assert.equal(details.error, null);
    assert.equal(details.data.length, 1, `event_details returns ${title}`);
    assert.equal(details.data[0].event_id, id);
    assert.equal(details.data[0].title, `${title} [${RUN}]`);
    assert.equal(details.data[0].status, 'published');
  }
});

test('parallel publishes with distinct keys never exceed the weekly cap', async () => {
  await resetLedger();
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const categories = await organizer.rpc('listing_categories', {});
  const categoryIds = [categories.data[0].id];

  // Separate clients around one shared signed-in session, so the eight calls
  // are separate HTTP requests.
  const publishers = await Promise.all(Array.from({ length: 8 }, () => signedIn(ORGANIZER_EMAIL)));
  const results = await Promise.all(publishers.map((client, index) => publish(client, eventInput({
    categoryIds,
    title: `Race ${index}`,
    location: { venueId: null, streetAddress: `${index + 1} Race Road, Amherst, MA` },
  }))));

  const ok = results.filter((result) => result.ok);
  const refused = results.filter((result) => !result.ok);
  assert.equal(ok.length, WEEKLY_CAP, JSON.stringify(results));
  assert.equal(refused.length, 8 - WEEKLY_CAP);
  assert.ok(refused.every((result) => result.code === 'weekly_cap_reached'), JSON.stringify(refused));
  assert.equal(new Set(ok.map((result) => result.listingId)).size, WEEKLY_CAP);
  assert.deepEqual(ok.map((result) => result.remainingThisWeek).sort(), [0, 1, 2]);

  const rows = await ledgerRows();
  assert.equal(rows.length, WEEKLY_CAP);
  assert.equal(new Set(rows.map((row) => row.week_start)).size, 1, 'all in the same week');
  assert.ok(rows.every((row) => row.counts_toward_cap));
  assert.equal((await runEvents()).length, WEEKLY_CAP, 'refused attempts created no events');

  const context = await organizer.rpc('organizer_publishing_context', { p_organizer_id: ORGANIZER_ID });
  assert.equal(context.data.remainingThisWeek, 0);
});

test('parallel publishes with the same key create one listing', async () => {
  await resetLedger();
  const categories = await (await signedIn(ORGANIZER_EMAIL)).rpc('listing_categories', {});
  const requestKey = randomUUID();
  const input = eventInput({
    categoryIds: [categories.data[0].id],
    title: 'Same Key',
    location: { venueId: null, streetAddress: '1 Idempotent Way, Amherst, MA' },
    requestKey,
  });

  const publishers = await Promise.all(Array.from({ length: 5 }, () => signedIn(ORGANIZER_EMAIL)));
  const results = await Promise.all(publishers.map((client) => publish(client, input)));

  assert.ok(results.every((result) => result.ok), JSON.stringify(results));
  const listingIds = new Set(results.map((result) => result.listingId));
  assert.equal(listingIds.size, 1, 'every call returns the same listing');
  assert.match([...listingIds][0], UUID);
  assert.ok(results.every((result) => result.remainingThisWeek === WEEKLY_CAP - 1));

  const rows = await ledgerRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].request_key, requestKey);
  assert.equal(rows[0].event_id, [...listingIds][0]);
  assert.equal((await runEvents()).length, 1);
});

test('a student who is not a member cannot publish for the organizer', async () => {
  await resetLedger();
  const student = await signedIn(STUDENT_EMAIL);
  const categories = await student.rpc('listing_categories', {});
  const result = await publish(student, eventInput({
    categoryIds: [categories.data[0].id],
    title: 'Not Allowed',
    location: { venueId: null, streetAddress: '9 Nope Street, Amherst, MA' },
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'not_member');
  assert.equal((await ledgerRows()).length, 0);
  assert.equal((await runEvents()).length, 0);
});

test('organizer edits and withdraws a listing, and students see each change', async () => {
  await resetLedger();
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const student = await signedIn(STUDENT_EMAIL);
  const categories = await organizer.rpc('listing_categories', {});
  const categoryIds = [categories.data[0].id];

  const input = eventInput({
    categoryIds,
    title: 'Edit Me',
    location: { venueId: null, streetAddress: '3 Original Lane, Amherst, MA' },
  });
  const published = await publish(organizer, input);
  assert.equal(published.ok, true, JSON.stringify(published));
  const listingId = published.listingId;
  assert.equal(published.remainingThisWeek, WEEKLY_CAP - 1);

  // Edit the title and location: a student sees the new values, no slot is used.
  const edited = await updateListing(organizer, listingId, {
    ...input,
    title: `Edited Title [${RUN}]`,
    location: { venueId: null, streetAddress: '4 Changed Street, Amherst, MA' },
  });
  assert.deepEqual(edited, { ok: true, listingId, remainingThisWeek: WEEKLY_CAP - 1 });
  const feed = await student.rpc('event_feed_filtered', {
    p_from: new Date().toISOString(),
    p_search: RUN,
    p_limit: 20,
  });
  const row = feed.data.find((item) => item.event_id === listingId);
  assert.ok(row, 'the edited event is in the student feed');
  assert.equal(row.title, `Edited Title [${RUN}]`);
  assert.equal(row.location_name, '4 Changed Street, Amherst, MA');
  const details = await student.rpc('event_details', { p_event_id: listingId });
  assert.equal(details.data[0].title, `Edited Title [${RUN}]`);

  // The manage list shows it as live.
  const mine = await organizer.rpc('list_my_organizer_listings', { p_organizer_id: ORGANIZER_ID });
  assert.equal(mine.error, null);
  const item = mine.data.find((entry) => entry.listingId === listingId);
  assert.equal(item.status, 'live');
  assert.equal(item.title, `Edited Title [${RUN}]`);
  assert.equal(item.canEdit, true);
  assert.equal(item.canWithdraw, true);

  // A student is not a member: edit and withdraw are refused.
  const studentEdit = await updateListing(student, listingId, { ...input, title: `Hijacked [${RUN}]` });
  assert.equal(studentEdit.ok, false);
  assert.equal(studentEdit.code, 'not_member');
  const studentWithdraw = await withdraw(student, listingId);
  assert.equal(studentWithdraw.ok, false);
  assert.equal(studentWithdraw.code, 'not_member');

  // The REST table API no longer writes events for organizers.
  const direct = await organizer.from('events').update({ title: `Direct [${RUN}]` }).eq('id', listingId).select('id');
  assert.ok(direct.error || direct.data.length === 0, 'a direct table update is denied');
  const directInsert = await organizer.from('events').insert({
    organizer_id: ORGANIZER_ID, title: `Direct Draft [${RUN}]`, primary_category_id: categoryIds[0],
  });
  assert.ok(directInsert.error, 'a direct table insert is denied');
  const unchanged = await service.from('events').select('title, status').eq('id', listingId).single();
  assert.equal(unchanged.data.title, `Edited Title [${RUN}]`);
  assert.equal(unchanged.data.status, 'published');

  // Withdraw: the slot comes back and students stop seeing it.
  const withdrawn = await withdraw(organizer, listingId);
  assert.deepEqual(withdrawn, { ok: true, listingId, remainingThisWeek: WEEKLY_CAP });
  assert.ok(!(await studentFeedIds(student, RUN)).includes(listingId), 'the feed no longer lists it');
  const gone = await student.rpc('event_details', { p_event_id: listingId });
  assert.equal(gone.error, null);
  assert.equal(gone.data.length, 0, 'Event Details no longer finds it');

  const again = await withdraw(organizer, listingId);
  assert.deepEqual(again, { ok: true, listingId, remainingThisWeek: WEEKLY_CAP });
  const afterEdit = await updateListing(organizer, listingId, input);
  assert.equal(afterEdit.ok, false);
  assert.equal(afterEdit.code, 'not_editable');

  const listed = await organizer.rpc('list_my_organizer_listings', { p_organizer_id: ORGANIZER_ID });
  const withdrawnItem = listed.data.find((entry) => entry.listingId === listingId);
  assert.equal(withdrawnItem.status, 'withdrawn');
  assert.equal(withdrawnItem.canEdit, false);
  assert.equal(withdrawnItem.canWithdraw, false);

  const rows = await ledgerRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].counts_toward_cap, false);
});

test('withdrawing and publishing at the cap never exceed it', async () => {
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const categories = await organizer.rpc('listing_categories', {});
  const categoryIds = [categories.data[0].id];

  for (let round = 0; round < 3; round += 1) {
    await resetLedger();
    const live = [];
    for (let index = 0; index < WEEKLY_CAP; index += 1) {
      const result = await publish(organizer, eventInput({
        categoryIds,
        title: `Cap ${round}-${index}`,
        location: { venueId: null, streetAddress: `${index + 1} Cap Court, Amherst, MA` },
      }));
      assert.equal(result.ok, true, JSON.stringify(result));
      live.push(result.listingId);
    }

    // One withdrawal races two publishes, each from its own session.
    const [withdrawer, firstPublisher, secondPublisher] = await Promise.all([
      signedIn(ORGANIZER_EMAIL), signedIn(ORGANIZER_EMAIL), signedIn(ORGANIZER_EMAIL),
    ]);
    const [withdrawal, ...publishes] = await Promise.all([
      withdraw(withdrawer, live[0]),
      ...[firstPublisher, secondPublisher].map((client, index) => publish(client, eventInput({
        categoryIds,
        title: `Racer ${round}-${index}`,
        location: { venueId: null, streetAddress: `${index + 10} Racer Road, Amherst, MA` },
      }))),
    ]);

    assert.equal(withdrawal.ok, true, JSON.stringify(withdrawal));
    const succeeded = publishes.filter((result) => result.ok);
    const refused = publishes.filter((result) => !result.ok);
    assert.ok(succeeded.length <= 1, `at most one publish fits: ${JSON.stringify(publishes)}`);
    assert.ok(refused.every((result) => result.code === 'weekly_cap_reached'), JSON.stringify(refused));

    const rows = await ledgerRows();
    const counting = rows.filter((row) => row.counts_toward_cap);
    assert.ok(counting.length <= WEEKLY_CAP, 'live listings never exceed the cap');
    assert.equal(counting.length, WEEKLY_CAP - 1 + succeeded.length);
    assert.equal(rows.length, WEEKLY_CAP + succeeded.length);
    const context = await organizer.rpc('organizer_publishing_context', { p_organizer_id: ORGANIZER_ID });
    assert.equal(context.data.remainingThisWeek, 1 - succeeded.length);
  }
});

test('organizer publishes and edits a deal, students see it, a reviewer removes it', async () => {
  await resetLedger();
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const student = await signedIn(STUDENT_EMAIL);
  const reviewer = await signedIn(REVIEWER_EMAIL);
  const { categoryId, location } = await categoryAndLocation(organizer);

  const input = dealInput({ title: 'Coffee Deal', categoryId, location });
  const published = await publishDeal(organizer, input);
  assert.equal(published.ok, true, JSON.stringify(published));
  assert.match(published.listingId, UUID);
  assert.equal(published.remainingThisWeek, WEEKLY_CAP - 1, 'a deal uses a slot of the shared cap');
  const dealId = published.listingId;

  // A replay of the same request returns the same deal and uses no second slot.
  const replay = await publishDeal(organizer, input);
  assert.deepEqual(replay, published);

  // The student sees it in the feed and in the details.
  const [seen] = (await dealFeed(student, RUN)).filter((row) => row.deal_id === dealId);
  assert.ok(seen, 'the deal is in the student feed');
  assert.equal(seen.title, `Coffee Deal [${RUN}]`);
  assert.equal(seen.terms, 'Show a student ID.');
  assert.equal(seen.organizer_name, 'Sample Bookshop');
  assert.equal(seen.street_address, '2 Deal Drive, Amherst, MA');
  assert.equal(seen.is_active, false, 'the deal starts tomorrow');
  const details = await student.rpc('deal_details', { p_deal_id: dealId });
  assert.equal(details.error, null);
  assert.equal(details.data.length, 1);
  assert.equal(details.data[0].deal_id, dealId);

  // The organizer edits it; the student sees the change.
  const edited = await updateDeal(organizer, dealId, {
    ...input,
    title: `Better Coffee Deal [${RUN}]`,
    terms: 'Show a student ID before 5pm.',
  });
  assert.deepEqual(edited, { ok: true, listingId: dealId, remainingThisWeek: WEEKLY_CAP - 1 });
  const [changed] = (await dealFeed(student, RUN)).filter((row) => row.deal_id === dealId);
  assert.equal(changed.title, `Better Coffee Deal [${RUN}]`);
  assert.equal(changed.terms, 'Show a student ID before 5pm.');

  // The organizer's manage list has it as live.
  const live = (await myListings(organizer)).find((item) => item.listingId === dealId);
  assert.equal(live.listingType, 'deal');
  assert.equal(live.status, 'live');
  assert.equal(live.terms, 'Show a student ID before 5pm.');
  assert.equal(live.canEdit, true);

  // Students are not reviewers.
  const denied = await student.rpc('reviewer_remove_listing', {
    p_listing_type: 'deal', p_listing_id: dealId, p_reason: 'Nope',
  });
  assert.equal(denied.error?.code, '42501');
  assert.equal(denied.error?.message, 'reviewer_required');

  // The reviewer removes it with a reason.
  const bad = await reviewer.rpc('reviewer_remove_listing', {
    p_listing_type: 'deal', p_listing_id: dealId, p_reason: '  ',
  });
  assert.equal(bad.error?.code, '22023');
  assert.equal(bad.error?.hint, 'reason');
  const removed = await reviewer.rpc('reviewer_remove_listing', {
    p_listing_type: 'deal', p_listing_id: dealId, p_reason: 'Integration test removal',
  });
  assert.equal(removed.error, null);
  assert.deepEqual(removed.data, [{ listing_type: 'deal', listing_id: dealId, status: 'removed' }]);

  assert.equal((await dealFeed(student, RUN)).filter((row) => row.deal_id === dealId).length, 0, 'the student no longer sees it');
  const gone = await student.rpc('deal_details', { p_deal_id: dealId });
  assert.equal(gone.data.length, 0);
  const afterRemoval = (await myListings(organizer)).find((item) => item.listingId === dealId);
  assert.equal(afterRemoval.status, 'removed');
  assert.equal(afterRemoval.removalReason, 'Integration test removal');
  assert.equal(afterRemoval.canEdit, false);
  const context = await organizer.rpc('organizer_publishing_context', { p_organizer_id: ORGANIZER_ID });
  assert.equal(context.data.remainingThisWeek, WEEKLY_CAP - 1, 'a removal does not give the slot back');
  const editRemoved = await updateDeal(organizer, dealId, input);
  assert.equal(editRemoved.code, 'not_editable');

  // The reviewer's lists show it, with the actor's name in the activity.
  const listed = await reviewer.rpc('reviewer_list_listings', { p_organizer_id: ORGANIZER_ID, p_query: RUN });
  assert.equal(listed.error, null);
  assert.deepEqual(listed.data.map((row) => [row.listing_type, row.listing_id, row.status]), [['deal', dealId, 'removed']]);
  const activity = await reviewer.rpc('reviewer_list_listing_activity', { p_organizer_id: ORGANIZER_ID, p_limit: 20 });
  assert.equal(activity.error, null);
  const removal = activity.data.find((row) => row.action === 'listing_removed' && row.listing_id === dealId);
  assert.equal(removal.actor_name, 'Reese Reviewer');
  assert.equal(removal.listing_type, 'deal');
  assert.equal(removal.details.reason, 'Integration test removal');
});

test('a reviewer removes all of an organizer\'s listings without revoking posting', async () => {
  await resetLedger();
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const student = await signedIn(STUDENT_EMAIL);
  const reviewer = await signedIn(REVIEWER_EMAIL);
  const { categoryId, location } = await categoryAndLocation(organizer);

  const event = await publish(organizer, eventInput({ categoryIds: [categoryId], title: 'Bulk Event', location }));
  const deal = await publishDeal(organizer, dealInput({ title: 'Bulk Deal', categoryId, location, validFromDays: 0 }));
  assert.equal(event.ok, true, JSON.stringify(event));
  assert.equal(deal.ok, true, JSON.stringify(deal));
  assert.ok((await studentFeedIds(student, RUN)).includes(event.listingId));
  assert.ok((await dealFeed(student, RUN)).some((row) => row.deal_id === deal.listingId));

  const membersBefore = await service.from('organizer_memberships').select('*').eq('organizer_id', ORGANIZER_ID);
  const organizerBefore = await service.from('organizers').select('*').eq('id', ORGANIZER_ID).single();

  const removed = await reviewer.rpc('reviewer_remove_organizer_listings', {
    p_organizer_id: ORGANIZER_ID, p_reason: 'Integration test bulk removal',
  });
  assert.equal(removed.error, null);
  assert.equal(removed.data, 2, 'the event and the deal');
  assert.ok(!(await studentFeedIds(student, RUN)).includes(event.listingId));
  assert.equal((await dealFeed(student, RUN)).length, 0);
  const statuses = (await myListings(organizer)).filter((item) => item.title.includes(RUN)).map((item) => item.status);
  assert.deepEqual(statuses, ['removed', 'removed']);

  // Posting is untouched: same memberships, same organizer row, and publishing still works.
  const membersAfter = await service.from('organizer_memberships').select('*').eq('organizer_id', ORGANIZER_ID);
  assert.deepEqual(membersAfter.data, membersBefore.data);
  const organizerAfter = await service.from('organizers').select('*').eq('id', ORGANIZER_ID).single();
  assert.equal(organizerAfter.data.posting_revoked_at, null);
  assert.deepEqual(organizerAfter.data, organizerBefore.data);
  const again = await publish(organizer, eventInput({ categoryIds: [categoryId], title: 'After Bulk', location }));
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.remainingThisWeek, WEEKLY_CAP - 3, 'the removed listings kept their slots');
  assert.ok((await studentFeedIds(student, RUN)).includes(again.listingId));
});

test('the kill switch hides organizer events and deals and blocks publishing', async () => {
  await resetLedger();
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const student = await signedIn(STUDENT_EMAIL);
  const reviewer = await signedIn(REVIEWER_EMAIL);
  const { categoryId, location } = await categoryAndLocation(organizer);
  // Counted as the student (archived Localist events, which a student cannot
  // read, may exist after the importer tests have run).
  const localistBefore = await student.from('events').select('id', { count: 'exact', head: true }).eq('source_type', 'localist');
  assert.equal(localistBefore.error, null);

  const event = await publish(organizer, eventInput({ categoryIds: [categoryId], title: 'Switch Event', location }));
  const deal = await publishDeal(organizer, dealInput({ title: 'Switch Deal', categoryId, location }));
  assert.equal(event.ok, true, JSON.stringify(event));
  assert.equal(deal.ok, true, JSON.stringify(deal));

  try {
    const bad = await reviewer.rpc('reviewer_set_app_config', { p_key: 'organizer_content_enabled', p_value: 'yes' });
    assert.equal(bad.error?.code, '22023');
    assert.equal(bad.error?.hint, 'value');
    const off = await reviewer.rpc('reviewer_set_app_config', { p_key: 'organizer_content_enabled', p_value: false });
    assert.equal(off.error, null);
    assert.equal(off.data[0].key, 'organizer_content_enabled');
    assert.equal(off.data[0].value, false);

    assert.ok(!(await studentFeedIds(student, RUN)).includes(event.listingId), 'the event is hidden from students');
    assert.equal((await student.rpc('event_details', { p_event_id: event.listingId })).data.length, 0);
    assert.equal((await dealFeed(student, RUN)).length, 0, 'the deal is hidden from students');
    assert.equal((await student.rpc('deal_details', { p_deal_id: deal.listingId })).data.length, 0);
    const localistAfter = await student.from('events').select('id', { count: 'exact', head: true }).eq('source_type', 'localist');
    assert.equal(localistAfter.count, localistBefore.count, 'Localist events stay visible');

    const blocked = await publish(organizer, eventInput({ categoryIds: [categoryId], title: 'Blocked', location }));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'organizer_content_disabled');
    const blockedDeal = await publishDeal(organizer, dealInput({ title: 'Blocked Deal', categoryId, location }));
    assert.equal(blockedDeal.code, 'organizer_content_disabled');
    const context = await organizer.rpc('organizer_publishing_context', { p_organizer_id: ORGANIZER_ID });
    assert.equal(context.data.blockedCode, 'organizer_content_disabled');

    // Organizers can still withdraw while it is off.
    const withdrawn = await withdraw(organizer, event.listingId);
    assert.equal(withdrawn.ok, true);

    const listed = await reviewer.rpc('reviewer_list_listings', { p_organizer_id: ORGANIZER_ID, p_query: RUN });
    assert.deepEqual(
      listed.data.map((row) => [row.title.split(' [')[0], row.status]).sort(),
      [['Switch Deal', 'hidden'], ['Switch Event', 'withdrawn']],
    );

    const config = await reviewer.rpc('reviewer_list_app_config', {});
    assert.equal(config.error, null);
    assert.equal(config.data.find((row) => row.key === 'organizer_content_enabled').value, false);
    assert.equal(config.data.find((row) => row.key === 'organizer_content_enabled').updated_by_name, 'Reese Reviewer');
  } finally {
    const on = await reviewer.rpc('reviewer_set_app_config', { p_key: 'organizer_content_enabled', p_value: true });
    assert.equal(on.error, null);
  }

  assert.equal((await dealFeed(student, RUN)).filter((row) => row.deal_id === deal.listingId).length, 1, 'the deal is back');
  const republished = await publish(organizer, eventInput({ categoryIds: [categoryId], title: 'Back On', location }));
  assert.equal(republished.ok, true, JSON.stringify(republished));
});

test('a reviewer changes the weekly cap and the organizer sees it at once', async () => {
  await resetLedger();
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const reviewer = await signedIn(REVIEWER_EMAIL);
  const student = await signedIn(STUDENT_EMAIL);
  const { categoryId, location } = await categoryAndLocation(organizer);

  try {
    const denied = await student.rpc('reviewer_set_weekly_cap', { p_organizer_id: ORGANIZER_ID, p_weekly_cap: 50 });
    assert.equal(denied.error?.code, '42501');
    const tooBig = await reviewer.rpc('reviewer_set_weekly_cap', { p_organizer_id: ORGANIZER_ID, p_weekly_cap: 51 });
    assert.equal(tooBig.error?.code, '22023');
    assert.equal(tooBig.error?.hint, 'weekly_cap');

    const set = await reviewer.rpc('reviewer_set_weekly_cap', { p_organizer_id: ORGANIZER_ID, p_weekly_cap: 1 });
    assert.equal(set.error, null);
    assert.equal(set.data.length, 1);
    assert.equal(set.data[0].organizer_id, ORGANIZER_ID);
    assert.equal(set.data[0].weekly_cap, 1);
    assert.equal(set.data[0].remaining_this_week, 1);

    const context = await organizer.rpc('organizer_publishing_context', { p_organizer_id: ORGANIZER_ID });
    assert.equal(context.data.weeklyCap, 1);
    assert.equal(context.data.remainingThisWeek, 1);
    const first = await publishDeal(organizer, dealInput({ title: 'Only Deal', categoryId, location }));
    assert.equal(first.ok, true, JSON.stringify(first));
    const second = await publish(organizer, eventInput({ categoryIds: [categoryId], title: 'Second', location }));
    assert.equal(second.code, 'weekly_cap_reached');

    const activity = await reviewer.rpc('reviewer_list_listing_activity', { p_organizer_id: ORGANIZER_ID, p_limit: 20 });
    const change = activity.data.find((row) => row.action === 'weekly_cap_changed');
    assert.deepEqual(change.details, { previous: WEEKLY_CAP, new: 1 });
  } finally {
    const restored = await reviewer.rpc('reviewer_set_weekly_cap', { p_organizer_id: ORGANIZER_ID, p_weekly_cap: WEEKLY_CAP });
    assert.equal(restored.error, null);
  }
});

test('expiry skips an organizer who is mid-edit instead of overwriting the edit', async () => {
  await resetLedger();
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const { data: auth } = await organizer.auth.getUser();
  const { categoryId, location } = await categoryAndLocation(organizer);
  const input = eventInput({ categoryIds: [categoryId], title: 'Expiry Race', location, daysAhead: 3, endsAfterHours: 2 });
  const published = await publish(organizer, input);
  assert.equal(published.ok, true, JSON.stringify(published));
  const eventId = published.listingId;
  const dueAt = new Date(new Date(input.endsAt).getTime() + 60 * 1000).toISOString();
  const { requestKey, ...fields } = input;
  const extended = { ...fields, listingId: eventId, endsAt: new Date(new Date(input.endsAt).getTime() + 2 * DAY_MS).toISOString() };

  const editor = new pg.Client({ connectionString: connection.DB_URL });
  const sweeper = new pg.Client({ connectionString: connection.DB_URL });
  await editor.connect();
  await sweeper.connect();
  // The sweeper only ever runs inside a transaction that is rolled back, so
  // the check cannot expire anyone else's listings in the shared database.
  async function sweepAndLook(label) {
    await sweeper.query('begin');
    try {
      await sweeper.query("set local statement_timeout = '10s'");
      await sweeper.query('select public.expire_organizer_listings($1::timestamptz)', [dueAt]);
      const status = await sweeper.query('select status from public.events where id = $1', [eventId]);
      const audit = await sweeper.query(
        "select count(*)::int as n from public.audit_log where event_id = $1 and action = 'listing_expired'", [eventId]);
      return { label, status: status.rows[0].status, expiredAudits: audit.rows[0].n };
    } finally {
      await sweeper.query('rollback');
    }
  }

  try {
    // Control: nobody is editing, so the event that has ended is expired.
    assert.deepEqual(await sweepAndLook('free'), { label: 'free', status: 'expired', expiredAudits: 1 });

    // The organizer starts extending the event (transaction open, lock held).
    await editor.query('begin');
    await editor.query('set local role authenticated');
    await editor.query("select set_config('request.jwt.claim.sub', $1, true)", [auth.user.id]);
    const edit = await editor.query('select public.update_organizer_event($1::jsonb) as result', [extended]);
    assert.equal(edit.rows[0].result.ok, true, JSON.stringify(edit.rows[0].result));

    // The sweeper sees the old end time, but must skip the organizer and not wait.
    assert.deepEqual(await sweepAndLook('busy'), { label: 'busy', status: 'published', expiredAudits: 0 });

    await editor.query('commit');
    // After the commit the end is later, so the event is no longer due.
    assert.deepEqual(await sweepAndLook('after'), { label: 'after', status: 'published', expiredAudits: 0 });
    const stored = await service.from('events').select('status').eq('id', eventId).single();
    assert.equal(stored.error, null);
    assert.equal(stored.data.status, 'published', 'the extended event stays published');
  } finally {
    await editor.query('rollback').catch(() => {});
    await Promise.all([editor.end().catch(() => {}), sweeper.end().catch(() => {})]);
  }
});

/**
 * Holds the organizer's publishing lock on a direct connection, starts `call`
 * (an RPC that queues behind the lock), applies `change` in the holder's
 * transaction while the call waits, commits, and returns the call's result.
 */
async function whileCallWaits(call, change) {
  const holder = new pg.Client({ connectionString: connection.DB_URL });
  await holder.connect();
  try {
    await holder.query('begin');
    await holder.query(
      "select pg_advisory_xact_lock(hashtextextended('organizer_publications:' || $1::text, 0))", [ORGANIZER_ID]);
    const pending = call();
    pending.catch(() => {});
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await holder.query(
        "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted");
      if (rows[0].n > 0) break;
      if (Date.now() > deadline) throw new Error('the call never queued on the organizer lock');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await change(holder);
    await holder.query('commit');
    return await pending;
  } finally {
    await holder.query('rollback').catch(() => {});
    await holder.end().catch(() => {});
  }
}

/**
 * Ways access can end while a call waits on the organizer lock: each applies
 * the change on the holder's connection, and `restore` undoes it.
 */
const ACCESS_CHANGES = [
  {
    name: 'posting is revoked',
    code: 'posting_revoked',
    apply: (db, userId) => db.query(
      `update public.organizers
       set posting_revoked_at = now(), posting_revoked_by = $2, posting_revocation_reason = 'Lock-wait test'
       where id = $1`,
      [ORGANIZER_ID, userId]),
    restore: (db) => db.query(
      `update public.organizers
       set posting_revoked_at = null, posting_revoked_by = null, posting_revocation_reason = null
       where id = $1`,
      [ORGANIZER_ID]),
  },
  {
    name: 'the membership is revoked',
    code: 'not_member',
    apply: (db, userId) => db.query(
      'update public.organizer_memberships set revoked_at = now() where organizer_id = $1 and profile_id = $2',
      [ORGANIZER_ID, userId]),
    restore: (db, userId) => db.query(
      'update public.organizer_memberships set revoked_at = null where organizer_id = $1 and profile_id = $2',
      [ORGANIZER_ID, userId]),
  },
  {
    name: 'the kill switch is turned off',
    code: 'organizer_content_disabled',
    apply: (db) => db.query(
      "update public.app_config set value = 'false'::jsonb where key = 'organizer_content_enabled'"),
    restore: (db) => db.query(
      "update public.app_config set value = 'true'::jsonb where key = 'organizer_content_enabled'"),
  },
];

/** Runs `check` for each access change, restoring access afterwards. */
async function forEachAccessChange(check) {
  const organizer = await signedIn(ORGANIZER_EMAIL);
  const { data: auth, error } = await organizer.auth.getUser();
  if (error) throw error;
  const db = new pg.Client({ connectionString: connection.DB_URL });
  await db.connect();
  try {
    for (const change of ACCESS_CHANGES) {
      try {
        await check(organizer, change, (holder) => change.apply(holder, auth.user.id));
      } finally {
        await change.restore(db, auth.user.id);
      }
    }
  } finally {
    await db.end().catch(() => {});
  }
}

test('a publish waiting on the organizer lock is refused if access ends meanwhile', async () => {
  await forEachAccessChange(async (organizer, change, apply) => {
    await resetLedger();
    const categories = await organizer.rpc('listing_categories', {});
    const result = await whileCallWaits(
      () => publish(organizer, eventInput({
        categoryIds: [categories.data[0].id],
        title: 'Revoked While Waiting',
        location: { venueId: null, streetAddress: '3 Queue Street, Amherst, MA' },
      })),
      apply,
    );
    assert.equal(result.ok, false, `${change.name}: ${JSON.stringify(result)}`);
    assert.equal(result.code, change.code, change.name);
    assert.equal((await ledgerRows()).length, 0, `${change.name}: no ledger row`);
    assert.equal((await runEvents()).length, 0, `${change.name}: no event`);
  });
});

/** Publishes a fresh event for the lock-wait checks and returns its id. */
async function publishForLockWait(organizer, title) {
  await resetLedger();
  const categories = await organizer.rpc('listing_categories', {});
  const input = eventInput({
    categoryIds: [categories.data[0].id],
    title,
    location: { venueId: null, streetAddress: '4 Queue Street, Amherst, MA' },
  });
  const published = await publish(organizer, input);
  assert.equal(published.ok, true, JSON.stringify(published));
  return { input, listingId: published.listingId };
}

async function storedEvent(listingId) {
  const { data, error } = await service.from('events').select('title, status').eq('id', listingId).single();
  if (error) throw error;
  return data;
}

test('an edit waiting on the organizer lock is refused if access ends meanwhile', async () => {
  await forEachAccessChange(async (organizer, change, apply) => {
    const { input, listingId } = await publishForLockWait(organizer, 'Edit While Waiting');
    const result = await whileCallWaits(
      () => updateListing(organizer, listingId, { ...input, title: `Edited While Waiting [${RUN}]` }),
      apply,
    );
    assert.equal(result.ok, false, `${change.name}: ${JSON.stringify(result)}`);
    assert.equal(result.code, change.code, change.name);
    assert.deepEqual(await storedEvent(listingId), { title: input.title, status: 'published' }, change.name);
  });
});

test('a withdrawal waiting on the organizer lock is refused if access ends, but not for the kill switch', async () => {
  await forEachAccessChange(async (organizer, change, apply) => {
    const { input, listingId } = await publishForLockWait(organizer, 'Withdraw While Waiting');
    const result = await whileCallWaits(() => withdraw(organizer, listingId), apply);
    if (change.code === 'organizer_content_disabled') {
      // Organizers can always take a listing down, even during the kill switch.
      assert.equal(result.ok, true, `${change.name}: ${JSON.stringify(result)}`);
      assert.equal((await storedEvent(listingId)).status, 'withdrawn');
      return;
    }
    assert.equal(result.ok, false, `${change.name}: ${JSON.stringify(result)}`);
    assert.equal(result.code, change.code, change.name);
    assert.deepEqual(await storedEvent(listingId), { title: input.title, status: 'published' }, change.name);
  });
});

async function storedDeal(listingId) {
  const { data, error } = await service.from('deals').select('title, status').eq('id', listingId).single();
  if (error) throw error;
  return data;
}

async function runDeals() {
  const { data, error } = await service.from('deals').select('id').like('title', `%[${RUN}]%`);
  if (error) throw error;
  return data;
}

test('a deal publish or edit waiting on the organizer lock is refused if access ends meanwhile', async () => {
  await forEachAccessChange(async (organizer, change, apply) => {
    await resetLedger();
    await removeRunEvents();
    const { categoryId, location } = await categoryAndLocation(organizer);

    const refused = await whileCallWaits(
      () => publishDeal(organizer, dealInput({ title: 'Deal While Waiting', categoryId, location })),
      apply,
    );
    assert.equal(refused.ok, false, `${change.name}: ${JSON.stringify(refused)}`);
    assert.equal(refused.code, change.code, change.name);
    assert.equal((await runDeals()).length, 0, `${change.name}: no deal`);
    assert.equal((await ledgerRows()).length, 0, `${change.name}: no ledger row`);
  });

  await forEachAccessChange(async (organizer, change, apply) => {
    await resetLedger();
    const { categoryId, location } = await categoryAndLocation(organizer);
    const input = dealInput({ title: 'Deal Edit While Waiting', categoryId, location });
    const published = await publishDeal(organizer, input);
    assert.equal(published.ok, true, JSON.stringify(published));

    const result = await whileCallWaits(
      () => updateDeal(organizer, published.listingId, { ...input, title: `Deal Edited While Waiting [${RUN}]` }),
      apply,
    );
    assert.equal(result.ok, false, `${change.name}: ${JSON.stringify(result)}`);
    assert.equal(result.code, change.code, change.name);
    assert.deepEqual(await storedDeal(published.listingId), { title: input.title, status: 'published' }, change.name);
  });
});
