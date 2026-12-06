// Local Supabase integration coverage for organizer event publishing (Task 2.1).
// Run from the repo root after `supabase db reset`, or through
// `npm run supabase:verify`. Signs in as the seeded demo organizer manager and
// students (password auth), and uses the service role only to reset and clean
// up the publication ledger and the events this test creates.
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
    .select('id, event_id')
    .eq('organizer_id', ORGANIZER_ID);
  if (error) throw error;
  const eventIds = rows.map((row) => row.event_id).filter(Boolean);
  if (eventIds.length > 0) {
    const removed = await service.from('events').delete().in('id', eventIds);
    if (removed.error) throw removed.error;
  }
  const ledger = await service.from('organizer_publications').delete().eq('organizer_id', ORGANIZER_ID);
  if (ledger.error) throw ledger.error;
}

/** Also removes events created by this run whose ledger row is already gone. */
async function removeRunEvents() {
  const { error } = await service.from('events').delete().like('title', `%[${RUN}]%`);
  if (error) throw error;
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

before(async () => {
  connection = localConnection();
  service = newClient(connection.SERVICE_ROLE_KEY ?? connection.SECRET_KEY);
  await resetLedger();
});

after(async () => {
  try {
    await resetLedger();
    await removeRunEvents();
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
