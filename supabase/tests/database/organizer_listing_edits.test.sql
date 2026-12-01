begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;
select no_plan();

-- Task 2.2: edit, withdraw and list organizer listings; the lockdown of direct
-- organizer writes on events. Uses the seeded demo organizer (Sample Bookshop,
-- seed.organizer) plus fixture organizers.

-- Seeded identities (supabase/scripts/seed-data.mjs).
--   a0…01 seed.student1   a0…07 seed.organizer   a0…08 seed.reviewer
--   b0…99 Sample Bookshop (approved, cap 3; raised to 20 here)
--   c0…06 Jones Library (has coordinates)
--   d0…02 Arts & Culture, d0…05 Food & Drink, f444f2aa… Talks & Lectures (selectable)

insert into auth.users (id, email) values
  ('f2000000-0000-4000-8000-000000000001', 'edits.other@example.test'),
  ('f2000000-0000-4000-8000-000000000002', 'edits.revoked@example.test'),
  ('f2000000-0000-4000-8000-000000000003', 'edits.solo@example.test'),
  ('f2000000-0000-4000-8000-000000000004', 'edits.stranger@example.test');
insert into profiles (id, display_name, role)
select id, 'Edits test', 'user' from auth.users where id::text like 'f2000000-%';

insert into organizers (id, name, approved_at, posting_revoked_at, posting_revoked_by, posting_revocation_reason) values
  ('f3000000-0000-4000-8000-000000000001', 'Other Org', now(), null, null, null),
  ('f3000000-0000-4000-8000-000000000002', 'Revoked Org', now(), now(), 'a0000000-0000-4000-8000-000000000008', 'test'),
  ('f3000000-0000-4000-8000-000000000003', 'Solo Org', now(), null, null, null);
insert into organizer_memberships (organizer_id, profile_id, role) values
  ('f3000000-0000-4000-8000-000000000001', 'f2000000-0000-4000-8000-000000000001', 'manager'),
  ('f3000000-0000-4000-8000-000000000002', 'f2000000-0000-4000-8000-000000000002', 'manager'),
  ('f3000000-0000-4000-8000-000000000003', 'f2000000-0000-4000-8000-000000000003', 'manager');
-- Plenty of room under the cap; the slot tests count relative to it.
update organizer_publishing_settings set weekly_cap = 20
where organizer_id = 'b0000000-0000-4000-8000-000000000099';
insert into organizer_publishing_settings (organizer_id, weekly_cap, updated_by)
values ('f3000000-0000-4000-8000-000000000003', 10, 'a0000000-0000-4000-8000-000000000008');

-- Leftovers from earlier local runs (the integration suites commit listings
-- and deals for Sample Bookshop) would show up in its listing list and skew
-- the slot counts below. This file runs in a rolled-back transaction, so clear
-- that organizer's ledger rows, deals and published events here, before any
-- assertion.
delete from organizer_publications where organizer_id = 'b0000000-0000-4000-8000-000000000099';
delete from deals where organizer_id = 'b0000000-0000-4000-8000-000000000099';
delete from events
where organizer_id = 'b0000000-0000-4000-8000-000000000099' and source_type = 'amherst_connect';

create function pg_temp.as_user(p_id text) returns void language sql as $$
  select set_config('request.jwt.claim.sub', p_id, true);
$$;

create function pg_temp.iso(p_offset interval) returns text language sql as $$
  select to_char((now() + p_offset) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
$$;

-- A valid PublishEventInput for Sample Bookshop; p_overrides replaces keys.
create function pg_temp.input(p_overrides jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select jsonb_build_object(
    'organizerId', 'b0000000-0000-4000-8000-000000000099',
    'requestKey', gen_random_uuid(),
    'title', 'Poetry Night',
    'description', 'Open mic for poems.',
    'listingUrl', null,
    'location', jsonb_build_object('venueId', 'c0000000-0000-4000-8000-000000000006', 'streetAddress', null),
    'categoryIds', jsonb_build_array('d0000000-0000-4000-8000-000000000005'),
    'startsAt', pg_temp.iso(interval '3 days'),
    'endsAt', null,
    'timezone', 'America/New_York'
  ) || p_overrides;
$$;

create function pg_temp.pub(p_input jsonb) returns jsonb language sql as $$
  select public.publish_organizer_event(p_input);
$$;

-- update_organizer_event input: the publish defaults without requestKey.
create function pg_temp.upd(p_listing uuid, p_overrides jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select public.update_organizer_event(
    (pg_temp.input() - 'requestKey') || jsonb_build_object('listingId', p_listing) || p_overrides);
$$;

create function pg_temp.wd(
  p_listing uuid,
  p_organizer text default 'b0000000-0000-4000-8000-000000000099',
  p_type text default 'event'
) returns jsonb language sql as $$
  select public.withdraw_organizer_listing(jsonb_build_object(
    'organizerId', p_organizer, 'listingType', p_type, 'listingId', p_listing));
$$;

create function pg_temp.event_of(p_key text) returns uuid language sql security definer as $$
  select event_id from public.organizer_publications where request_key = p_key::uuid;
$$;

-- The stored start of an event's first occurrence, as an ISO string the RPC
-- parses back to the exact same instant.
create function pg_temp.stored_start(p_event uuid) returns text language sql security definer as $$
  select to_char(min(starts_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  from public.event_occurrences where event_id = p_event;
$$;

create function pg_temp.remaining(p_organizer text default 'b0000000-0000-4000-8000-000000000099') returns integer
language sql as $$
  select (public.organizer_publishing_context(p_organizer::uuid) ->> 'remainingThisWeek')::integer;
$$;

create function pg_temp.item(p_list jsonb, p_id uuid) returns jsonb language sql as $$
  select i from jsonb_array_elements(p_list) i where i ->> 'listingId' = p_id::text;
$$;

-- An event written straight into the tables (as the superuser), with one
-- occurrence at the Jones Library, for states the RPCs cannot reach.
create function pg_temp.fixture_event(
  p_id uuid, p_organizer uuid, p_title text, p_status text, p_source text default 'amherst_connect'
) returns void language plpgsql as $$
begin
  insert into public.events (id, organizer_id, title, description, primary_category_id, status, source_type, external_id)
  values (p_id, p_organizer, p_title, 'Fixture', 'd0000000-0000-4000-8000-000000000005', p_status, p_source,
    case when p_source = 'amherst_connect' then null else p_id::text end);
  insert into public.event_categories (event_id, category_id) values (p_id, 'd0000000-0000-4000-8000-000000000005');
  insert into public.event_occurrences (event_id, venue_id, starts_at, source_type, external_id)
  values (p_id, 'c0000000-0000-4000-8000-000000000006', now() + interval '2 days', p_source,
    case when p_source = 'amherst_connect' then null else p_id::text end);
end;
$$;

-- ── Privileges ───────────────────────────────────────────────────────────────

select ok(
  has_function_privilege('authenticated', 'public.update_organizer_event(jsonb)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.withdraw_organizer_listing(jsonb)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.list_my_organizer_listings(uuid)', 'EXECUTE'),
  'authenticated can call the edit, withdraw and list RPCs');
select ok(
  not has_function_privilege('anon', 'public.update_organizer_event(jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.withdraw_organizer_listing(jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.list_my_organizer_listings(uuid)', 'EXECUTE'),
  'anon cannot call the edit, withdraw and list RPCs');
select ok(
  not has_function_privilege('authenticated', 'public.listing_authorize(uuid, boolean)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.listing_validate_event(jsonb, timestamptz, timestamptz)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.listing_authorize(uuid, boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.listing_validate_event(jsonb, timestamptz, timestamptz)', 'EXECUTE'),
  'the shared helpers are internal');

-- ── Lifecycle statuses ───────────────────────────────────────────────────────

select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000099',
  'Status probe', 'published');
select lives_ok(
  format($q$update events set status = %L where id = 'f5000000-0000-4000-8000-000000000001'$q$, s),
  format('events.status accepts %s', s))
from unnest(array['draft', 'published', 'cancelled', 'postponed', 'archived', 'withdrawn', 'removed', 'expired']) as s;
select throws_ok($$update events set status = 'deleted' where id = 'f5000000-0000-4000-8000-000000000001'$$,
  '23514', null, 'events.status rejects an unknown value');
select throws_ok($$update events set status_reason = '' where id = 'f5000000-0000-4000-8000-000000000001'$$,
  '23514', null, 'status_reason cannot be empty');
select lives_ok($$update events set status_reason = 'Spam', status_changed_at = now(),
    status_changed_by = 'a0000000-0000-4000-8000-000000000008' where id = 'f5000000-0000-4000-8000-000000000001'$$,
  'status_reason, status_changed_at and status_changed_by can be set');
delete from events where id = 'f5000000-0000-4000-8000-000000000001';

-- ── No direct organizer writes ───────────────────────────────────────────────

select is((select count(*) from pg_policies where tablename = 'events'
    and policyname in ('organizer_event_insert', 'organizer_event_update')), 0::bigint,
  'the organizer insert and update policies are gone');
select is((select count(*) from information_schema.column_privileges
    where table_schema = 'public' and table_name = 'events' and grantee = 'authenticated'
      and privilege_type in ('INSERT', 'UPDATE')), 0::bigint,
  'authenticated has no INSERT or UPDATE column privilege on events');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select throws_ok($$insert into events (organizer_id, title, primary_category_id)
    values ('b0000000-0000-4000-8000-000000000099', 'Direct draft', 'd0000000-0000-4000-8000-000000000005')$$,
  '42501', null, 'an organizer cannot insert an event directly');
select throws_ok($$update events set title = 'Direct edit' where organizer_id = 'b0000000-0000-4000-8000-000000000099'$$,
  '42501', null, 'an organizer cannot update an event directly');
select throws_ok($$update events set status = 'withdrawn' where organizer_id = 'b0000000-0000-4000-8000-000000000099'$$,
  '42501', null, 'an organizer cannot set a status directly');

-- ── Update: success ──────────────────────────────────────────────────────────

select is(pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', 'e4000000-0000-4000-8000-000000000001'))) ->> 'ok',
  'true', 'the organizer publishes a listing to edit');
reset role;
select is((select count(*) from event_occurrences where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  1::bigint, 'the listing has one occurrence');
select is((select array_agg(category_id order by created_at) from event_categories
    where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  array['d0000000-0000-4000-8000-000000000005']::uuid[], 'publishing stores the category');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
create temporary table before_edit as select pg_temp.remaining() as remaining;
grant select on before_edit to authenticated;
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), jsonb_build_object(
    'title', '  Poetry Night, Redux ',
    'description', 'Open mic for poems and songs.',
    'listingUrl', 'https://example.com/poetry',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '5 Elm Street'),
    'categoryIds', jsonb_build_array('d0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000005',
      'f444f2aa-461f-4e0b-8c6f-6395ee98993b', 'd0000000-0000-4000-8000-000000000002'),
    'startsAt', pg_temp.iso(interval '4 days'),
    'endsAt', pg_temp.iso(interval '4 days 2 hours'))),
  jsonb_build_object('ok', true, 'listingId', pg_temp.event_of('e4000000-0000-4000-8000-000000000001'),
    'remainingThisWeek', (select remaining from before_edit)),
  'updating every field succeeds and returns the same listing and remaining count');
select is(pg_temp.remaining(), (select remaining from before_edit), 'editing does not use a slot');

reset role;
select results_eq(
  $$select title, description, source_url, primary_category_id, updated_by from events
    where id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')$$,
  $$values ('Poetry Night, Redux'::text, 'Open mic for poems and songs.'::text, 'https://example.com/poetry'::text,
            'd0000000-0000-4000-8000-000000000002'::uuid, 'a0000000-0000-4000-8000-000000000007'::uuid)$$,
  'the event fields are updated (title trimmed, first category primary)');
select is((select array_agg(category_id order by created_at) from event_categories
    where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  array['d0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000005',
        'f444f2aa-461f-4e0b-8c6f-6395ee98993b']::uuid[],
  'the categories are replaced, in order, without duplicates');
select results_eq(
  $$select venue_id, location_name, starts_at, ends_at from event_occurrences
    where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')$$,
  $$values (null::uuid, '5 Elm Street'::text, date_trunc('second', now() + interval '4 days'),
            date_trunc('second', now() + interval '4 days 2 hours'))$$,
  'the occurrence is updated');
select is((select count(*) from event_occurrences where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  1::bigint, 'still one occurrence');
select results_eq(
  $$select actor_profile_id, organizer_id, details from audit_log
    where action = 'listing_updated' and event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')$$,
  $$values ('a0000000-0000-4000-8000-000000000007'::uuid, 'b0000000-0000-4000-8000-000000000099'::uuid,
    '{"listingType":"event","title":"Poetry Night, Redux",
      "changedFields":["title","description","listingUrl","location","categoryIds","startsAt","endsAt"]}'::jsonb)$$,
  'one listing_updated audit row lists the changed fields');
select is((select count(*) from audit_log where action like 'event\_%'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')), 0::bigint,
  'editing writes no generic event_update row');
select is((select count(*) from organizer_publications where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')
    and counts_toward_cap and released_at is null), 1::bigint, 'the ledger row is untouched');
select is(current_setting('amherst.listing_rpc', true), 'off', 'the audit-suppression flag is reset after editing');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Redux')), 1::bigint,
  'a student sees the new title in the feed');
select is((select title from event_details(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), now())),
  'Poetry Night, Redux', 'a student sees the new title in Event Details');

-- A partial change records only what changed; sending the same values again is
-- a no-op that writes nothing.
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  (pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), jsonb_build_object(
    'title', 'Poetry Night, Redux II',
    'description', 'Open mic for poems and songs.',
    'listingUrl', 'https://example.com/poetry',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '5 Elm Street'),
    'categoryIds', jsonb_build_array('d0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000005',
      'f444f2aa-461f-4e0b-8c6f-6395ee98993b'),
    'startsAt', pg_temp.iso(interval '4 days'),
    'endsAt', pg_temp.iso(interval '4 days 2 hours'))) ->> 'ok'),
  'true', 'a title-only change succeeds');
reset role;
select is((select count(*) from audit_log where action = 'listing_updated'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')
    and details -> 'changedFields' = '["title"]'::jsonb), 1::bigint, 'only the title is recorded as changed');
select is((select array_agg(category_id order by created_at) from event_categories
    where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  array['d0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000005',
        'f444f2aa-461f-4e0b-8c6f-6395ee98993b']::uuid[], 'unchanged categories keep their order');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  (pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), jsonb_build_object(
    'requestKey', gen_random_uuid(),
    'title', 'Poetry Night, Redux II',
    'description', 'Open mic for poems and songs.',
    'listingUrl', 'https://example.com/poetry',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '5 Elm Street'),
    'categoryIds', jsonb_build_array('d0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000005',
      'f444f2aa-461f-4e0b-8c6f-6395ee98993b'),
    'startsAt', pg_temp.iso(interval '4 days'),
    'endsAt', pg_temp.iso(interval '4 days 2 hours'))) ->> 'ok'),
  'true', 'sending the same values again succeeds (a requestKey is ignored)');
reset role;
select is((select count(*) from audit_log where action = 'listing_updated'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')), 2::bigint,
  'a no-op update writes no audit row');

-- Moving back to a venue clears the typed address; reordering categories counts.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  (pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), jsonb_build_object(
    'title', 'Poetry Night, Redux II',
    'description', 'Open mic for poems and songs.',
    'listingUrl', 'https://example.com/poetry',
    'categoryIds', jsonb_build_array('f444f2aa-461f-4e0b-8c6f-6395ee98993b', 'd0000000-0000-4000-8000-000000000002'),
    'startsAt', pg_temp.iso(interval '4 days'),
    'endsAt', null)) ->> 'ok'),
  'true', 'changing the venue, categories and end succeeds');
reset role;
select results_eq(
  $$select venue_id, location_name, ends_at from event_occurrences
    where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')$$,
  $$values ('c0000000-0000-4000-8000-000000000006'::uuid, null::text, null::timestamptz)$$,
  'the venue replaces the address and the end is cleared');
select is((select primary_category_id from events where id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  'f444f2aa-461f-4e0b-8c6f-6395ee98993b'::uuid, 'the first category is the new primary one');
select is((select count(*) from audit_log where action = 'listing_updated'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')
    and details -> 'changedFields' = '["location","categoryIds","endsAt"]'::jsonb), 1::bigint,
  'location, categories and end are recorded');

-- ── Update: validation ───────────────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select ok(
  (select bool_and(
      pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), v.o) -> 'fieldErrors' is not null
      and pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), v.o) -> 'fieldErrors'
        is not distinct from pg_temp.pub(pg_temp.input(v.o)) -> 'fieldErrors')
   from (values
     ('{"title":""}'::jsonb),
     (jsonb_build_object('title', repeat('x', 121))),
     ('{"description":"   "}'::jsonb),
     (jsonb_build_object('description', repeat('x', 1001))),
     ('{"listingUrl":"http://example.com"}'::jsonb),
     ('{"listingUrl":"https://user@example.com/"}'::jsonb),
     ('{"location":null}'::jsonb),
     ('{"location":{"venueId":"c0000000-0000-4000-8000-000000000006","streetAddress":"1 Main St"}}'::jsonb),
     ('{"location":{"venueId":"c0000000-0000-4000-8000-0000000000ff","streetAddress":null}}'::jsonb),
     ('{"categoryIds":[]}'::jsonb),
     ('{"categoryIds":["d0000000-0000-4000-8000-000000000001"]}'::jsonb),
     ('{"startsAt":"tomorrow"}'::jsonb),
     (jsonb_build_object('startsAt', pg_temp.iso(interval '-1 day'))),
     (jsonb_build_object('startsAt', pg_temp.iso(interval '500 days'))),
     (jsonb_build_object('endsAt', pg_temp.iso(interval '2 days'))),
     (jsonb_build_object('endsAt', pg_temp.iso(interval '40 days')))
   ) as v(o)),
  'update reports the same field errors as publish');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), '{"title":"","description":""}'),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Some fields need changes.',
    'fieldErrors', jsonb_build_object('title', 'Add a title.', 'description', 'Add a description.')),
  'update returns validation with fieldErrors');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), '{"timezone":"Europe/London"}'),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Only America/New_York is supported.'),
  'a bad timezone is reported without a field key');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001'), '{"timezone":"Europe/London","title":""}') -> 'fieldErrors',
  jsonb_build_object('title', 'Add a title.'), 'field errors win over the timezone message');
select is(
  (select title from events where id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  'Poetry Night, Redux II', 'failed updates change nothing');
select is(
  public.update_organizer_event('[]'::jsonb),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Send the listing as a JSON object.'),
  'update needs a JSON object');
select is(
  public.update_organizer_event('{"organizerId":"nope","listingId":"b0000000-0000-4000-8000-000000000099"}'),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'organizerId and listingId must be UUIDs'),
  'update needs a UUID organizerId');
select is(
  public.update_organizer_event('{"organizerId":"b0000000-0000-4000-8000-000000000099"}'),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'organizerId and listingId must be UUIDs'),
  'update needs a listingId');

-- ── Update: a started event ──────────────────────────────────────────────────

select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', 'e4000000-0000-4000-8000-000000000002',
    'title', 'Started Show'))) ->> 'ok', 'true', 'the organizer publishes an event that will have started');
reset role;
update event_occurrences set starts_at = now() - interval '1 hour', ends_at = now() + interval '1 hour'
where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000002');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'),
    jsonb_build_object('title', 'Started Show', 'startsAt', pg_temp.iso(interval '3 days'), 'endsAt', pg_temp.iso(interval '3 days 1 hour'))),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Some fields need changes.',
    'fieldErrors', jsonb_build_object('startsAt', 'This event has started, so its start time can''t change.')),
  'the start of a started event cannot change');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'),
    jsonb_build_object('title', 'Started Show', 'startsAt', pg_temp.iso(interval '-30 minutes'), 'endsAt', pg_temp.iso(interval '2 hours'))) -> 'fieldErrors',
  jsonb_build_object('startsAt', 'This event has started, so its start time can''t change.'),
  'moving the start of a started event is rejected whichever way');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'),
    jsonb_build_object('title', 'Started Show Live', 'startsAt', pg_temp.stored_start(pg_temp.event_of('e4000000-0000-4000-8000-000000000002')),
      'endsAt', pg_temp.iso(interval '2 hours'))) ->> 'ok',
  'true', 'an unchanged start with a new title and end is accepted');
select is((select title from events where id = pg_temp.event_of('e4000000-0000-4000-8000-000000000002')),
  'Started Show Live', 'the started event was renamed');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'),
    jsonb_build_object('title', 'Started Show Live', 'startsAt', pg_temp.stored_start(pg_temp.event_of('e4000000-0000-4000-8000-000000000002')),
      'endsAt', pg_temp.iso(interval '-30 minutes'))) -> 'fieldErrors',
  jsonb_build_object('endsAt', 'The end must be in the future.'),
  'the end of a started event must be in the future');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'),
    jsonb_build_object('title', 'Started Show Live', 'startsAt', 'not a time', 'endsAt', pg_temp.iso(interval '2 hours'))) -> 'fieldErrors',
  jsonb_build_object('startsAt', 'Choose a start date and time.'),
  'an unreadable start on a started event is a normal field error');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'),
    jsonb_build_object('title', 'Started Show Live', 'startsAt', pg_temp.stored_start(pg_temp.event_of('e4000000-0000-4000-8000-000000000002')),
      'endsAt', null)),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Some fields need changes.',
    'fieldErrors', jsonb_build_object('endsAt', 'An event that has started needs an end time in the future.')),
  'a started event cannot drop its end');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'),
    jsonb_build_object('title', 'Started Show Live', 'startsAt', pg_temp.stored_start(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'))))
    -> 'fieldErrors',
  jsonb_build_object('endsAt', 'An event that has started needs an end time in the future.'),
  'a started event cannot leave its end out either');
select is((select ends_at is not null from event_occurrences where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000002')), true,
  'the refused edit left the end in place');
-- An event that started with no end time (no longer possible through an edit)
-- has ended, so it is history.
reset role;
update event_occurrences set ends_at = null where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000002');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000002'),
    jsonb_build_object('title', 'Started Show Live Again', 'startsAt', pg_temp.stored_start(pg_temp.event_of('e4000000-0000-4000-8000-000000000002')),
      'endsAt', pg_temp.iso(interval '2 hours'))),
  jsonb_build_object('ok', false, 'code', 'not_editable', 'message', 'This listing has ended, so it can''t be edited.'),
  'a started event with no end time has ended and is not editable');
select is(pg_temp.remaining(), (select remaining from before_edit) - 1,
  'publishing the second listing used one slot and editing none');

-- ── Update: authorization, not_found, not_editable ───────────────────────────

reset role;
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000010', 'f3000000-0000-4000-8000-000000000001',
  'Other org event', 'published');
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000011', 'b0000000-0000-4000-8000-000000000099',
  'Localist-style event', 'published', 'localist');
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000012', 'b0000000-0000-4000-8000-000000000099',
  'Draft event', 'draft');
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000013', 'b0000000-0000-4000-8000-000000000099',
  'Removed event', 'removed');
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000014', 'b0000000-0000-4000-8000-000000000099',
  'Expired event', 'expired');
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000015', 'b0000000-0000-4000-8000-000000000099',
  'Archived event', 'archived');
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000016', 'b0000000-0000-4000-8000-000000000099',
  'Withdrawn event', 'withdrawn');
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000017', 'b0000000-0000-4000-8000-000000000099',
  'Legacy live event', 'published');
update events set status_reason = 'Spam', status_changed_at = now() where id = 'f5000000-0000-4000-8000-000000000013';
update events set status_reason = 'Internal note', status_changed_at = now() where id = 'f5000000-0000-4000-8000-000000000016';

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.upd('f5000000-0000-4000-8000-000000000010'),
  jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'We couldn''t find that listing.'),
  'another organizer''s listing is not found');
select is(pg_temp.upd('f5000000-0000-4000-8000-000000000011') ->> 'code', 'not_found',
  'an event that is not organizer-owned is not found');
select is(pg_temp.upd(gen_random_uuid()) ->> 'code', 'not_found', 'a missing listing is not found');
select is(pg_temp.upd('f5000000-0000-4000-8000-000000000012'),
  jsonb_build_object('ok', false, 'code', 'not_editable', 'message', 'This listing can''t be edited because it is not live.'),
  'a draft is not editable');
select is(pg_temp.upd('f5000000-0000-4000-8000-000000000013') ->> 'message',
  'This listing can''t be edited because it is removed.', 'a removed listing is not editable');
select is(pg_temp.upd('f5000000-0000-4000-8000-000000000014') ->> 'message',
  'This listing can''t be edited because it is expired.', 'an expired listing is not editable');
select is(pg_temp.upd('f5000000-0000-4000-8000-000000000015') ->> 'message',
  'This listing can''t be edited because it is not live.', 'an archived event is not editable');
select is(pg_temp.upd('f5000000-0000-4000-8000-000000000016') ->> 'message',
  'This listing can''t be edited because it is withdrawn.', 'a withdrawn listing is not editable');
select is(public.update_organizer_event(pg_temp.input(jsonb_build_object(
    'organizerId', 'f3000000-0000-4000-8000-000000000001',
    'listingId', 'f5000000-0000-4000-8000-000000000010'))) ->> 'code',
  'not_member', 'a non-member cannot edit for another organizer');

select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  jsonb_build_object('ok', false, 'code', 'not_member', 'message', 'You are not a member of this organizer.'),
  'a student cannot edit a listing');
select pg_temp.as_user('f2000000-0000-4000-8000-000000000001');
select is(pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001')) ->> 'code', 'not_member',
  'a member of another organizer cannot edit this one''s listing');
select is(public.update_organizer_event(pg_temp.input(jsonb_build_object(
    'organizerId', 'f3000000-0000-4000-8000-000000000001',
    'listingId', pg_temp.event_of('e4000000-0000-4000-8000-000000000001')))) ->> 'code',
  'not_found', 'claiming another organizer''s listing as one''s own is not found');

reset role;
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000020', 'f3000000-0000-4000-8000-000000000002',
  'Revoked org event', 'published');
insert into organizer_publications (organizer_id, request_key, listing_type, event_id, week_start, published_by)
values ('f3000000-0000-4000-8000-000000000002', 'e4000000-0000-4000-8000-0000000000f1', 'event',
  'f5000000-0000-4000-8000-000000000020', publication_week_start(now()), 'f2000000-0000-4000-8000-000000000002');
set local role authenticated;
select pg_temp.as_user('f2000000-0000-4000-8000-000000000002');
select is(public.update_organizer_event(pg_temp.input(jsonb_build_object(
    'organizerId', 'f3000000-0000-4000-8000-000000000002',
    'listingId', 'f5000000-0000-4000-8000-000000000020'))),
  jsonb_build_object('ok', false, 'code', 'posting_revoked', 'message', 'Posting access for this organizer has been revoked.'),
  'a revoked organizer cannot edit');
select is(pg_temp.wd('f5000000-0000-4000-8000-000000000020', 'f3000000-0000-4000-8000-000000000002') ->> 'code',
  'posting_revoked', 'a revoked organizer cannot withdraw either');

reset role;
update app_config set value = 'false' where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  jsonb_build_object('ok', false, 'code', 'organizer_content_disabled', 'message', 'Posting is temporarily unavailable.'),
  'the kill switch blocks editing');
select is(pg_temp.pub(pg_temp.input()) ->> 'code', 'organizer_content_disabled', 'the kill switch still blocks publishing');
reset role;
update app_config set value = 'true' where key = 'organizer_content_enabled';

-- ── Update: ended listings and stale coordinates ─────────────────────────────

reset role;
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000030', 'b0000000-0000-4000-8000-000000000099',
  'Ended event', 'published');
update event_occurrences set starts_at = now() - interval '3 hours', ends_at = now() - interval '1 hour'
where event_id = 'f5000000-0000-4000-8000-000000000030';
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000031', 'b0000000-0000-4000-8000-000000000099',
  'Running event', 'published');
update event_occurrences set starts_at = now() - interval '3 hours', ends_at = now() + interval '1 hour'
where event_id = 'f5000000-0000-4000-8000-000000000031';
-- Two occurrences: the listing has ended only when the latest one has.
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000032', 'b0000000-0000-4000-8000-000000000099',
  'Two-occurrence event', 'published');
update event_occurrences set starts_at = now() - interval '3 days', ends_at = now() - interval '3 days' + interval '1 hour'
where event_id = 'f5000000-0000-4000-8000-000000000032';
insert into event_occurrences (event_id, venue_id, starts_at, source_type, external_id)
values ('f5000000-0000-4000-8000-000000000032', 'c0000000-0000-4000-8000-000000000006', now() + interval '2 days',
  'amherst_connect', null);
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  pg_temp.upd('f5000000-0000-4000-8000-000000000030', jsonb_build_object('title', 'Ended event',
    'startsAt', pg_temp.stored_start('f5000000-0000-4000-8000-000000000030'))),
  jsonb_build_object('ok', false, 'code', 'not_editable', 'message', 'This listing has ended, so it can''t be edited.'),
  'an event whose end has passed is not editable');
select is((select title from events where id = 'f5000000-0000-4000-8000-000000000030'), 'Ended event',
  'the ended event was left alone');
select is(
  pg_temp.upd('f5000000-0000-4000-8000-000000000031', jsonb_build_object('title', 'Running event renamed',
    'startsAt', pg_temp.stored_start('f5000000-0000-4000-8000-000000000031'),
    'endsAt', pg_temp.iso(interval '1 hour'))) ->> 'ok',
  'true', 'a started event that has not ended is still editable');
select isnt(
  pg_temp.upd('f5000000-0000-4000-8000-000000000032') ->> 'code', 'not_editable',
  'a listing with a later occurrence has not ended');

create temporary table ended_list as select public.list_my_organizer_listings('b0000000-0000-4000-8000-000000000099') as items;
grant select on ended_list to authenticated;
select is(pg_temp.item((select items from ended_list), 'f5000000-0000-4000-8000-000000000030') ->> 'canEdit', 'false',
  'an ended listing cannot be edited');
select is(pg_temp.item((select items from ended_list), 'f5000000-0000-4000-8000-000000000030') ->> 'canWithdraw', 'true',
  'an ended listing that has not been expired yet can still be withdrawn');
select is(pg_temp.item((select items from ended_list), pg_temp.event_of('e4000000-0000-4000-8000-000000000002')) ->> 'canEdit', 'false',
  'a started event with no end time cannot be edited');
select is(pg_temp.item((select items from ended_list), 'f5000000-0000-4000-8000-000000000031') ->> 'canEdit', 'true',
  'a running listing can be edited');
select is(pg_temp.item((select items from ended_list), 'f5000000-0000-4000-8000-000000000032') ->> 'canEdit', 'true',
  'a listing with a later occurrence can be edited');

-- A pin set for the old address must not outlive it.
reset role;
select pg_temp.fixture_event('f5000000-0000-4000-8000-000000000033', 'b0000000-0000-4000-8000-000000000099',
  'Pinned event', 'published');
update event_occurrences
set venue_id = null, location_name = '10 Old Rd, Amherst',
    coordinates = extensions.st_point(-72.5, 42.4, 4326)::extensions.geography
where event_id = 'f5000000-0000-4000-8000-000000000033';
create temporary table pinned_start as
  select pg_temp.stored_start('f5000000-0000-4000-8000-000000000033') as starts;
grant select on pinned_start to authenticated;
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is((select count(*)::integer from public.map_occurrences_in_bounds(
    42.3, -72.6, 42.5, -72.4, now(), now() + interval '30 days')
    where event_id = 'f5000000-0000-4000-8000-000000000033'),
  1, 'the pinned event shows on the map before the edit');
select is(
  pg_temp.upd('f5000000-0000-4000-8000-000000000033', jsonb_build_object('title', 'Pinned event, renamed',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '10 Old Rd, Amherst'),
    'startsAt', (select starts from pinned_start))) ->> 'ok',
  'true', 'an edit that leaves the location alone succeeds');
select ok((select o.coordinates is not null from event_occurrences o where o.event_id = 'f5000000-0000-4000-8000-000000000033'),
  'an edit that leaves the location alone keeps the pin');
select is((select count(*)::integer from public.map_occurrences_in_bounds(
    42.3, -72.6, 42.5, -72.4, now(), now() + interval '30 days')
    where event_id = 'f5000000-0000-4000-8000-000000000033'),
  1, 'the pin still shows on the map after an unrelated edit');
select is(
  pg_temp.upd('f5000000-0000-4000-8000-000000000033', jsonb_build_object('title', 'Pinned event, renamed',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '99 New St, Amherst'),
    'startsAt', (select starts from pinned_start))) ->> 'ok',
  'true', 'the organizer moves the event to a new address');
select ok((select o.coordinates is null from event_occurrences o where o.event_id = 'f5000000-0000-4000-8000-000000000033'),
  'changing the address clears the old coordinates');
select is((select count(*)::integer from public.map_occurrences_in_bounds(
    42.3, -72.6, 42.5, -72.4, now(), now() + interval '30 days')
    where event_id = 'f5000000-0000-4000-8000-000000000033'),
  0, 'the map no longer returns the old point');
reset role;
update event_occurrences set coordinates = extensions.st_point(-72.5, 42.4, 4326)::extensions.geography
where event_id = 'f5000000-0000-4000-8000-000000000033';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  pg_temp.upd('f5000000-0000-4000-8000-000000000033', jsonb_build_object('title', 'Pinned event, renamed',
    'location', jsonb_build_object('venueId', 'c0000000-0000-4000-8000-000000000006', 'streetAddress', null),
    'startsAt', (select starts from pinned_start))) ->> 'ok',
  'true', 'the organizer moves the event to a venue');
select is((select count(*)::integer from public.map_occurrences_in_bounds(
    42.3, -72.6, 42.5, -72.4, now(), now() + interval '30 days')
    where event_id = 'f5000000-0000-4000-8000-000000000033'
      and abs(latitude - 42.4) < 0.000001 and abs(longitude + 72.5) < 0.000001),
  0, 'moving to a venue also drops the old pin; the venue''s own point is used');

-- ── Withdraw: shape and authorization ────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(public.withdraw_organizer_listing('"x"'::jsonb),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Send the listing as a JSON object.'),
  'withdraw needs a JSON object');
select is(public.withdraw_organizer_listing('{"organizerId":"nope","listingType":"event","listingId":"b0000000-0000-4000-8000-000000000099"}'),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'organizerId and listingId must be UUIDs'),
  'withdraw needs UUIDs');
select is(public.withdraw_organizer_listing('{"organizerId":"b0000000-0000-4000-8000-000000000099","listingType":"event"}'),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'organizerId and listingId must be UUIDs'),
  'withdraw needs a listingId');
select is(public.withdraw_organizer_listing(jsonb_build_object('organizerId', 'b0000000-0000-4000-8000-000000000099',
    'listingType', 'event ', 'listingId', gen_random_uuid())),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'listingType must be event or deal'),
  'withdraw needs a known listingType');
select is(public.withdraw_organizer_listing(jsonb_build_object('organizerId', 'b0000000-0000-4000-8000-000000000099',
    'listingId', gen_random_uuid())) ->> 'message',
  'listingType must be event or deal', 'withdraw needs a listingType');
select is(pg_temp.wd(gen_random_uuid(), 'b0000000-0000-4000-8000-000000000099', 'deal'),
  jsonb_build_object('ok', false, 'code', 'not_found', 'message', 'We couldn''t find that listing.'),
  'a deal is not found until deals arrive');
select is(pg_temp.wd(gen_random_uuid()) ->> 'code', 'not_found', 'a missing listing is not found');
select is(pg_temp.wd('f5000000-0000-4000-8000-000000000010') ->> 'code', 'not_found', 'another organizer''s listing is not found');
select is(pg_temp.wd('f5000000-0000-4000-8000-000000000011') ->> 'code', 'not_found', 'a Localist-style event is not found');
select is(pg_temp.wd('f5000000-0000-4000-8000-000000000013'),
  jsonb_build_object('ok', false, 'code', 'not_editable', 'message', 'This listing can''t be withdrawn because it is removed.'),
  'a removed listing cannot be withdrawn');
select is(pg_temp.wd('f5000000-0000-4000-8000-000000000014') ->> 'message',
  'This listing can''t be withdrawn because it is expired.', 'an expired listing cannot be withdrawn');
select is(pg_temp.wd('f5000000-0000-4000-8000-000000000012') ->> 'message',
  'This listing can''t be withdrawn because it is not live.', 'a draft cannot be withdrawn');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  jsonb_build_object('ok', false, 'code', 'not_member', 'message', 'You are not a member of this organizer.'),
  'a student cannot withdraw a listing');
select pg_temp.as_user('f2000000-0000-4000-8000-000000000001');
select is(pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001')) ->> 'code', 'not_member',
  'a member of another organizer cannot withdraw this one''s listing');

-- ── Withdraw: success, hiding, slots ─────────────────────────────────────────

-- Solo Org: one listing for the hiding checks, a control and one more for the
-- reminder check.
select pg_temp.as_user('f2000000-0000-4000-8000-000000000003');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('organizerId', 'f3000000-0000-4000-8000-000000000003',
    'requestKey', 'e4000000-0000-4000-8000-0000000000a1', 'title', 'Zebrafest'))) ->> 'ok',
  'true', 'Solo Org publishes Zebrafest');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('organizerId', 'f3000000-0000-4000-8000-000000000003',
    'requestKey', 'e4000000-0000-4000-8000-0000000000a2', 'title', 'Control Concert',
    'startsAt', pg_temp.iso(interval '30 minutes')))) ->> 'ok',
  'true', 'Solo Org publishes a control listing starting soon');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('organizerId', 'f3000000-0000-4000-8000-000000000003',
    'requestKey', 'e4000000-0000-4000-8000-0000000000a3', 'title', 'Doomed Concert',
    'startsAt', pg_temp.iso(interval '30 minutes')))) ->> 'ok',
  'true', 'Solo Org publishes a listing starting soon that will be withdrawn');
reset role;
update profiles set notify_saved_reminders = true where id = 'a0000000-0000-4000-8000-000000000001';
insert into bookmarks (profile_id, event_id) values
  ('a0000000-0000-4000-8000-000000000001', pg_temp.event_of('e4000000-0000-4000-8000-0000000000a2')),
  ('a0000000-0000-4000-8000-000000000001', pg_temp.event_of('e4000000-0000-4000-8000-0000000000a3'));

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Zebrafest')), 1::bigint, 'a student sees Zebrafest in the feed');
select is((select count(*) from event_details(pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1'), now())), 1::bigint,
  'a student can open Zebrafest');
select is((select count(*) from map_occurrences_in_bounds(42.37, -72.55, 42.40, -72.50, now(), now() + interval '10 days')
          where event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')), 1::bigint, 'Zebrafest is on the Map');
select is((select count(*) from event_feed_organizations(now()) where name = 'Solo Org'), 1::bigint,
  'Solo Org is in the organizer filter list');

select pg_temp.as_user('f2000000-0000-4000-8000-000000000003');
create temporary table before_withdraw as select pg_temp.remaining('f3000000-0000-4000-8000-000000000003') as remaining;
grant select on before_withdraw to authenticated;
select is(
  pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1'), 'f3000000-0000-4000-8000-000000000003'),
  jsonb_build_object('ok', true, 'listingId', pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1'),
    'remainingThisWeek', (select remaining from before_withdraw) + 1),
  'withdrawing a listing from this week returns its slot');
select is(pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-0000000000a3'), 'f3000000-0000-4000-8000-000000000003') ->> 'ok',
  'true', 'withdrawing the reminder listing succeeds');
select is(pg_temp.remaining('f3000000-0000-4000-8000-000000000003'), (select remaining from before_withdraw) + 2,
  'each same-week withdrawal returns a slot');

select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Zebrafest')), 0::bigint, 'a student no longer sees it in the feed');
select is((select count(*) from event_details(pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1'), now())), 0::bigint,
  'a student can no longer open Event Details');
select is((select count(*) from map_occurrences_in_bounds(42.37, -72.55, 42.40, -72.50, now(), now() + interval '10 days')
          where event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')), 0::bigint, 'it is off the Map');
select is((select count(*) from event_feed_organizations(now()) where name = 'Solo Org'), 1::bigint,
  'Solo Org stays in the organizer filter list while it has a live listing');
select is((select count(*) from events where id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')), 0::bigint,
  'a student cannot read the withdrawn event row');
select is((select count(*) from event_occurrences where event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')),
  0::bigint, 'a student cannot read its occurrences');
select is((select count(*) from event_categories where event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')),
  0::bigint, 'a student cannot read its categories');

reset role;
select results_eq(
  $$select status, status_reason, status_changed_by, status_changed_at is not null, updated_by
    from events where id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')$$,
  $$values ('withdrawn'::text, null::text, 'f2000000-0000-4000-8000-000000000003'::uuid, true,
            'f2000000-0000-4000-8000-000000000003'::uuid)$$,
  'withdrawing sets the status and who and when');
select results_eq(
  $$select counts_toward_cap, released_at is not null from organizer_publications
    where event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')$$,
  $$values (false, true)$$, 'the ledger row stops counting and records the release');
select results_eq(
  $$select actor_profile_id, organizer_id, details from audit_log where action = 'listing_withdrawn'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')$$,
  $$values ('f2000000-0000-4000-8000-000000000003'::uuid, 'f3000000-0000-4000-8000-000000000003'::uuid,
    '{"listingType":"event","title":"Zebrafest","slotRestored":true}'::jsonb)$$,
  'one listing_withdrawn audit row records the slot');
select is((select count(*) from audit_log where action like 'event\_%'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')), 0::bigint,
  'withdrawing writes no generic event_update row');
select is(current_setting('amherst.listing_rpc', true), 'off', 'the audit-suppression flag is reset after withdrawing');

-- Saved-event reminders only consider live listings.
select enqueue_saved_event_reminders();
select is((select count(*) from notification_inbox
    where occurrence_id in (select id from event_occurrences
      where event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a2'))), 1::bigint,
  'the control listing gets a saved-event reminder');
select is((select count(*) from notification_inbox
    where occurrence_id in (select id from event_occurrences
      where event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a3'))), 0::bigint,
  'a withdrawn listing gets no saved-event reminder');

-- With its last live listing withdrawn the organizer leaves the filter list.
set local role authenticated;
select pg_temp.as_user('f2000000-0000-4000-8000-000000000003');
select is(pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-0000000000a2'), 'f3000000-0000-4000-8000-000000000003') ->> 'ok',
  'true', 'withdrawing the last live listing succeeds');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from event_feed_organizations(now()) where name = 'Solo Org'), 0::bigint,
  'an organizer with no live listings is not in the organizer filter list');

-- Idempotent withdraw, replay after withdraw.
select pg_temp.as_user('f2000000-0000-4000-8000-000000000003');
select is(pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1'), 'f3000000-0000-4000-8000-000000000003'),
  jsonb_build_object('ok', true, 'listingId', pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1'),
    'remainingThisWeek', (select remaining from before_withdraw) + 3),
  'withdrawing again is ok and changes nothing');
reset role;
select is((select count(*) from audit_log where action = 'listing_withdrawn'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')), 1::bigint,
  'the second withdrawal writes no second audit row');
set local role authenticated;
select pg_temp.as_user('f2000000-0000-4000-8000-000000000003');
select is(
  pg_temp.pub(pg_temp.input(jsonb_build_object('organizerId', 'f3000000-0000-4000-8000-000000000003',
    'requestKey', 'e4000000-0000-4000-8000-0000000000a1', 'title', 'Different'))),
  jsonb_build_object('ok', true, 'listingId', pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1'),
    'remainingThisWeek', (select remaining from before_withdraw) + 3),
  'replaying the publish key of a withdrawn listing still returns it');
select is(pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1'),
    jsonb_build_object('organizerId', 'f3000000-0000-4000-8000-000000000003')) ->> 'code',
  'not_editable', 'a withdrawn listing cannot be edited');

-- A listing from an earlier week gives no slot back.
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', 'e4000000-0000-4000-8000-0000000000b1',
    'title', 'Last Week Listing'))) ->> 'ok', 'true', 'the organizer publishes a listing to age');
reset role;
update organizer_publications
set week_start = publication_week_start(now() - interval '7 days'), published_at = now() - interval '7 days'
where request_key = 'e4000000-0000-4000-8000-0000000000b1';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
create temporary table before_old as select pg_temp.remaining() as remaining;
grant select on before_old to authenticated;
select is(pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-0000000000b1')),
  jsonb_build_object('ok', true, 'listingId', pg_temp.event_of('e4000000-0000-4000-8000-0000000000b1'),
    'remainingThisWeek', (select remaining from before_old)),
  'withdrawing a listing from a previous week does not change this week''s remaining');
reset role;
select results_eq(
  $$select counts_toward_cap, released_at is null from organizer_publications
    where request_key = 'e4000000-0000-4000-8000-0000000000b1'$$,
  $$values (true, true)$$, 'the old ledger row is left as it was');
select is((select details ->> 'slotRestored' from audit_log where action = 'listing_withdrawn'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000b1')), 'false', 'the audit row records no slot restored');
select is((select status from events where id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000b1')), 'withdrawn',
  'the old listing is withdrawn');

-- A listing published this week that has already started gives no slot back;
-- withdrawing it still succeeds.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', 'e4000000-0000-4000-8000-0000000000b2',
    'title', 'Already Started'))) ->> 'ok', 'true', 'the organizer publishes a listing that will have started');
reset role;
update event_occurrences set starts_at = now() - interval '2 hours'
where event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000b2');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
create temporary table before_started as select pg_temp.remaining() as remaining;
grant select on before_started to authenticated;
select is(pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-0000000000b2')),
  jsonb_build_object('ok', true, 'listingId', pg_temp.event_of('e4000000-0000-4000-8000-0000000000b2'),
    'remainingThisWeek', (select remaining from before_started)),
  'withdrawing a same-week listing that has started succeeds without returning a slot');
reset role;
select results_eq(
  $$select counts_toward_cap, released_at is null from organizer_publications
    where request_key = 'e4000000-0000-4000-8000-0000000000b2'$$,
  $$values (true, true)$$, 'the ledger row of a started listing still counts');
select is((select details ->> 'slotRestored' from audit_log where action = 'listing_withdrawn'
    and event_id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000b2')), 'false',
  'the audit row records no slot restored for a started listing');
select is((select status from events where id = pg_temp.event_of('e4000000-0000-4000-8000-0000000000b2')), 'withdrawn',
  'the started listing is withdrawn');

-- A legacy live event with no ledger row can be withdrawn too; the kill switch
-- does not block withdrawing.
update app_config set value = 'false' where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.wd('f5000000-0000-4000-8000-000000000017') ->> 'ok', 'true',
  'withdraw works with the kill switch off, for an event with no ledger row');
reset role;
select is((select details ->> 'slotRestored' from audit_log where action = 'listing_withdrawn'
    and event_id = 'f5000000-0000-4000-8000-000000000017'), 'false', 'a ledger-less event restores no slot');
update app_config set value = 'true' where key = 'organizer_content_enabled';

-- ── List my listings ─────────────────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('f2000000-0000-4000-8000-000000000003');
create temporary table solo_list as select public.list_my_organizer_listings('f3000000-0000-4000-8000-000000000003') as items;
grant select on solo_list to authenticated;
select is(jsonb_typeof((select items from solo_list)), 'array', 'the list is a JSON array');
select is(jsonb_array_length((select items from solo_list)), 3, 'Solo Org lists its three listings');
select is(pg_temp.item((select items from solo_list), pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')) ->> 'status',
  'withdrawn', 'a withdrawn listing is withdrawn');
select is(pg_temp.item((select items from solo_list), pg_temp.event_of('e4000000-0000-4000-8000-0000000000a2')) -> 'saveCount',
  '1'::jsonb, 'the list counts the saves');
select is(pg_temp.item((select items from solo_list), pg_temp.event_of('e4000000-0000-4000-8000-0000000000a1')) -> 'saveCount',
  '0'::jsonb, 'a listing nobody saved has no saves');

select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
reset role;
-- Give the ledger a publication time that differs from events.created_at, so
-- the test can tell which of the two the list reads.
update organizer_publications set published_at = now() - interval '3 days'
where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
create temporary table book_list as select public.list_my_organizer_listings('b0000000-0000-4000-8000-000000000099') as items;
grant select on book_list to authenticated;
select is((select items -> 0 ->> 'status' from book_list), 'live', 'live listings come first');
select ok((select bool_and(i ->> 'status' in ('live', 'withdrawn', 'removed', 'expired'))
    from jsonb_array_elements((select items from book_list)) i), 'only the four API statuses appear');
select ok((select bool_and(i ->> 'listingType' = 'event') from jsonb_array_elements((select items from book_list)) i),
  'every item is an event');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000012') , null,
  'drafts are not listed');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000015'), null, 'archived events are not listed');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000011'), null, 'Localist-style events are not listed');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000010'), null,
  'another organizer''s events are not listed');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000013') ->> 'status', 'removed',
  'a removed event is removed');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000013') ->> 'removalReason', 'Spam',
  'a removed event shows its removal reason');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000014') ->> 'status', 'expired',
  'an expired event is expired');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000016') -> 'removalReason', 'null'::jsonb,
  'only removed events show a removal reason');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000016') ->> 'status', 'withdrawn',
  'a withdrawn event is withdrawn');
select results_eq(
  $$select i ->> 'canEdit', i ->> 'canWithdraw' from jsonb_array_elements((select items from book_list)) i
    where i ->> 'status' <> 'live' and i ->> 'listingId' = 'f5000000-0000-4000-8000-000000000016'$$,
  $$values ('false'::text, 'false'::text)$$, 'a listing that is not live cannot be edited or withdrawn');
select results_eq(
  $$select i ->> 'canEdit', i ->> 'canWithdraw' from jsonb_array_elements((select items from book_list)) i
    where i ->> 'listingId' = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')::text$$,
  $$values ('true'::text, 'true'::text)$$, 'a live listing can be edited and withdrawn');
select is(
  pg_temp.item((select items from book_list), pg_temp.event_of('e4000000-0000-4000-8000-000000000001')) - 'publishedAt' - 'updatedAt',
  jsonb_build_object(
    'listingType', 'event',
    'listingId', pg_temp.event_of('e4000000-0000-4000-8000-000000000001'),
    'status', 'live',
    'title', 'Poetry Night, Redux II',
    'description', 'Open mic for poems and songs.',
    'listingUrl', 'https://example.com/poetry',
    'categoryIds', jsonb_build_array('f444f2aa-461f-4e0b-8c6f-6395ee98993b', 'd0000000-0000-4000-8000-000000000002'),
    'startsAt', (select starts_at from event_occurrences where event_id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
    'endsAt', null,
    'location', jsonb_build_object('venueId', 'c0000000-0000-4000-8000-000000000006',
      'venueName', (select name from venues where id = 'c0000000-0000-4000-8000-000000000006'), 'streetAddress', null),
    'statusChangedAt', null,
    'removalReason', null,
    'canEdit', true,
    'canWithdraw', true,
    'saveCount', 0),
  'a listing item has the documented shape');
select is((select (pg_temp.item(items, pg_temp.event_of('e4000000-0000-4000-8000-000000000001')) ->> 'publishedAt')::timestamptz
    from book_list), now() - interval '3 days', 'publishedAt comes from the ledger');
select isnt((select (pg_temp.item(items, pg_temp.event_of('e4000000-0000-4000-8000-000000000001')) ->> 'publishedAt')::timestamptz
    from book_list), (select created_at from events where id = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')),
  'publishedAt is not events.created_at');
select is(pg_temp.item((select items from book_list), 'f5000000-0000-4000-8000-000000000016') ->> 'statusChangedAt' is not null,
  true, 'statusChangedAt is returned');
select ok((select (i ->> 'startsAt')::timestamptz from jsonb_array_elements((select items from book_list)) i limit 1) is not null,
  'startsAt is returned');
select ok((select bool_and(prev >= cur) from (
    select (i ->> 'startsAt')::timestamptz as cur,
           lag((i ->> 'startsAt')::timestamptz) over (order by ord) as prev,
           i ->> 'status' as st, lag(i ->> 'status') over (order by ord) as prev_st
    from jsonb_array_elements((select items from book_list)) with ordinality as t(i, ord)
  ) x where prev is not null and st = prev_st), 'listings with the same status are newest start first');

reset role;
update app_config set value = 'false' where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select results_eq(
  $$select i ->> 'canEdit', i ->> 'canWithdraw'
    from jsonb_array_elements(public.list_my_organizer_listings('b0000000-0000-4000-8000-000000000099')) i
    where i ->> 'listingId' = pg_temp.event_of('e4000000-0000-4000-8000-000000000001')::text$$,
  $$values ('false'::text, 'true'::text)$$, 'with the kill switch off a live listing can be withdrawn but not edited');
reset role;
update app_config set value = 'true' where key = 'organizer_content_enabled';

set local role authenticated;
select pg_temp.as_user('f2000000-0000-4000-8000-000000000002');
select results_eq(
  $$select i ->> 'status', i ->> 'canEdit', i ->> 'canWithdraw'
    from jsonb_array_elements(public.list_my_organizer_listings('f3000000-0000-4000-8000-000000000002')) i$$,
  $$values ('live'::text, 'false'::text, 'false'::text)$$,
  'members of a revoked organizer can read their listings but not change them');
select pg_temp.as_user('f2000000-0000-4000-8000-000000000001');
select throws_ok($$select public.list_my_organizer_listings('b0000000-0000-4000-8000-000000000099')$$,
  '42501', 'not_member', 'a member of another organizer cannot list');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select throws_ok($$select public.list_my_organizer_listings('b0000000-0000-4000-8000-000000000099')$$,
  '42501', 'not_member', 'a student cannot list');
select pg_temp.as_user('f2000000-0000-4000-8000-000000000004');
select throws_ok($$select public.list_my_organizer_listings('f3000000-0000-4000-8000-000000000003')$$,
  '42501', 'not_member', 'a stranger cannot list');

reset role;
update organizer_memberships set revoked_at = now()
where organizer_id = 'b0000000-0000-4000-8000-000000000099' and profile_id = 'a0000000-0000-4000-8000-000000000007';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select throws_ok($$select public.list_my_organizer_listings('b0000000-0000-4000-8000-000000000099')$$,
  '42501', 'not_member', 'a revoked membership cannot list');
select is(pg_temp.wd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001')) ->> 'code', 'not_member',
  'a revoked membership cannot withdraw');
select is(pg_temp.upd(pg_temp.event_of('e4000000-0000-4000-8000-000000000001')) ->> 'code', 'not_member',
  'a revoked membership cannot edit');

select * from finish();
rollback;
