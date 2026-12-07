begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;
select no_plan();

-- This file must pass on a database that integration tests have already used,
-- so global counts are taken as deltas from these baselines (now() is the
-- transaction start: only rows written by this file are at or after it).
create temporary table baseline_config as
  select c.key, c.value, p.display_name as updated_by_name
  from public.app_config c left join public.profiles p on p.id = c.updated_by;
grant select on baseline_config to authenticated;

-- Task 2.3: deals, reviewer moderation, expiry, the kill switch and the
-- Localist sync switch. Uses the seeded demo organizer (Sample Bookshop,
-- seed.organizer) plus fixture organizers.

-- Seeded identities (supabase/scripts/seed-data.mjs).
--   a0…01 seed.student1   a0…07 seed.organizer (Jordan Lee)   a0…08 seed.reviewer (Reese Reviewer)
--   b0…99 Sample Bookshop (approved, cap 3; raised to 20 here)   b0…05 Campus Arts Series (Localist)
--   c0…06 Jones Library (has coordinates)
--   d0…02 Arts & Culture, d0…05 Food & Drink (selectable), d0…01 Music (not selectable)

insert into auth.users (id, email) values
  ('f6000000-0000-4000-8000-000000000001', 'deals.solo@example.test'),
  ('f6000000-0000-4000-8000-000000000002', 'deals.revoked@example.test'),
  ('f6000000-0000-4000-8000-000000000003', 'deals.mod@example.test'),
  ('f6000000-0000-4000-8000-000000000004', 'deals.expiry@example.test');
insert into profiles (id, display_name, role)
select id, 'Deals test ' || right(id::text, 1), 'user' from auth.users where id::text like 'f6000000-%';

insert into organizers (id, name, approved_at, posting_revoked_at, posting_revoked_by, posting_revocation_reason) values
  ('f7000000-0000-4000-8000-000000000001', 'Solo Deal Org', now(), null, null, null),
  ('f7000000-0000-4000-8000-000000000002', 'Revoked Deal Org', now(), now(), 'a0000000-0000-4000-8000-000000000008', 'test'),
  ('f7000000-0000-4000-8000-000000000003', 'Bare Org', now(), null, null, null),
  ('f7000000-0000-4000-8000-000000000004', 'Expiry Org', now(), null, null, null),
  ('f7000000-0000-4000-8000-000000000005', 'Mod Org', now(), null, null, null);
insert into organizer_memberships (organizer_id, profile_id, role) values
  ('f7000000-0000-4000-8000-000000000001', 'f6000000-0000-4000-8000-000000000001', 'manager'),
  ('f7000000-0000-4000-8000-000000000002', 'f6000000-0000-4000-8000-000000000002', 'manager'),
  ('f7000000-0000-4000-8000-000000000004', 'f6000000-0000-4000-8000-000000000004', 'manager'),
  ('f7000000-0000-4000-8000-000000000005', 'f6000000-0000-4000-8000-000000000003', 'manager');
-- Plenty of room under the cap for Sample Bookshop; Solo Deal Org tests the
-- shared cap with exactly 3. Bare Org has no settings row (default cap).
update organizer_publishing_settings set weekly_cap = 20
where organizer_id = 'b0000000-0000-4000-8000-000000000099';
insert into organizer_publishing_settings (organizer_id, weekly_cap, updated_by) values
  ('f7000000-0000-4000-8000-000000000001', 3, 'a0000000-0000-4000-8000-000000000008'),
  ('f7000000-0000-4000-8000-000000000004', 10, 'a0000000-0000-4000-8000-000000000008'),
  ('f7000000-0000-4000-8000-000000000005', 10, 'a0000000-0000-4000-8000-000000000008');

create function pg_temp.as_user(p_id text) returns void language sql as $$
  select set_config('request.jwt.claim.sub', p_id, true);
$$;

-- An ISO instant (with microseconds, so it round-trips exactly) relative to now().
create function pg_temp.iso(p_offset interval) returns text language sql as $$
  select to_char((now() + p_offset) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
$$;

-- Midnight today in America/New_York, as an ISO instant.
create function pg_temp.ny_today(p_offset interval default '0') returns text language sql as $$
  select to_char(((date_trunc('day', now() at time zone 'America/New_York') at time zone 'America/New_York') + p_offset)
    at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
$$;

-- A valid PublishDealInput for Sample Bookshop; p_overrides replaces keys.
create function pg_temp.dinput(p_overrides jsonb default '{}'::jsonb) returns jsonb language sql as $$
  select jsonb_build_object(
    'organizerId', 'b0000000-0000-4000-8000-000000000099',
    'requestKey', gen_random_uuid(),
    'title', 'Free Coffee Deal',
    'description', 'Free coffee with a student ID.',
    'listingUrl', null,
    'location', jsonb_build_object('venueId', 'c0000000-0000-4000-8000-000000000006', 'streetAddress', null),
    'categoryId', 'd0000000-0000-4000-8000-000000000005',
    'validFrom', pg_temp.iso(interval '1 day'),
    'validUntil', pg_temp.iso(interval '10 days'),
    'terms', 'Show your student ID at the counter.',
    'eligibilityNote', null
  ) || p_overrides;
$$;

-- A valid PublishEventInput for Sample Bookshop.
create function pg_temp.einput(p_overrides jsonb default '{}'::jsonb) returns jsonb language sql as $$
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

create function pg_temp.pubd(p_input jsonb) returns jsonb language sql as $$
  select public.publish_organizer_deal(p_input);
$$;
create function pg_temp.pube(p_input jsonb) returns jsonb language sql as $$
  select public.publish_organizer_event(p_input);
$$;
-- The message of one field error of a publish attempt.
create function pg_temp.derr(p_input jsonb, p_field text) returns text language sql as $$
  select public.publish_organizer_deal(p_input) -> 'fieldErrors' ->> p_field;
$$;

create function pg_temp.dupd(
  p_listing uuid, p_overrides jsonb default '{}'::jsonb, p_organizer text default 'b0000000-0000-4000-8000-000000000099'
) returns jsonb language sql as $$
  select public.update_organizer_deal(
    (pg_temp.dinput() - 'requestKey') || jsonb_build_object('listingId', p_listing, 'organizerId', p_organizer) || p_overrides);
$$;

create function pg_temp.wd(
  p_listing uuid,
  p_type text default 'deal',
  p_organizer text default 'b0000000-0000-4000-8000-000000000099'
) returns jsonb language sql as $$
  select public.withdraw_organizer_listing(jsonb_build_object(
    'organizerId', p_organizer, 'listingType', p_type, 'listingId', p_listing));
$$;

create function pg_temp.deal_of(p_key text) returns uuid language sql security definer as $$
  select deal_id from public.organizer_publications where request_key = p_key::uuid;
$$;
create function pg_temp.event_of(p_key text) returns uuid language sql security definer as $$
  select event_id from public.organizer_publications where request_key = p_key::uuid;
$$;
create function pg_temp.deal_titled(p_title text) returns uuid language sql security definer as $$
  select id from public.deals where title = p_title;
$$;
create function pg_temp.event_titled(p_title text) returns uuid language sql security definer as $$
  select id from public.events where title = p_title;
$$;

create function pg_temp.remaining(p_organizer text default 'b0000000-0000-4000-8000-000000000099') returns integer
language sql as $$
  select (public.organizer_publishing_context(p_organizer::uuid) ->> 'remainingThisWeek')::integer;
$$;

create function pg_temp.item(p_list jsonb, p_id uuid) returns jsonb language sql as $$
  select i from jsonb_array_elements(p_list) i where i ->> 'listingId' = p_id::text;
$$;

-- 'SQLSTATE|message|hint' of the error a statement raises, or 'no error'.
create function pg_temp.raised(p_sql text) returns text language plpgsql as $$
declare
  v_message text;
  v_hint text;
begin
  execute p_sql;
  return 'no error';
exception when others then
  get stacked diagnostics v_message = message_text, v_hint = pg_exception_hint;
  return sqlstate || '|' || v_message || '|' || coalesce(v_hint, '');
end;
$$;

create function pg_temp.statement_denied(p_sql text) returns boolean language plpgsql as $$
begin
  execute p_sql;
  return false;
exception when insufficient_privilege then
  return true;
end;
$$;

-- An event written straight into the tables (as the superuser) with one
-- occurrence at the Jones Library, for states the RPCs cannot reach.
create function pg_temp.fixture_event(
  p_id uuid, p_organizer uuid, p_title text, p_status text, p_source text default 'amherst_connect',
  p_starts interval default interval '2 days', p_ends interval default null
) returns void language plpgsql as $$
begin
  insert into public.events (id, organizer_id, title, description, primary_category_id, status, source_type, external_id)
  values (p_id, p_organizer, p_title, 'Fixture', 'd0000000-0000-4000-8000-000000000005', p_status, p_source,
    case when p_source = 'amherst_connect' then null else p_id::text end);
  insert into public.event_categories (event_id, category_id) values (p_id, 'd0000000-0000-4000-8000-000000000005');
  insert into public.event_occurrences (event_id, venue_id, starts_at, ends_at, source_type, external_id)
  values (p_id, 'c0000000-0000-4000-8000-000000000006', now() + p_starts,
    case when p_ends is null then null else now() + p_ends end, p_source,
    case when p_source = 'amherst_connect' then null else p_id::text end);
end;
$$;

create function pg_temp.fixture_deal(
  p_id uuid, p_organizer uuid, p_title text, p_status text, p_from interval, p_until interval
) returns void language sql as $$
  insert into public.deals (id, organizer_id, title, description, category_id, street_address, valid_from, valid_until, terms, status)
  values (p_id, p_organizer, p_title, 'Fixture', 'd0000000-0000-4000-8000-000000000005', '1 Fixture Street',
    now() + p_from, now() + p_until, 'Fixture terms', p_status);
$$;

-- ── Privileges ───────────────────────────────────────────────────────────────

select ok(
  has_function_privilege('authenticated', 'public.publish_organizer_deal(jsonb)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.update_organizer_deal(jsonb)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.deal_feed(text[], text, integer, integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.deal_details(uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.reviewer_remove_listing(text, uuid, text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.reviewer_remove_organizer_listings(uuid, text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.reviewer_list_listings(uuid, text, text, integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.reviewer_set_weekly_cap(uuid, integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.reviewer_list_app_config()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.reviewer_set_app_config(text, jsonb)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.reviewer_list_listing_activity(uuid, integer)', 'EXECUTE'),
  'authenticated can call the deal and reviewer RPCs');
select ok(
  not has_function_privilege('anon', 'public.publish_organizer_deal(jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.update_organizer_deal(jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.deal_feed(text[], text, integer, integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.deal_details(uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.reviewer_remove_listing(text, uuid, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.reviewer_remove_organizer_listings(uuid, text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.reviewer_list_listings(uuid, text, text, integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.reviewer_set_weekly_cap(uuid, integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.reviewer_list_app_config()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.reviewer_set_app_config(text, jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.reviewer_list_listing_activity(uuid, integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.remove_organizer_event(uuid)', 'EXECUTE'),
  'anon cannot call the deal and reviewer RPCs');
select ok(
  not has_function_privilege('authenticated', 'public.listing_validate_deal(jsonb, timestamptz, timestamptz)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.listing_apply_removal(text, uuid, text, boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.listing_validate_deal(jsonb, timestamptz, timestamptz)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.listing_apply_removal(text, uuid, text, boolean)', 'EXECUTE'),
  'the shared deal and removal helpers are internal');
select ok(
  not has_function_privilege('authenticated', 'public.expire_organizer_listings(timestamptz)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.expire_organizer_listings(timestamptz)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.expire_organizer_listings(timestamptz)', 'EXECUTE'),
  'only the service role can run the expiry function');
select ok(
  not has_function_privilege('authenticated', 'public.localist_sync_enabled()', 'EXECUTE')
  and has_function_privilege('service_role', 'public.localist_sync_enabled()', 'EXECUTE'),
  'only the service role can read the Localist switch');
select ok(
  not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('publish_organizer_deal', 'update_organizer_deal', 'deal_feed', 'deal_details',
        'reviewer_remove_listing', 'reviewer_remove_organizer_listings', 'reviewer_list_listings',
        'reviewer_set_weekly_cap', 'reviewer_list_app_config', 'reviewer_set_app_config',
        'reviewer_list_listing_activity', 'listing_validate_deal', 'listing_apply_removal',
        'expire_organizer_listings', 'localist_sync_enabled')
      and has_function_privilege('public', p.oid, 'EXECUTE')),
  'no new function is executable by PUBLIC');
select ok(
  not has_table_privilege('anon', 'public.deals', 'SELECT')
  and has_table_privilege('authenticated', 'public.deals', 'SELECT')
  and not has_table_privilege('authenticated', 'public.deals', 'INSERT')
  and not has_table_privilege('authenticated', 'public.deals', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.deals', 'DELETE')
  and has_table_privilege('service_role', 'public.deals', 'INSERT')
  and has_table_privilege('service_role', 'public.deals', 'UPDATE')
  and has_table_privilege('service_role', 'public.deals', 'DELETE'),
  'deals: clients can only read, the service role can write, anon has nothing');
select ok((select relrowsecurity from pg_class where oid = 'public.deals'::regclass), 'deals has row level security');
select has_column('public', 'audit_log', 'deal_id', 'audit_log has deal_id');

-- Direct client writes are denied.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select ok(pg_temp.statement_denied($$insert into public.deals (organizer_id, title, description, category_id, street_address, valid_from, valid_until, terms)
  values ('b0000000-0000-4000-8000-000000000099', 'Direct', 'Direct', 'd0000000-0000-4000-8000-000000000005', 'x', now(), now() + interval '1 day', 'x')$$),
  'an organizer cannot insert a deal directly');
select ok(pg_temp.statement_denied($$update public.deals set title = 'Hacked'$$), 'an organizer cannot update deals directly');
select ok(pg_temp.statement_denied($$delete from public.deals$$), 'an organizer cannot delete deals directly');
reset role;

-- Table constraints.
select is(pg_temp.raised($$insert into deals (organizer_id, title, description, category_id, valid_from, valid_until, terms)
  values ('b0000000-0000-4000-8000-000000000099', 'x', 'x', 'd0000000-0000-4000-8000-000000000005', now(), now() + interval '1 day', 'x')$$)
  like '23514|%', true, 'a deal needs a venue or an address');
select is(pg_temp.raised($$insert into deals (organizer_id, title, description, category_id, venue_id, street_address, valid_from, valid_until, terms)
  values ('b0000000-0000-4000-8000-000000000099', 'x', 'x', 'd0000000-0000-4000-8000-000000000005',
    'c0000000-0000-4000-8000-000000000006', 'x', now(), now() + interval '1 day', 'x')$$)
  like '23514|%', true, 'a deal cannot have both a venue and an address');
select is(pg_temp.raised($$insert into deals (organizer_id, title, description, category_id, street_address, valid_from, valid_until, terms)
  values ('b0000000-0000-4000-8000-000000000099', 'x', 'x', 'd0000000-0000-4000-8000-000000000005', 'x', now(), now(), 'x')$$)
  like '23514|%', true, 'valid_until must be after valid_from');
select is(pg_temp.raised($$insert into deals (organizer_id, title, description, category_id, street_address, valid_from, valid_until, terms, status)
  values ('b0000000-0000-4000-8000-000000000099', 'x', 'x', 'd0000000-0000-4000-8000-000000000005', 'x', now(), now() + interval '1 day', 'x', 'archived')$$)
  like '23514|%', true, 'a deal status is one of published / withdrawn / removed / expired');
select is(pg_temp.raised($$insert into deals (organizer_id, title, description, category_id, street_address, valid_from, valid_until, terms, listing_url)
  values ('b0000000-0000-4000-8000-000000000099', 'x', 'x', 'd0000000-0000-4000-8000-000000000005', 'x', now(), now() + interval '1 day', 'x', 'http://example.com')$$)
  like '23514|%', true, 'a deal link must be https');
select is(pg_temp.raised($$insert into deals (organizer_id, title, description, category_id, street_address, valid_from, valid_until, terms)
  values ('b0000000-0000-4000-8000-000000000099', '   ', 'x', 'd0000000-0000-4000-8000-000000000005', 'x', now(), now() + interval '1 day', 'x')$$)
  like '23514|%', true, 'a deal title cannot be blank');

-- ── Publish a deal: validation ───────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');

select is(pg_temp.pubd(null), jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Send the listing as a JSON object.'),
  'a non-object input is a validation error');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', 'nope'))),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'organizerId and requestKey must be UUIDs'),
  'a malformed request key is a validation error, not an exception');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 12))),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'organizerId and requestKey must be UUIDs'),
  'a non-string organizerId is a validation error');

select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('title', '   ')), 'title'), 'Add a title.', 'blank title');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('title', repeat('x', 121))), 'title'),
  'Keep the title to 120 characters or fewer.', 'title over 120 characters');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('description', null)), 'description'), 'Add a description.', 'missing description');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('description', repeat('x', 1001))), 'description'),
  'Keep the description to 1,000 characters or fewer.', 'description over 1,000 characters');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('listingUrl', 'http://example.com/deal')), 'listingUrl'),
  'Use a full link that starts with https://', 'http link');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('listingUrl', 'https://user@example.com/deal')), 'listingUrl'),
  'Use a full link that starts with https://', 'link with userinfo');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('location', jsonb_build_object('venueId', null, 'streetAddress', null))), 'location'),
  'Add a venue or address.', 'no location');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('location',
    jsonb_build_object('venueId', 'c0000000-0000-4000-8000-000000000006', 'streetAddress', '1 Main St'))), 'location'),
  'Choose a venue from the list or type an address.', 'both a venue and an address');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('location',
    jsonb_build_object('venueId', gen_random_uuid(), 'streetAddress', null))), 'location'),
  'Choose a venue from the list or type an address.', 'unknown venue');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('location',
    jsonb_build_object('venueId', null, 'streetAddress', repeat('x', 301)))), 'location'),
  'Keep the address to 300 characters or fewer.', 'address over 300 characters');

select is(pg_temp.derr(pg_temp.dinput() - 'categoryId', 'categoryId'), 'Choose a category.', 'missing category');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('categoryId', null)), 'categoryId'), 'Choose a category.', 'null category');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('categoryId', 'not-a-uuid')), 'categoryId'),
  'Choose from the listed categories.', 'malformed category id');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('categoryId', 'd0000000-0000-4000-8000-000000000001')), 'categoryId'),
  'Choose from the listed categories.', 'a category that is not listing-selectable');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('categoryId', jsonb_build_array('d0000000-0000-4000-8000-000000000005'))), 'categoryId'),
  'Choose from the listed categories.', 'an array is not a category');

select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('validFrom', null)), 'validFrom'), 'Choose a start date.', 'missing validFrom');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('validFrom', '2026-12-01')), 'validFrom'), 'Choose a start date.',
  'validFrom without a time and offset');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('validFrom', pg_temp.iso(interval '-2 days'))), 'validFrom'),
  'The deal can''t start before today.', 'a deal cannot start before today');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('validFrom', pg_temp.iso(interval '401 days'),
    'validUntil', pg_temp.iso(interval '402 days'))), 'validFrom'),
  'Choose a start within the next year.', 'a start more than 400 days away');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('validUntil', null)), 'validUntil'), 'Choose an end date.', 'missing validUntil');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('validUntil', pg_temp.iso(interval '1 day'))), 'validUntil'),
  'The end must be after the start.', 'an end equal to the start');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('validFrom', pg_temp.ny_today(),
    'validUntil', pg_temp.ny_today(interval '1 second'))), 'validUntil'),
  'That end time has passed. Choose a time in the future.', 'an end that has passed');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('validUntil', pg_temp.iso(interval '368 days'))), 'validUntil'),
  'Keep the deal to one year or less.', 'a deal longer than 366 days');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('title', 'Year Long Deal', 'validFrom', pg_temp.iso(interval '1 day'),
    'validUntil', pg_temp.iso(interval '367 days')))) ->> 'ok', 'true', 'a deal of exactly 366 days is accepted');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('terms', ' ')), 'terms'), 'Add the deal terms.', 'blank terms');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('terms', repeat('x', 1001))), 'terms'),
  'Keep the terms to 1,000 characters or fewer.', 'terms over 1,000 characters');
select is(pg_temp.derr(pg_temp.dinput(jsonb_build_object('eligibilityNote', repeat('x', 301))), 'eligibilityNote'),
  'Keep the eligibility note to 300 characters or fewer.', 'eligibility note over 300 characters');

select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('title', '', 'terms', ''))),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Some fields need changes.',
    'fieldErrors', jsonb_build_object('title', 'Add a title.', 'terms', 'Add the deal terms.')),
  'every field error is reported together');

-- A failed attempt does not use up its request key.
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000001', 'title', '')))
  ->> 'code', 'validation', 'an invalid first attempt fails');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000001')))
  ->> 'ok', 'true', 'the same key then succeeds');
reset role;
select is((select count(*) from organizer_publications where request_key = '81000000-0000-4000-8000-000000000001'), 1::bigint,
  'one ledger row for that key');

-- ── Publish a deal: success, replay, the shared cap ──────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
create temporary table before_publish as select pg_temp.remaining() as remaining;
grant select on before_publish to authenticated;

select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000002',
    'title', '  Padded Deal  ', 'listingUrl', 'https://example.com/deal', 'eligibilityNote', '   ',
    'timezone', 'Mars/Phobos', 'location', jsonb_build_object('venueId', null, 'streetAddress', ' 12 Main Street ')))),
  jsonb_build_object('ok', true, 'listingId', pg_temp.deal_of('81000000-0000-4000-8000-000000000002'),
    'remainingThisWeek', (select remaining from before_publish) - 1),
  'publishing a deal returns ok, the id and the slots left (a timezone key is ignored)');
reset role;
select results_eq(
  $$select title, description, status, category_id, listing_url, venue_id, street_address, terms, eligibility_note, timezone,
           created_by, updated_by, status_changed_at, status_reason
    from deals where id = pg_temp.deal_of('81000000-0000-4000-8000-000000000002')$$,
  $$values ('Padded Deal'::text, 'Free coffee with a student ID.'::text, 'published'::text,
           'd0000000-0000-4000-8000-000000000005'::uuid, 'https://example.com/deal'::text, null::uuid, '12 Main Street'::text,
           'Show your student ID at the counter.'::text, null::text, 'America/New_York'::text,
           'a0000000-0000-4000-8000-000000000007'::uuid, 'a0000000-0000-4000-8000-000000000007'::uuid,
           null::timestamptz, null::text)$$,
  'the deal row has the trimmed values, published status and the publisher');
select results_eq(
  $$select listing_type, event_id, deal_id, published_by, counts_toward_cap, week_start
    from organizer_publications where request_key = '81000000-0000-4000-8000-000000000002'$$,
  $$values ('deal'::text, null::uuid, pg_temp.deal_of('81000000-0000-4000-8000-000000000002'),
           'a0000000-0000-4000-8000-000000000007'::uuid, true, publication_week_start())$$,
  'the ledger row is a deal row for this week that counts toward the cap');
select results_eq(
  $$select action, actor_profile_id, organizer_id, event_id, deal_id, details
    from audit_log where deal_id = pg_temp.deal_of('81000000-0000-4000-8000-000000000002')$$,
  $$values ('listing_published'::text, 'a0000000-0000-4000-8000-000000000007'::uuid,
           'b0000000-0000-4000-8000-000000000099'::uuid, null::uuid, pg_temp.deal_of('81000000-0000-4000-8000-000000000002'),
           jsonb_build_object('listingType', 'deal', 'requestKey', '81000000-0000-4000-8000-000000000002',
             'weekStart', publication_week_start(), 'title', 'Padded Deal'))$$,
  'publishing writes exactly one listing_published audit row for the deal');

-- Replay.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000002', 'title', 'Different'))),
  jsonb_build_object('ok', true, 'listingId', pg_temp.deal_of('81000000-0000-4000-8000-000000000002'),
    'remainingThisWeek', (select remaining from before_publish) - 1),
  'replaying a key returns the original deal and does not use a second slot');
reset role;
select is((select count(*) from organizer_publications where request_key = '81000000-0000-4000-8000-000000000002'), 1::bigint,
  'replay writes no second ledger row');
select is((select count(*) from deals where title = 'Padded Deal'), 1::bigint, 'replay creates no second deal');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000002'))),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'requestKey was already used for a different listing'),
  'a deal request key cannot be replayed as an event');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000003', 'title', 'Event Key Event')))
  ->> 'ok', 'true', 'an event publishes with a fresh key');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000003'))),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'requestKey was already used for a different listing'),
  'an event request key cannot be replayed as a deal');

-- Replay after the deal is deleted: the ledger keeps the key, the deal is gone.
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000004', 'title', 'Doomed Deal')))
  ->> 'ok', 'true', 'a deal to delete publishes');
reset role;
delete from deals where title = 'Doomed Deal';
select is((select deal_id from organizer_publications where request_key = '81000000-0000-4000-8000-000000000004'), null::uuid,
  'deleting a deal clears its ledger deal_id');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '81000000-0000-4000-8000-000000000004'))),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'requestKey was already used for a listing that no longer exists'),
  'replaying a deleted deal says it no longer exists');

-- Authorization uses the shared check order.
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.pubd(pg_temp.dinput()) ->> 'code', 'not_member', 'a student who is not a member cannot publish a deal');
select pg_temp.as_user('f6000000-0000-4000-8000-000000000002');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000002'))) ->> 'code',
  'posting_revoked', 'a revoked organizer cannot publish a deal');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'b0000000-0000-4000-8000-000000000005'))) ->> 'code',
  'not_member', 'a non-member of the Localist organizer cannot publish a deal');
reset role;

-- The cap is shared between events and deals: 2 events + 1 deal fills a cap of 3.
set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000001');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000001', 'title', 'Cap Event A'))) ->> 'ok',
  'true', 'event 1 of 3');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000001', 'title', 'Cap Event B'))) ->> 'ok',
  'true', 'event 2 of 3');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000001',
    'requestKey', '81000000-0000-4000-8000-000000000005', 'title', 'Cap Deal'))) ->> 'remainingThisWeek',
  '0', 'the deal is the third and takes the last slot');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000001', 'title', 'Cap Event C'))),
  jsonb_build_object('ok', false, 'code', 'weekly_cap_reached', 'message', 'This organizer has used all its listings for this week.'),
  'a fourth event is refused');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000001', 'title', 'Cap Deal 2'))),
  jsonb_build_object('ok', false, 'code', 'weekly_cap_reached', 'message', 'This organizer has used all its listings for this week.'),
  'a fourth deal is refused');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000001',
    'requestKey', '81000000-0000-4000-8000-000000000005'))) ->> 'ok', 'true',
  'replaying the deal at the cap still works');
reset role;
select is((select count(*) from deals where title in ('Cap Deal', 'Cap Deal 2')), 1::bigint, 'the refused deal was not written');

-- Withdrawing the deal gives the slot back to either kind.
set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000001');
select is(pg_temp.wd(pg_temp.deal_of('81000000-0000-4000-8000-000000000005'), 'deal', 'f7000000-0000-4000-8000-000000000001'),
  jsonb_build_object('ok', true, 'listingId', pg_temp.deal_of('81000000-0000-4000-8000-000000000005'), 'remainingThisWeek', 1),
  'withdrawing the deal frees a slot');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000001', 'title', 'Cap Event C'))) ->> 'ok',
  'true', 'an event can use the freed slot');
reset role;

-- ── Edit a deal ──────────────────────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '82000000-0000-4000-8000-000000000001', 'title', 'Edit Me Deal')))
  ->> 'ok', 'true', 'a deal to edit');
create temporary table before_edit as select pg_temp.remaining() as remaining;
grant select on before_edit to authenticated;

select is(public.update_organizer_deal(jsonb_build_object('organizerId', 'b0000000-0000-4000-8000-000000000099',
    'listingId', pg_temp.deal_of('82000000-0000-4000-8000-000000000001'),
    'title', 'Edited Deal', 'description', 'New description.', 'listingUrl', 'https://example.com/new',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '5 New Road'),
    'categoryId', 'd0000000-0000-4000-8000-000000000002',
    'validFrom', pg_temp.iso(interval '2 days'), 'validUntil', pg_temp.iso(interval '20 days'),
    'terms', 'New terms.', 'eligibilityNote', 'Students only')),
  jsonb_build_object('ok', true, 'listingId', pg_temp.deal_of('82000000-0000-4000-8000-000000000001'),
    'remainingThisWeek', (select remaining from before_edit)),
  'editing a deal succeeds and uses no slot');
reset role;
select results_eq(
  $$select title, description, listing_url, category_id, venue_id, street_address, valid_from, valid_until, terms, eligibility_note,
           updated_by, status
    from deals where id = pg_temp.deal_of('82000000-0000-4000-8000-000000000001')$$,
  $$values ('Edited Deal'::text, 'New description.'::text, 'https://example.com/new'::text,
           'd0000000-0000-4000-8000-000000000002'::uuid, null::uuid, '5 New Road'::text,
           (now() + interval '2 days'), (now() + interval '20 days'), 'New terms.'::text, 'Students only'::text,
           'a0000000-0000-4000-8000-000000000007'::uuid, 'published'::text)$$,
  'every deal field was updated');
select results_eq(
  $$select action, actor_profile_id, details from audit_log
    where deal_id = pg_temp.deal_of('82000000-0000-4000-8000-000000000001') and action = 'listing_updated'$$,
  $$values ('listing_updated'::text, 'a0000000-0000-4000-8000-000000000007'::uuid,
           jsonb_build_object('listingType', 'deal', 'title', 'Edited Deal',
             'changedFields', jsonb_build_array('title', 'description', 'listingUrl', 'location', 'categoryId',
               'validFrom', 'validUntil', 'terms', 'eligibilityNote')))$$,
  'the edit is audited as listing_updated with every changed field');

-- No change: no audit row.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000001'), jsonb_build_object(
    'title', 'Edited Deal', 'description', 'New description.', 'listingUrl', 'https://example.com/new',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '5 New Road'),
    'categoryId', 'd0000000-0000-4000-8000-000000000002',
    'validFrom', pg_temp.iso(interval '2 days'), 'validUntil', pg_temp.iso(interval '20 days'),
    'terms', 'New terms.', 'eligibilityNote', 'Students only')) ->> 'ok', 'true', 'an edit that changes nothing succeeds');
reset role;
select is((select count(*) from audit_log where deal_id = pg_temp.deal_of('82000000-0000-4000-8000-000000000001')
    and action = 'listing_updated'), 1::bigint, 'an edit that changes nothing writes no audit row');

-- Validation matches publishing.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000001'), jsonb_build_object('title', '', 'terms', repeat('x', 1001))),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Some fields need changes.',
    'fieldErrors', jsonb_build_object('title', 'Add a title.', 'terms', 'Keep the terms to 1,000 characters or fewer.')),
  'an edit reports the same field errors as publishing');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000001'),
    jsonb_build_object('validFrom', pg_temp.ny_today(), 'validUntil', pg_temp.ny_today(interval '1 second'))) -> 'fieldErrors' ->> 'validUntil',
  'That end time has passed. Choose a time in the future.', 'an edit cannot end in the past');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000001'), jsonb_build_object('timezone', 'Mars/Phobos')) ->> 'ok',
  'true', 'a timezone key is ignored on edit too');
select is(public.update_organizer_deal(jsonb_build_object('organizerId', 'nope', 'listingId', gen_random_uuid())),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'organizerId and listingId must be UUIDs'),
  'bad ids are a validation error');

-- A deal that has started: the start is fixed, the end must stay ahead.
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '82000000-0000-4000-8000-000000000002', 'title', 'Started Deal',
    'validFrom', pg_temp.ny_today(), 'validUntil', pg_temp.iso(interval '5 days')))) ->> 'ok', 'true',
  'a deal can start at the beginning of today');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000002'), jsonb_build_object(
    'validFrom', pg_temp.iso(interval '1 day'), 'validUntil', pg_temp.iso(interval '5 days'))) -> 'fieldErrors' ->> 'validFrom',
  'This deal has started, so its start date can''t change.', 'a started deal''s start cannot change');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000002'), jsonb_build_object(
    'title', 'Started Deal, renamed', 'validFrom', pg_temp.ny_today(), 'validUntil', pg_temp.iso(interval '5 days'))) ->> 'ok', 'true',
  'an unchanged start plus a new title is accepted');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000002'), jsonb_build_object(
    'validFrom', pg_temp.ny_today(), 'validUntil', pg_temp.ny_today(interval '1 second'))) -> 'fieldErrors' ->> 'validUntil',
  'That end time has passed. Choose a time in the future.', 'a started deal cannot end in the past');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000002'), jsonb_build_object(
    'validFrom', pg_temp.ny_today(), 'validUntil', pg_temp.iso(interval '30 days'))) ->> 'ok', 'true',
  'a started deal can be extended');

-- Who can edit what.
select is(pg_temp.dupd(pg_temp.deal_of('81000000-0000-4000-8000-000000000005')) ->> 'code', 'not_found',
  'another organizer''s deal is not found');
select is(pg_temp.dupd(gen_random_uuid()) ->> 'code', 'not_found', 'a missing deal is not found');
select is(pg_temp.dupd(pg_temp.event_titled('Event Key Event')) ->> 'code', 'not_found', 'an event id is not a deal');
select is(pg_temp.wd(pg_temp.deal_of('82000000-0000-4000-8000-000000000001'), 'deal') ->> 'ok', 'true', 'the edit-me deal is withdrawn');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000001')),
  jsonb_build_object('ok', false, 'code', 'not_editable', 'message', 'This listing can''t be edited because it is withdrawn.'),
  'a withdrawn deal cannot be edited');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000002')) ->> 'code', 'not_member',
  'a student cannot edit a deal');
select pg_temp.as_user('f6000000-0000-4000-8000-000000000002');
reset role;
select pg_temp.fixture_deal('83000000-0000-4000-8000-000000000001', 'f7000000-0000-4000-8000-000000000002', 'Revoked org deal', 'published',
  interval '-1 day', interval '5 days');
set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000002');
select is(pg_temp.dupd('83000000-0000-4000-8000-000000000001', '{}', 'f7000000-0000-4000-8000-000000000002') ->> 'code',
  'posting_revoked', 'a revoked organizer cannot edit a deal');
select is(pg_temp.wd('83000000-0000-4000-8000-000000000001', 'deal', 'f7000000-0000-4000-8000-000000000002') ->> 'code',
  'posting_revoked', 'a revoked organizer cannot withdraw a deal');
reset role;
update app_config set value = 'false'::jsonb where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.dupd(pg_temp.deal_of('82000000-0000-4000-8000-000000000002')) ->> 'code', 'organizer_content_disabled',
  'the kill switch blocks editing a deal');
select is(pg_temp.pubd(pg_temp.dinput()) ->> 'code', 'organizer_content_disabled', 'the kill switch blocks publishing a deal');
select is(pg_temp.wd(pg_temp.deal_of('82000000-0000-4000-8000-000000000002')) ->> 'ok', 'true',
  'withdrawing a deal is still allowed with the kill switch off');
reset role;
update app_config set value = 'true'::jsonb where key = 'organizer_content_enabled';

-- ── Withdraw a deal ──────────────────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '84000000-0000-4000-8000-000000000001', 'title', 'Withdraw Me')))
  ->> 'ok', 'true', 'a deal to withdraw');
create temporary table before_withdraw as select pg_temp.remaining() as remaining;
grant select on before_withdraw to authenticated;
select is(pg_temp.wd(pg_temp.deal_of('84000000-0000-4000-8000-000000000001')),
  jsonb_build_object('ok', true, 'listingId', pg_temp.deal_of('84000000-0000-4000-8000-000000000001'),
    'remainingThisWeek', (select remaining from before_withdraw) + 1),
  'withdrawing a deal published this week that has not started returns its slot');
reset role;
select results_eq(
  $$select counts_toward_cap, released_at is not null from organizer_publications
    where deal_id = pg_temp.deal_of('84000000-0000-4000-8000-000000000001')$$,
  $$values (false, true)$$, 'the ledger row is released');
select results_eq(
  $$select status, status_changed_by, status_reason, status_changed_at is not null from deals
    where id = pg_temp.deal_of('84000000-0000-4000-8000-000000000001')$$,
  $$values ('withdrawn'::text, 'a0000000-0000-4000-8000-000000000007'::uuid, null::text, true)$$,
  'the deal is withdrawn by the organizer');
select results_eq(
  $$select event_id, details from audit_log
    where deal_id = pg_temp.deal_of('84000000-0000-4000-8000-000000000001') and action = 'listing_withdrawn'$$,
  $$values (null::uuid, jsonb_build_object('listingType', 'deal', 'title', 'Withdraw Me', 'slotRestored', true))$$,
  'the withdrawal is audited with the deal id and slotRestored');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.wd(pg_temp.deal_of('84000000-0000-4000-8000-000000000001')) ->> 'ok', 'true', 'withdrawing again is ok');
reset role;
select is((select count(*) from audit_log where deal_id = pg_temp.deal_of('84000000-0000-4000-8000-000000000001')
    and action = 'listing_withdrawn'), 1::bigint, 'the second withdrawal writes no audit row');

-- A deal published this week whose valid_from has passed gives no slot back;
-- the withdrawal itself succeeds.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('requestKey', '84000000-0000-4000-8000-0000000000b1',
    'title', 'Already Started Deal', 'validFrom', pg_temp.ny_today()))) ->> 'ok', 'true',
  'a deal that is already valid is published');
create temporary table before_started as select pg_temp.remaining() as remaining;
grant select on before_started to authenticated;
select is(pg_temp.wd(pg_temp.deal_of('84000000-0000-4000-8000-0000000000b1')),
  jsonb_build_object('ok', true, 'listingId', pg_temp.deal_of('84000000-0000-4000-8000-0000000000b1'),
    'remainingThisWeek', (select remaining from before_started)),
  'withdrawing a same-week deal whose valid_from has passed succeeds without returning a slot');
reset role;
select results_eq(
  $$select counts_toward_cap, released_at is null from organizer_publications
    where deal_id = pg_temp.deal_of('84000000-0000-4000-8000-0000000000b1')$$,
  $$values (true, true)$$, 'the ledger row of a started deal still counts');
select is((select details ->> 'slotRestored' from audit_log where deal_id = pg_temp.deal_of('84000000-0000-4000-8000-0000000000b1')
    and action = 'listing_withdrawn'), 'false', 'the audit row records no slot restored for a started deal');
select is((select status from deals where id = pg_temp.deal_of('84000000-0000-4000-8000-0000000000b1')), 'withdrawn',
  'the started deal is withdrawn');

-- A deal published in an earlier week does not give a slot back.
select pg_temp.fixture_deal('84000000-0000-4000-8000-0000000000a1', 'b0000000-0000-4000-8000-000000000099', 'Old Week Deal',
  'published', interval '-10 days', interval '10 days');
insert into organizer_publications (organizer_id, request_key, listing_type, deal_id, week_start)
values ('b0000000-0000-4000-8000-000000000099', '84000000-0000-4000-8000-0000000000a2', 'deal',
  '84000000-0000-4000-8000-0000000000a1', publication_week_start(now() - interval '14 days'));
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
create temporary table before_old as select pg_temp.remaining() as remaining;
grant select on before_old to authenticated;
select is(pg_temp.wd('84000000-0000-4000-8000-0000000000a1'),
  jsonb_build_object('ok', true, 'listingId', '84000000-0000-4000-8000-0000000000a1'::uuid,
    'remainingThisWeek', (select remaining from before_old)),
  'withdrawing an earlier-week deal does not change this week''s slots');
reset role;
select results_eq(
  $$select counts_toward_cap, released_at from organizer_publications where deal_id = '84000000-0000-4000-8000-0000000000a1'$$,
  $$values (true, null::timestamptz)$$, 'its ledger row is untouched');
select is((select details ->> 'slotRestored' from audit_log where deal_id = '84000000-0000-4000-8000-0000000000a1'
    and action = 'listing_withdrawn'), 'false', 'the audit row says no slot was restored');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.wd(gen_random_uuid()) ->> 'code', 'not_found', 'withdrawing a missing deal is not found');
select is(pg_temp.wd(pg_temp.event_titled('Event Key Event'), 'deal') ->> 'code', 'not_found', 'an event id is not a deal');
select is(pg_temp.wd(pg_temp.deal_of('84000000-0000-4000-8000-000000000001'), 'event') ->> 'code', 'not_found', 'a deal id is not an event');
select is(pg_temp.wd(pg_temp.deal_of('84000000-0000-4000-8000-000000000001'), 'coupon') ->> 'message', 'listingType must be event or deal',
  'a bad listingType is a validation error');
select is(pg_temp.wd(pg_temp.event_titled('Event Key Event'), 'event') ->> 'ok', 'true', 'events still withdraw');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.wd(pg_temp.deal_of('82000000-0000-4000-8000-000000000002')) ->> 'code', 'not_member', 'a student cannot withdraw a deal');
reset role;

-- ── The manage list includes deals ───────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
create temporary table my_list as
  select public.list_my_organizer_listings('b0000000-0000-4000-8000-000000000099') as list;
grant select on my_list to authenticated;
select is((select array_agg(k order by k) from jsonb_object_keys(
    pg_temp.item((select list from my_list), pg_temp.deal_of('81000000-0000-4000-8000-000000000002'))) k),
  array['canEdit', 'canWithdraw', 'categoryId', 'categoryIds', 'description', 'eligibilityNote', 'endsAt', 'listingId',
    'listingType', 'listingUrl', 'location', 'publishedAt', 'removalReason', 'saveCount', 'startsAt', 'status',
    'statusChangedAt', 'terms', 'title', 'updatedAt', 'validFrom', 'validUntil'],
  'a deal item has the documented keys');
select is(pg_temp.item((select list from my_list), pg_temp.deal_of('81000000-0000-4000-8000-000000000002')),
  jsonb_build_object(
    'listingType', 'deal', 'listingId', pg_temp.deal_of('81000000-0000-4000-8000-000000000002'), 'status', 'live',
    'title', 'Padded Deal', 'description', 'Free coffee with a student ID.', 'listingUrl', 'https://example.com/deal',
    'categoryId', 'd0000000-0000-4000-8000-000000000005',
    'categoryIds', jsonb_build_array('d0000000-0000-4000-8000-000000000005'),
    'startsAt', (select valid_from from deals where title = 'Padded Deal'),
    'endsAt', (select valid_until from deals where title = 'Padded Deal'),
    'validFrom', (select valid_from from deals where title = 'Padded Deal'),
    'validUntil', (select valid_until from deals where title = 'Padded Deal'),
    'terms', 'Show your student ID at the counter.', 'eligibilityNote', null,
    'location', jsonb_build_object('venueId', null, 'venueName', null, 'streetAddress', '12 Main Street'),
    'publishedAt', (select published_at from organizer_publications where request_key = '81000000-0000-4000-8000-000000000002'),
    'updatedAt', (select updated_at from deals where title = 'Padded Deal'),
    'statusChangedAt', null, 'removalReason', null,
    'canEdit', true, 'canWithdraw', true, 'saveCount', 0),
  'a deal item mirrors an event item with startsAt = validFrom and endsAt = validUntil');
select is(pg_temp.item((select list from my_list), pg_temp.deal_of('84000000-0000-4000-8000-000000000001')) ->> 'status', 'withdrawn',
  'a withdrawn deal is listed as withdrawn');
select is((pg_temp.item((select list from my_list), pg_temp.deal_of('84000000-0000-4000-8000-000000000001')) ->> 'canEdit')::boolean, false,
  'a withdrawn deal cannot be edited');
select is(pg_temp.item((select list from my_list), pg_temp.event_titled('Event Key Event')) ? 'validFrom', false,
  'an event item has no deal keys');
select is((select count(*) from (
    select i ->> 'status' as status, lag(i ->> 'status') over (order by ord) as previous
    from jsonb_array_elements((select list from my_list)) with ordinality as t(i, ord)) x
  where status = 'live' and previous <> 'live'), 0::bigint, 'live listings come before the others');
-- Only deals written by this file (now() is the transaction start), so deals
-- left behind by earlier local runs do not count.
select is((select count(*) from jsonb_array_elements((select list from my_list)) i
    where i ->> 'listingType' = 'deal' and (i ->> 'publishedAt')::timestamptz >= now()), 8::bigint,
  'the list holds the deals this test created for this organizer');
reset role;

-- ── Ended listings cannot be edited ──────────────────────────────────────────

-- Written as the superuser and removed again below, so the expiry and
-- visibility tests that follow never see them.
reset role;
create function pg_temp.deal_name(p_id uuid) returns text language sql security definer as $$
  select title from public.deals where id = p_id;
$$;
select pg_temp.fixture_deal('87000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000099', 'Z ended deal', 'published',
  interval '-3 days', interval '-1 hour');
select pg_temp.fixture_deal('87000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000099', 'Z running deal', 'published',
  interval '-3 days', interval '1 hour');
select pg_temp.fixture_event('87000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-000000000099', 'Z ended event', 'published',
  'amherst_connect', interval '-3 hours', interval '-1 hour');
select pg_temp.fixture_event('87000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000099', 'Z running event', 'published',
  'amherst_connect', interval '-3 hours', interval '1 hour');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.dupd('87000000-0000-4000-8000-000000000001', jsonb_build_object('title', 'Too late')),
  jsonb_build_object('ok', false, 'code', 'not_editable', 'message', 'This listing has ended, so it can''t be edited.'),
  'a deal whose end has passed is not editable, even before the expiry job runs');
select is(pg_temp.deal_name('87000000-0000-4000-8000-000000000001'), 'Z ended deal', 'the ended deal was left alone');
select is(pg_temp.dupd('87000000-0000-4000-8000-000000000002', jsonb_build_object('title', 'Z running deal',
    'validFrom', (select to_char(valid_from at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') from deals where id = '87000000-0000-4000-8000-000000000002'),
    'validUntil', pg_temp.iso(interval '2 days'))) ->> 'ok',
  'true', 'a running deal can still be edited');
create temporary table ended_list as
  select public.list_my_organizer_listings('b0000000-0000-4000-8000-000000000099') as list;
grant select on ended_list to authenticated;
select is(pg_temp.item((select list from ended_list), '87000000-0000-4000-8000-000000000001') ->> 'canEdit', 'false',
  'the list says an ended deal cannot be edited');
select is(pg_temp.item((select list from ended_list), '87000000-0000-4000-8000-000000000001') ->> 'canWithdraw', 'true',
  'an ended deal can still be withdrawn until the job expires it');
select is(pg_temp.item((select list from ended_list), '87000000-0000-4000-8000-000000000002') ->> 'canEdit', 'true',
  'the list says a running deal can be edited');
select is(pg_temp.item((select list from ended_list), '87000000-0000-4000-8000-000000000003') ->> 'canEdit', 'false',
  'the list says an ended event cannot be edited');
select is(pg_temp.item((select list from ended_list), '87000000-0000-4000-8000-000000000004') ->> 'canEdit', 'true',
  'the list says a running event can be edited');
select is(public.update_organizer_event((pg_temp.einput() - 'requestKey') || jsonb_build_object('listingId', '87000000-0000-4000-8000-000000000003')) ->> 'code',
  'not_editable', 'an ended event is not editable');
reset role;
delete from deals where id in ('87000000-0000-4000-8000-000000000001', '87000000-0000-4000-8000-000000000002');
delete from events where id in ('87000000-0000-4000-8000-000000000003', '87000000-0000-4000-8000-000000000004');

-- ── Student visibility ───────────────────────────────────────────────────────

-- Live deals: Zebra Deal (active, venue), Zebra Soon (active, address, sooner end),
-- Zebra Future (not started). Hidden ones are written as the superuser.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('title', 'Zebra Deal', 'eligibilityNote', 'UMass students',
    'validFrom', pg_temp.ny_today(), 'validUntil', pg_temp.iso(interval '10 days')))) ->> 'ok', 'true', 'Zebra Deal');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('title', 'Zebra Soon', 'categoryId', 'd0000000-0000-4000-8000-000000000002',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '9 Zebra Lane'),
    'validFrom', pg_temp.ny_today(), 'validUntil', pg_temp.iso(interval '2 days')))) ->> 'ok', 'true', 'Zebra Soon');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('title', 'Zebra Future',
    'validFrom', pg_temp.iso(interval '3 days'), 'validUntil', pg_temp.iso(interval '5 days')))) ->> 'ok', 'true', 'Zebra Future');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('title', 'Esc 100% a_c'))) ->> 'ok', 'true', 'Esc 100% a_c');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('title', 'Esc 1000 abc'))) ->> 'ok', 'true', 'Esc 1000 abc');
reset role;
select pg_temp.fixture_deal('85000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000099', 'Ghost Withdrawn', 'withdrawn',
  interval '-1 day', interval '5 days');
select pg_temp.fixture_deal('85000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000099', 'Ghost Removed', 'removed',
  interval '-1 day', interval '5 days');
select pg_temp.fixture_deal('85000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-000000000099', 'Ghost Expired', 'expired',
  interval '-5 days', interval '-1 day');
select pg_temp.fixture_deal('85000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000099', 'Ghost Ended', 'published',
  interval '-5 days', interval '-1 hour');
select pg_temp.fixture_deal('85000000-0000-4000-8000-000000000005', 'f7000000-0000-4000-8000-000000000002', 'Ghost Revoked Organizer', 'published',
  interval '-1 day', interval '5 days');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select results_eq($$select title from deal_feed(p_search => 'Zebra')$$,
  $$values ('Zebra Soon'::text), ('Zebra Deal'::text), ('Zebra Future'::text)$$,
  'a student sees live deals, active first then by end date');
select is((select count(*) from deal_feed(p_search => 'Ghost')), 0::bigint,
  'withdrawn, removed, expired, ended and revoked-organizer deals are hidden from the feed');
select is((select count(*) from deals where title like 'Ghost%'), 0::bigint, 'and from the table');
select is((select count(*) from deal_details('85000000-0000-4000-8000-000000000001'))
    + (select count(*) from deal_details('85000000-0000-4000-8000-000000000005')), 0::bigint,
  'and deal_details finds none of them');
select is((select array_agg(a order by n) from (
    select unnest(proargnames) a, generate_series(1, array_length(proargnames, 1)) n
    from pg_proc where oid = 'public.deal_feed(text[], text, integer, integer)'::regprocedure) x where n > 4),
  array['deal_id', 'title', 'description', 'terms', 'eligibility_note', 'listing_url', 'valid_from', 'valid_until', 'is_active',
    'category_id', 'category_name', 'category_slug', 'organizer_id', 'organizer_name', 'venue_id', 'venue_name',
    'address_line_1', 'street_address', 'latitude', 'longitude'],
  'deal_feed returns the documented columns');
select is((select array_agg(a order by n) from (
    select unnest(proargnames) a, generate_series(1, array_length(proargnames, 1)) n
    from pg_proc where oid = 'public.deal_details(uuid)'::regprocedure) x where n > 1),
  (select array_agg(a order by n) from (
    select unnest(proargnames) a, generate_series(1, array_length(proargnames, 1)) n
    from pg_proc where oid = 'public.deal_feed(text[], text, integer, integer)'::regprocedure) x where n > 4),
  'deal_details returns the same columns');

select results_eq(
  $$select deal_id, title, description, terms, eligibility_note, listing_url, is_active, category_id, category_name, category_slug,
           organizer_id, organizer_name, venue_id, street_address,
           latitude is not null and latitude between 42 and 43, longitude is not null and longitude between -73 and -72
    from deal_feed(p_search => 'Zebra Deal')$$,
  $$values (pg_temp.deal_titled('Zebra Deal'), 'Zebra Deal'::text, 'Free coffee with a student ID.'::text,
           'Show your student ID at the counter.'::text, 'UMass students'::text, null::text, true,
           'd0000000-0000-4000-8000-000000000005'::uuid, 'Food & Drink'::text, 'food-drink'::text,
           'b0000000-0000-4000-8000-000000000099'::uuid, 'Sample Bookshop'::text,
           'c0000000-0000-4000-8000-000000000006'::uuid, null::text, true, true)$$,
  'a venue deal carries its category, organizer, venue and the venue''s coordinates');
select results_eq(
  $$select venue_id, venue_name, address_line_1, street_address, latitude, longitude, is_active, category_slug
    from deal_feed(p_search => 'Zebra Soon')$$,
  $$values (null::uuid, null::text, null::text, '9 Zebra Lane'::text, null::double precision, null::double precision, true,
           'arts-culture'::text)$$,
  'an address deal has the address and no venue or coordinates');
select is((select is_active from deal_feed(p_search => 'Zebra Future')), false, 'a deal that has not started is not active');
select is((select title from deal_details(pg_temp.deal_titled('Zebra Future'))), 'Zebra Future', 'deal_details returns one deal');
select is((select venue_name from deal_details(pg_temp.deal_titled('Zebra Deal'))),
  (select name from venues where id = 'c0000000-0000-4000-8000-000000000006'), 'deal_details joins the venue');
select is((select count(*) from deal_details(gen_random_uuid())), 0::bigint, 'deal_details of an unknown id has no rows');

select is((select count(*) from deal_feed(p_category_slugs => array['arts-culture'], p_search => 'Zebra')), 1::bigint,
  'the category filter narrows the feed');
select is((select count(*) from deal_feed(p_category_slugs => array['', ' '], p_search => 'Zebra')), 3::bigint,
  'blank category slugs mean all categories');
select is((select count(*) from deal_feed(p_category_slugs => array['talks-lectures'], p_search => 'Zebra')), 0::bigint,
  'a category with no deals is empty');
select is((select count(*) from deal_feed(p_search => 'zebra deal')), 1::bigint, 'search ignores case');
select is((select count(*) from deal_feed(p_search => 'Sample Book')) >= 3, true, 'search matches the organizer name');
select is((select count(*) from deal_feed(p_search => 'student ID')) >= 3, true, 'search matches the description');
select is((select count(*) from deal_feed(p_search => 'Food & Drink') where title = 'Zebra Deal'), 1::bigint,
  'search matches the category name');
select is((select title from deal_feed(p_search => '100%')), 'Esc 100% a_c', 'a percent sign in a search is literal');
select is((select title from deal_feed(p_search => 'a_c')), 'Esc 100% a_c', 'an underscore in a search is literal');
select is((select count(*) from deal_feed(p_search => 'Esc')), 2::bigint, 'both Esc deals match the plain word');
select is((select count(*) from deal_feed(p_search => 'Zebra', p_limit => 2)), 2::bigint, 'limit');
select is((select title from deal_feed(p_search => 'Zebra', p_limit => 2, p_offset => 2)), 'Zebra Future', 'offset');
select is((select count(*) from deal_feed(p_search => 'Zebra', p_limit => 0)), 1::bigint, 'a limit below 1 is clamped to 1');
select is((select count(*) from deal_feed(p_search => 'Zebra', p_limit => 100000)), 3::bigint, 'a huge limit is clamped, not an error');
select is((select count(*) from deal_feed(p_search => 'Zebra', p_offset => -5)), 3::bigint, 'a negative offset is treated as 0');
select ok((select count(*) from deal_feed(p_limit => 100000)) <= 100, 'the limit never exceeds 100');
reset role;

-- More than one page of matching deals verifies server filters are applied
-- before limit/offset pagination.
select pg_temp.fixture_deal(
  ('86000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
  'b0000000-0000-4000-8000-000000000099',
  'PageBeyond ' || lpad(n::text, 3, '0'),
  'published', interval '-1 day', interval '5 days'
)
from generate_series(1, 105) as n;
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from deal_feed(p_category_slugs => array['food-drink'], p_search => 'PageBeyond', p_limit => 100)),
  100::bigint, 'the first filtered page contains 100 deals');
select is((select count(*) from deal_feed(p_category_slugs => array['food-drink'], p_search => 'PageBeyond', p_limit => 100, p_offset => 100)),
  5::bigint, 'the second filtered page contains the remaining 5 deals');
select is((select count(distinct deal_id) from (
    select deal_id from deal_feed(p_category_slugs => array['food-drink'], p_search => 'PageBeyond', p_limit => 100)
    union all
    select deal_id from deal_feed(p_category_slugs => array['food-drink'], p_search => 'PageBeyond', p_limit => 100, p_offset => 100)
  ) pages), 105::bigint, 'filtered pages contain all 105 deals without duplicates');
reset role;

-- Anonymous users get nothing.
set local role anon;
select ok(pg_temp.statement_denied($$select * from public.deal_feed()$$), 'anon cannot read deal_feed');
reset role;

-- The kill switch hides organizer events and deals; Localist stays visible.
select pg_temp.fixture_event('85000000-0000-4000-8000-0000000000e1', 'b0000000-0000-4000-8000-000000000005', 'Switch Localist Event',
  'published', 'localist');
select pg_temp.fixture_event('85000000-0000-4000-8000-0000000000e2', null, 'Switch Admin Event', 'published');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('requestKey', '85000000-0000-4000-8000-0000000000e3', 'title', 'Switch Organizer Event')))
  ->> 'ok', 'true', 'an organizer event for the kill switch checks');
reset role;
create temporary table switch_ids as
  select pg_temp.event_of('85000000-0000-4000-8000-0000000000e3') as organizer_event;
grant select on switch_ids to authenticated;
-- The Localist events a student can read now (archived ones from earlier runs
-- are not readable and not counted).
create temporary table localist_before (id uuid);
grant select, insert on localist_before to authenticated;

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
insert into localist_before select id from events where source_type = 'localist';
select is((select count(*) from event_feed_filtered(now(), p_search => 'Switch Organizer')), 1::bigint, 'on: the organizer event is in the feed');
select is((select count(*) from event_feed(now(), p_search => 'Switch Organizer')), 1::bigint, 'on: and in the plain feed');
select is((select count(*) from event_details((select organizer_event from switch_ids), now())), 1::bigint, 'on: Event Details finds it');
select is((select count(*) from map_occurrences_in_bounds(42.37, -72.55, 42.40, -72.50, now(), now() + interval '10 days')
    where event_id = (select organizer_event from switch_ids)), 1::bigint, 'on: it is on the Map');
select is((select count(*) from event_feed_organizations(now()) where name = 'Sample Bookshop'), 1::bigint, 'on: its organizer is in the filter list');
select is((select count(*) from deal_feed(p_search => 'Zebra')), 3::bigint, 'on: the deals are in the feed');
reset role;
update app_config set value = 'false'::jsonb where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Switch Organizer')), 0::bigint, 'off: the organizer event leaves the feed');
select is((select count(*) from event_feed(now(), p_search => 'Switch Organizer')), 0::bigint, 'off: and the plain feed');
select is((select count(*) from event_details((select organizer_event from switch_ids), now())), 0::bigint, 'off: Event Details finds nothing');
select is((select count(*) from map_occurrences_in_bounds(42.37, -72.55, 42.40, -72.50, now(), now() + interval '10 days')
    where event_id = (select organizer_event from switch_ids)), 0::bigint, 'off: it leaves the Map');
select is((select count(*) from event_feed_organizations(now()) where name = 'Sample Bookshop'), 0::bigint,
  'off: the organizer leaves the filter list');
select is(event_detail_occurrence((select organizer_event from switch_ids),
    (select id from event_occurrences where event_id = (select organizer_event from switch_ids))) is null, true,
  'off: the occurrence lookup finds nothing');
select is((select count(*) from events where source_type = 'amherst_connect' and organizer_id is not null), 0::bigint,
  'off: no organizer event is readable');
select is((select count(*) from event_occurrences o join events e on e.id = o.event_id
    where e.source_type = 'amherst_connect' and e.organizer_id is not null), 0::bigint, 'off: nor its occurrences');
select is((select count(*) from deal_feed(p_search => 'Zebra')), 0::bigint, 'off: the deals leave the feed');
select is((select count(*) from deal_details(pg_temp.deal_titled('Zebra Deal'))), 0::bigint, 'off: deal_details finds nothing');
select is((select count(*) from deals), 0::bigint, 'off: no deal is readable');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Switch Localist')), 1::bigint, 'off: Localist events stay in the feed');
select is((select count(*) from event_details('85000000-0000-4000-8000-0000000000e1', now())), 1::bigint, 'off: and in Event Details');
select is((select count(*) from event_feed_organizations(now()) where name = 'Campus Arts Series'), 1::bigint,
  'off: and their organizer in the filter list');
select is((select count(*) from events where source_type = 'localist' and id in (select id from localist_before)),
  (select count(*) from localist_before), 'off: every Localist event is still readable');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Switch Admin')), 1::bigint,
  'off: an event with no organizer is not an organizer event and stays');
-- The switch hides listings from students, not from reviewers.
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is((select count(*) from events where id = (select organizer_event from switch_ids)), 1::bigint,
  'off: a reviewer can still read the organizer event');
select is((select count(*) from event_occurrences where event_id = (select organizer_event from switch_ids)), 1::bigint,
  'off: and its occurrence');
select is((select count(*) from deals where id = pg_temp.deal_titled('Zebra Deal')), 1::bigint,
  'off: a reviewer can still read an organizer deal');
select is((select count(*) from deal_feed(p_search => 'Zebra')), 3::bigint, 'off: and the deal feed shows the deals to a reviewer');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from events where id = (select organizer_event from switch_ids)), 0::bigint,
  'off: a student still cannot read the organizer event');
select is((select count(*) from deals where id = pg_temp.deal_titled('Zebra Deal')), 0::bigint,
  'off: a student still cannot read an organizer deal');
reset role;
update app_config set value = 'true'::jsonb where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Switch Organizer')), 1::bigint, 'back on: the organizer event returns');
select is((select count(*) from deal_feed(p_search => 'Zebra')), 3::bigint, 'back on: the deals return');
reset role;

-- A revoked organizer's events are hidden too (existing policy), and its deals (new).
update organizers set posting_revoked_at = now(), posting_revoked_by = 'a0000000-0000-4000-8000-000000000008',
  posting_revocation_reason = 'test' where id = 'f7000000-0000-4000-8000-000000000003';
select pg_temp.fixture_deal('85000000-0000-4000-8000-000000000006', 'f7000000-0000-4000-8000-000000000003', 'Ghost Bare', 'published',
  interval '-1 day', interval '5 days');
update organizers set posting_revoked_at = null, posting_revoked_by = null, posting_revocation_reason = null
  where id = 'f7000000-0000-4000-8000-000000000003';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from deal_feed(p_search => 'Ghost Bare')), 1::bigint, 'an organizer in good standing shows its deal');
reset role;
update organizers set posting_revoked_at = now(), posting_revoked_by = 'a0000000-0000-4000-8000-000000000008',
  posting_revocation_reason = 'test' where id = 'f7000000-0000-4000-8000-000000000003';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from deal_feed(p_search => 'Ghost Bare')), 0::bigint, 'revoking the organizer hides its deal');
reset role;
update organizers set posting_revoked_at = null, posting_revoked_by = null, posting_revocation_reason = null
  where id = 'f7000000-0000-4000-8000-000000000003';

-- ── Expiry ───────────────────────────────────────────────────────────────────

-- Sweep anything already due (seed data) so the counts below are exact.
select expire_organizer_listings();

set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000004');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000004',
    'requestKey', '86000000-0000-4000-8000-000000000001', 'title', 'Expiring Event', 'endsAt', pg_temp.iso(interval '3 days 2 hours')))) ->> 'ok',
  'true', 'an event that will end');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000004',
    'requestKey', '86000000-0000-4000-8000-000000000002', 'title', 'Expiring Deal'))) ->> 'ok', 'true', 'a deal that will end');
create temporary table before_expiry as
  select pg_temp.remaining('f7000000-0000-4000-8000-000000000004') as remaining;
grant select on before_expiry to authenticated;
reset role;

-- Time passes.
update event_occurrences set starts_at = now() - interval '3 days', ends_at = now() - interval '2 days'
where event_id = pg_temp.event_of('86000000-0000-4000-8000-000000000001');
update deals set valid_from = now() - interval '3 days', valid_until = now() - interval '1 hour'
where id = pg_temp.deal_of('86000000-0000-4000-8000-000000000002');

select pg_temp.fixture_event('86000000-0000-4000-8000-0000000000a1', 'f7000000-0000-4000-8000-000000000004', 'X ended', 'published',
  'amherst_connect', interval '-3 days', interval '-1 hour');
select pg_temp.fixture_event('86000000-0000-4000-8000-0000000000a2', 'f7000000-0000-4000-8000-000000000004', 'X no end time', 'published',
  'amherst_connect', interval '-2 hours');
select pg_temp.fixture_event('86000000-0000-4000-8000-0000000000a3', 'f7000000-0000-4000-8000-000000000004', 'X ongoing', 'published',
  'amherst_connect', interval '-2 hours', interval '2 hours');
select pg_temp.fixture_event('86000000-0000-4000-8000-0000000000a4', 'f7000000-0000-4000-8000-000000000004', 'X upcoming', 'published');
select pg_temp.fixture_event('86000000-0000-4000-8000-0000000000a5', 'f7000000-0000-4000-8000-000000000004', 'X ended withdrawn', 'withdrawn',
  'amherst_connect', interval '-3 days', interval '-1 hour');
select pg_temp.fixture_event('86000000-0000-4000-8000-0000000000a6', null, 'X localist ended', 'published',
  'localist', interval '-3 days', interval '-1 hour');
select pg_temp.fixture_event('86000000-0000-4000-8000-0000000000a7', null, 'X admin ended', 'published',
  'amherst_connect', interval '-3 days', interval '-1 hour');
select pg_temp.fixture_event('86000000-0000-4000-8000-0000000000a8', 'f7000000-0000-4000-8000-000000000004', 'X ended draft', 'draft',
  'amherst_connect', interval '-3 days', interval '-1 hour');
select pg_temp.fixture_deal('86000000-0000-4000-8000-0000000000b1', 'f7000000-0000-4000-8000-000000000004', 'Y ended', 'published',
  interval '-5 days', interval '-1 minute');
select pg_temp.fixture_deal('86000000-0000-4000-8000-0000000000b2', 'f7000000-0000-4000-8000-000000000004', 'Y active', 'published',
  interval '-5 days', interval '1 hour');
select pg_temp.fixture_deal('86000000-0000-4000-8000-0000000000b3', 'f7000000-0000-4000-8000-000000000004', 'Y ended withdrawn', 'withdrawn',
  interval '-5 days', interval '-1 minute');

-- Before the job has run, the moderation list already shows ended listings as expired.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq(
  $$select title, status from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000004')
    where title like 'X %' or title like 'Y %' or title like 'Expiring %' order by title$$,
  $$values ('Expiring Deal'::text, 'expired'::text), ('Expiring Event', 'expired'), ('X ended', 'expired'),
           ('X ended withdrawn', 'withdrawn'), ('X no end time', 'expired'), ('X ongoing', 'live'), ('X upcoming', 'live'),
           ('Y active', 'live'), ('Y ended', 'expired'), ('Y ended withdrawn', 'withdrawn')$$,
  'a published listing whose end has passed is listed as expired before the expiry job runs');
select is((select count(*) from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000004', p_status => 'live')),
  3::bigint, 'and is not counted as live');
reset role;
update organizers set posting_revoked_at = now(), posting_revoked_by = 'a0000000-0000-4000-8000-000000000008',
  posting_revocation_reason = 'test' where id = 'f7000000-0000-4000-8000-000000000004';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq(
  $$select title, status from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000004')
    where title in ('X ended', 'Y ended', 'X ongoing', 'Y active') order by title$$,
  $$values ('X ended'::text, 'expired'::text), ('X ongoing', 'hidden'), ('Y active', 'hidden'), ('Y ended', 'expired')$$,
  'ended listings of a revoked organizer are expired, the others hidden');
reset role;
update organizers set posting_revoked_at = null, posting_revoked_by = null, posting_revocation_reason = null
  where id = 'f7000000-0000-4000-8000-000000000004';

select is(expire_organizer_listings(), 5, 'expiry returns how many listings it expired');
select results_eq(
  $$select title, status from events where title like 'X %' or title = 'Expiring Event' order by title$$,
  $$values ('Expiring Event'::text, 'expired'::text), ('X admin ended', 'published'), ('X ended', 'expired'),
           ('X ended draft', 'draft'), ('X ended withdrawn', 'withdrawn'), ('X localist ended', 'published'),
           ('X no end time', 'expired'), ('X ongoing', 'published'), ('X upcoming', 'published')$$,
  'ended organizer events expire (end time, or start time when there is none); nothing else changes');
select results_eq(
  $$select title, status from deals where title like 'Y %' or title = 'Expiring Deal' order by title$$,
  $$values ('Expiring Deal'::text, 'expired'::text), ('Y active', 'published'), ('Y ended', 'expired'),
           ('Y ended withdrawn', 'withdrawn')$$,
  'ended deals expire; live and withdrawn ones do not');
select results_eq(
  $$select status_changed_by, status_changed_at is not null, status_reason from events where title = 'X ended'$$,
  $$values (null::uuid, true, null::text)$$, 'expiry records the time and no actor');
select is((select count(*) from audit_log where action = 'listing_expired' and organizer_id = 'f7000000-0000-4000-8000-000000000004'),
  5::bigint, 'one audit row per expired listing');
select results_eq(
  $$select actor_profile_id, organizer_id, event_id, deal_id, details from audit_log
    where action = 'listing_expired' and event_id = (select id from events where title = 'X ended')$$,
  $$values (null::uuid, 'f7000000-0000-4000-8000-000000000004'::uuid, (select id from events where title = 'X ended'), null::uuid,
           jsonb_build_object('listingType', 'event', 'title', 'X ended'))$$,
  'the audit row names the event and has no actor');
select results_eq(
  $$select actor_profile_id, organizer_id, event_id, deal_id, details from audit_log
    where action = 'listing_expired' and deal_id = (select id from deals where title = 'Y ended')$$,
  $$values (null::uuid, 'f7000000-0000-4000-8000-000000000004'::uuid, null::uuid, (select id from deals where title = 'Y ended'),
           jsonb_build_object('listingType', 'deal', 'title', 'Y ended'))$$,
  'the audit row names the deal and has no actor');
select is((select count(*) from audit_log where action = 'event_update'
    and event_id in (select id from events where status = 'expired' and title like 'X %' or title = 'Expiring Event')), 0::bigint,
  'expiry writes no generic event_update rows');
select is((select count(*) from organizer_publications where organizer_id = 'f7000000-0000-4000-8000-000000000004'
    and counts_toward_cap and listing_type in ('event', 'deal')
    and (event_id = pg_temp.event_of('86000000-0000-4000-8000-000000000001')
      or deal_id = pg_temp.deal_of('86000000-0000-4000-8000-000000000002'))), 2::bigint,
  'expired listings keep their ledger rows');
select is(organizer_remaining_this_week('f7000000-0000-4000-8000-000000000004'), (select remaining from before_expiry),
  'expiry does not give a slot back');
select is(expire_organizer_listings(), 0, 'running it again expires nothing');
select is(expire_organizer_listings(now() + interval '3 hours'), 2,
  'an explicit time expires what has ended by then (X ongoing and Y active, not the upcoming event)');
select is((select status from events where title = 'X upcoming'), 'published', 'an upcoming event is not expired');

-- Expiry boundaries. These listings are all far in the past and are swept with
-- explicit past times, so nothing else is due. (now() is fixed for the whole
-- transaction, so the fixtures' times can be named exactly.)
insert into organizers (id, name, approved_at) values ('f7000000-0000-4000-8000-000000000006', 'Sweep Org', now());
-- Earlier occurrence ends, later one has no end: the later start decides (not the earlier end).
select pg_temp.fixture_event('8c000000-0000-4000-8000-000000000001', 'f7000000-0000-4000-8000-000000000006', 'Z mixed', 'published',
  'amherst_connect', interval '-61 days', interval '-60 days');
insert into event_occurrences (event_id, venue_id, starts_at, ends_at, source_type)
values ('8c000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000006', now() - interval '59 days', null, 'amherst_connect');
-- Two occurrences with ends: the later end decides.
select pg_temp.fixture_event('8c000000-0000-4000-8000-000000000002', 'f7000000-0000-4000-8000-000000000006', 'Z multi', 'published',
  'amherst_connect', interval '-50 days', interval '-50 days' + interval '1 hour');
insert into event_occurrences (event_id, venue_id, starts_at, ends_at, source_type)
values ('8c000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000006', now() - interval '49 days',
  now() - interval '49 days' + interval '1 hour', 'amherst_connect');
-- A single occurrence with no end: its start decides.
select pg_temp.fixture_event('8c000000-0000-4000-8000-000000000003', 'f7000000-0000-4000-8000-000000000006', 'Z no end', 'published',
  'amherst_connect', interval '-40 days');
select pg_temp.fixture_deal('8c000000-0000-4000-8000-0000000000d1', 'f7000000-0000-4000-8000-000000000006', 'Z deal', 'published',
  interval '-35 days', interval '-30 days');

select is(expire_organizer_listings(now() - interval '60 days 12 hours'), 0,
  'an earlier occurrence that ended does not expire an event whose later occurrence has no end');
select is(expire_organizer_listings(now() - interval '59 days' - interval '1 microsecond'), 0,
  'one microsecond before that later start: still live');
select is(expire_organizer_listings(now() - interval '59 days'), 1, 'exactly at its start time (p_at = the boundary) it expires');
select is((select status from events where title = 'Z mixed'), 'expired', 'so that event is expired');
select is(expire_organizer_listings(now() - interval '49 days' - interval '12 hours'), 0,
  'an event with an ended occurrence and a later one still to end is live');
select is(expire_organizer_listings(now() - interval '49 days' + interval '1 hour' - interval '1 microsecond'), 0,
  'one microsecond before the latest end: still live');
select is(expire_organizer_listings(now() - interval '49 days' + interval '1 hour'), 1, 'exactly at the latest end it expires');
select is(expire_organizer_listings(now() - interval '40 days' - interval '1 microsecond'), 0, 'an occurrence with no end is live before it starts');
select is(expire_organizer_listings(now() - interval '40 days'), 1, 'and expires exactly when it starts');
select is(expire_organizer_listings(now() - interval '30 days' - interval '1 microsecond'), 0, 'a deal is live until valid_until');
select is(expire_organizer_listings(now() - interval '30 days'), 1, 'and expires exactly at valid_until');
select is(expire_organizer_listings(now() - interval '30 days'), 0, 'repeating a run expires nothing twice');
select results_eq(
  $$select title, status, status_changed_at from events where organizer_id = 'f7000000-0000-4000-8000-000000000006' order by title$$,
  $$values ('Z mixed'::text, 'expired'::text, now() - interval '59 days'),
           ('Z multi', 'expired', now() - interval '49 days' + interval '1 hour'),
           ('Z no end', 'expired', now() - interval '40 days')$$,
  'each event is stamped with the time it was expired for');
select is((select count(*) from audit_log where action = 'listing_expired' and organizer_id = 'f7000000-0000-4000-8000-000000000006'),
  4::bigint, 'and each listing got exactly one audit row, however many runs');

-- Organizer events a reviewer removed before this release were archived. The
-- migration turns them into 'removed' with this same statement (Localist and
-- ownerless events are not touched, and nothing is audited).
select pg_temp.fixture_event('8c000000-0000-4000-8000-0000000000a1', 'f7000000-0000-4000-8000-000000000006', 'Legacy removed', 'archived');
select pg_temp.fixture_event('8c000000-0000-4000-8000-0000000000a2', null, 'Legacy admin archived', 'archived');
select pg_temp.fixture_event('8c000000-0000-4000-8000-0000000000a3', 'b0000000-0000-4000-8000-000000000005', 'Legacy localist archived',
  'archived', 'localist');
select pg_temp.fixture_event('8c000000-0000-4000-8000-0000000000a4', 'f7000000-0000-4000-8000-000000000006', 'Legacy kept', 'archived');
update events set status_changed_at = now() - interval '9 days', status_reason = 'Earlier reason'
where id = '8c000000-0000-4000-8000-0000000000a4';
create temporary table audit_before_legacy as select count(*) as n from audit_log;
select set_config('amherst.listing_rpc', 'on', true);
update public.events
set status = 'removed',
    status_reason = coalesce(status_reason, 'Removed by a reviewer.'),
    status_changed_at = coalesce(status_changed_at, updated_at)
where source_type = 'amherst_connect'
  and organizer_id is not null
  and status = 'archived';
select set_config('amherst.listing_rpc', 'off', true);
select results_eq(
  $$select title, status, status_reason, status_changed_at from events where title like 'Legacy %' order by title$$,
  $$values ('Legacy admin archived'::text, 'archived'::text, null::text, null::timestamptz),
           ('Legacy kept', 'removed', 'Earlier reason', now() - interval '9 days'),
           ('Legacy localist archived', 'archived', null, null),
           ('Legacy removed', 'removed', 'Removed by a reviewer.', now())$$,
  'a legacy archived organizer event becomes removed, with a reason and a time (kept when it already has them)');
select is((select count(*) from audit_log), (select n from audit_before_legacy), 'the conversion writes no audit rows');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is((select status from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000006', p_query => 'Legacy removed')),
  'removed', 'and the moderation list shows it as removed');
reset role;

-- The scheduled job.
select is((select count(*) from cron.job where jobname = 'expire-organizer-listings'), 1::bigint, 'the expiry job is scheduled');
select results_eq(
  $$select schedule, command, active from cron.job where jobname = 'expire-organizer-listings'$$,
  $$values ('*/5 * * * *'::text, 'select public.expire_organizer_listings();'::text, true)$$,
  'it runs every 5 minutes');
select cron.schedule('expire-organizer-listings', '*/5 * * * *', 'select public.expire_organizer_listings();');
select is((select count(*) from cron.job where jobname = 'expire-organizer-listings'), 1::bigint, 'scheduling it again keeps a single job');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(pg_temp.raised($$select public.expire_organizer_listings()$$) like '42501|%', true, 'a reviewer cannot run the expiry function');
reset role;

-- ── Reviewer moderation: removing one listing ────────────────────────────────

set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000001', 'title', 'Mod Event One'))) ->> 'ok', 'true', 'Mod Event One');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000002', 'title', 'Mod Event Two'))) ->> 'ok', 'true', 'Mod Event Two');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000003', 'title', 'Mod Event Three'))) ->> 'ok', 'true', 'Mod Event Three');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000011', 'title', 'Mod Deal One'))) ->> 'ok', 'true', 'Mod Deal One');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000012', 'title', 'Mod Deal Two'))) ->> 'ok', 'true', 'Mod Deal Two');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000013', 'title', 'Mod Deal Three'))) ->> 'ok', 'true', 'Mod Deal Three');
select is(pg_temp.wd(pg_temp.event_of('87000000-0000-4000-8000-000000000003'), 'event', 'f7000000-0000-4000-8000-000000000005') ->> 'ok',
  'true', 'Mod Event Three is withdrawn');
select is(pg_temp.wd(pg_temp.deal_of('87000000-0000-4000-8000-000000000013'), 'deal', 'f7000000-0000-4000-8000-000000000005') ->> 'ok',
  'true', 'Mod Deal Three is withdrawn');
create temporary table before_removal as select pg_temp.remaining('f7000000-0000-4000-8000-000000000005') as remaining;
grant select on before_removal to authenticated;

-- Not a reviewer.
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.raised(format($$select * from reviewer_remove_listing('event', %L, 'spam')$$, pg_temp.event_of('87000000-0000-4000-8000-000000000001'))),
  '42501|reviewer_required|', 'a student cannot remove a listing');
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
select is(pg_temp.raised(format($$select * from reviewer_remove_listing('event', %L, 'spam')$$, pg_temp.event_of('87000000-0000-4000-8000-000000000001'))),
  '42501|reviewer_required|', 'the organizer itself cannot remove its listing as a reviewer');

select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(pg_temp.raised($$select * from reviewer_remove_listing('coupon', gen_random_uuid(), 'spam')$$),
  '22023|listing_type must be event or deal.|listing_type', 'a bad listing type is 22023 with HINT listing_type');
select is(pg_temp.raised($$select * from reviewer_remove_listing(null, gen_random_uuid(), 'spam')$$),
  '22023|listing_type must be event or deal.|listing_type', 'a null listing type too');
select is(pg_temp.raised($$select * from reviewer_remove_listing('event', gen_random_uuid(), '   ')$$),
  '22023|Enter a removal reason (up to 1,000 characters).|reason', 'a blank reason is 22023 with HINT reason');
select is(pg_temp.raised($$select * from reviewer_remove_listing('event', gen_random_uuid(), null)$$),
  '22023|Enter a removal reason (up to 1,000 characters).|reason', 'a null reason too');
select is(pg_temp.raised(format($$select * from reviewer_remove_listing('event', %L, %L)$$,
    pg_temp.event_of('87000000-0000-4000-8000-000000000001'), repeat('x', 1001))),
  '22023|Enter a removal reason (up to 1,000 characters).|reason', 'a reason over 1,000 characters');
select is(pg_temp.raised($$select * from reviewer_remove_listing('event', gen_random_uuid(), 'spam')$$),
  'P0002|Listing not found.|', 'an unknown listing is P0002');
select is(pg_temp.raised($$select * from reviewer_remove_listing('event', '85000000-0000-4000-8000-0000000000e1', 'spam')$$),
  'P0002|Listing not found.|', 'a Localist event is P0002');
select is(pg_temp.raised($$select * from reviewer_remove_listing('event', '85000000-0000-4000-8000-0000000000e2', 'spam')$$),
  'P0002|Listing not found.|', 'an event with no organizer is P0002');
select is(pg_temp.raised(format($$select * from reviewer_remove_listing('event', %L, 'spam')$$, pg_temp.deal_of('87000000-0000-4000-8000-000000000011'))),
  'P0002|Listing not found.|', 'a deal id is not an event');
select is(pg_temp.raised(format($$select * from reviewer_remove_listing('event', %L, 'spam')$$, pg_temp.event_of('87000000-0000-4000-8000-000000000003'))),
  '55000|Only a live listing can be removed.|withdrawn', 'a withdrawn listing is 55000 with its status as the HINT');
select is(pg_temp.raised(format($$select * from reviewer_remove_listing('deal', %L, 'spam')$$, pg_temp.deal_of('87000000-0000-4000-8000-000000000013'))),
  '55000|Only a live listing can be removed.|withdrawn', 'a withdrawn deal too');
select is(pg_temp.raised(format($$select * from reviewer_remove_listing('deal', %L, 'spam')$$, pg_temp.deal_of('86000000-0000-4000-8000-000000000002'))),
  '55000|Only a live listing can be removed.|expired', 'an expired deal is 55000 with HINT expired');

-- Remove an event.
select is((select (r.listing_type, r.listing_id, r.status)::text from reviewer_remove_listing('event',
    pg_temp.event_of('87000000-0000-4000-8000-000000000001'), '  Spam listing  ') r),
  (select ('event', pg_temp.event_of('87000000-0000-4000-8000-000000000001'), 'removed')::text),
  'removing an event returns (type, id, removed)');
reset role;
select results_eq(
  $$select status, status_reason, status_changed_by, status_changed_at is not null, updated_by
    from events where id = pg_temp.event_of('87000000-0000-4000-8000-000000000001')$$,
  $$values ('removed'::text, 'Spam listing'::text, 'a0000000-0000-4000-8000-000000000008'::uuid, true,
           'a0000000-0000-4000-8000-000000000008'::uuid)$$,
  'the event is removed with the trimmed reason and the reviewer');
select results_eq(
  $$select actor_profile_id, organizer_id, event_id, deal_id, details from audit_log
    where action = 'listing_removed' and event_id = pg_temp.event_of('87000000-0000-4000-8000-000000000001')$$,
  $$values ('a0000000-0000-4000-8000-000000000008'::uuid, 'f7000000-0000-4000-8000-000000000005'::uuid,
           pg_temp.event_of('87000000-0000-4000-8000-000000000001'), null::uuid,
           jsonb_build_object('listingType', 'event', 'title', 'Mod Event One', 'reason', 'Spam listing'))$$,
  'removal writes one listing_removed audit row');
select is((select count(*) from audit_log where event_id = pg_temp.event_of('87000000-0000-4000-8000-000000000001')
    and action = 'event_update'), 0::bigint, 'and no generic event_update row');
select results_eq(
  $$select counts_toward_cap, released_at from organizer_publications
    where event_id = pg_temp.event_of('87000000-0000-4000-8000-000000000001')$$,
  $$values (true, null::timestamptz)$$, 'removal does not give the slot back');

-- Idempotent.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is((select count(*) from reviewer_remove_listing('event', pg_temp.event_of('87000000-0000-4000-8000-000000000001'), 'Again')),
  1::bigint, 'removing a removed listing returns it');
reset role;
select is((select count(*) from audit_log where action = 'listing_removed'
    and event_id = pg_temp.event_of('87000000-0000-4000-8000-000000000001')), 1::bigint, 'with no second audit row');
select is((select status_reason from events where id = pg_temp.event_of('87000000-0000-4000-8000-000000000001')), 'Spam listing',
  'and the first reason is kept');

-- The organizer and students see it.
set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
select is(pg_temp.remaining('f7000000-0000-4000-8000-000000000005'), (select remaining from before_removal),
  'the organizer''s slots are unchanged by a removal');
select is(pg_temp.item(public.list_my_organizer_listings('f7000000-0000-4000-8000-000000000005'),
    pg_temp.event_of('87000000-0000-4000-8000-000000000001')) ->> 'status', 'removed', 'the organizer sees it as removed');
select is(pg_temp.item(public.list_my_organizer_listings('f7000000-0000-4000-8000-000000000005'),
    pg_temp.event_of('87000000-0000-4000-8000-000000000001')) ->> 'removalReason', 'Spam listing', 'with the reason');
select is(pg_temp.item(public.list_my_organizer_listings('f7000000-0000-4000-8000-000000000005'),
    pg_temp.event_of('87000000-0000-4000-8000-000000000001')) -> 'canEdit', 'false'::jsonb, 'and cannot edit it');
select is(pg_temp.wd(pg_temp.event_of('87000000-0000-4000-8000-000000000001'), 'event', 'f7000000-0000-4000-8000-000000000005'),
  jsonb_build_object('ok', false, 'code', 'not_editable', 'message', 'This listing can''t be withdrawn because it is removed.'),
  'a removed event cannot be withdrawn');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Mod Event One')), 0::bigint, 'a student no longer sees the removed event');
select is((select count(*) from event_details(pg_temp.event_of('87000000-0000-4000-8000-000000000001'), now())), 0::bigint,
  'nor its details');

-- Remove a deal.
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is((select (r.listing_type, r.listing_id, r.status)::text from reviewer_remove_listing('deal',
    pg_temp.deal_of('87000000-0000-4000-8000-000000000011'), 'Misleading terms') r),
  (select ('deal', pg_temp.deal_of('87000000-0000-4000-8000-000000000011'), 'removed')::text),
  'removing a deal returns (type, id, removed)');
reset role;
select results_eq(
  $$select status, status_reason, status_changed_by from deals where id = pg_temp.deal_of('87000000-0000-4000-8000-000000000011')$$,
  $$values ('removed'::text, 'Misleading terms'::text, 'a0000000-0000-4000-8000-000000000008'::uuid)$$, 'the deal is removed');
select results_eq(
  $$select event_id, deal_id, details from audit_log
    where action = 'listing_removed' and deal_id = pg_temp.deal_of('87000000-0000-4000-8000-000000000011')$$,
  $$values (null::uuid, pg_temp.deal_of('87000000-0000-4000-8000-000000000011'),
           jsonb_build_object('listingType', 'deal', 'title', 'Mod Deal One', 'reason', 'Misleading terms'))$$,
  'the deal removal is audited with the deal id');
select results_eq(
  $$select counts_toward_cap from organizer_publications where deal_id = pg_temp.deal_of('87000000-0000-4000-8000-000000000011')$$,
  $$values (true)$$, 'removing a deal does not give the slot back');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from deal_feed(p_search => 'Mod Deal One')), 0::bigint, 'a student no longer sees the removed deal');
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
select is(pg_temp.item(public.list_my_organizer_listings('f7000000-0000-4000-8000-000000000005'),
    pg_temp.deal_of('87000000-0000-4000-8000-000000000011')) ->> 'removalReason', 'Misleading terms',
  'the organizer sees the deal''s removal reason');
select is(pg_temp.dupd(pg_temp.deal_of('87000000-0000-4000-8000-000000000011'), '{}', 'f7000000-0000-4000-8000-000000000005') ->> 'code',
  'not_editable', 'a removed deal cannot be edited');
select is(pg_temp.wd(pg_temp.deal_of('87000000-0000-4000-8000-000000000011'), 'deal', 'f7000000-0000-4000-8000-000000000005') ->> 'message',
  'This listing can''t be withdrawn because it is removed.', 'nor withdrawn');
reset role;

-- ── remove_organizer_event (the older reviewer-portal call) ──────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.raised(format($$select remove_organizer_event(%L)$$, pg_temp.event_of('87000000-0000-4000-8000-000000000002'))),
  '42501|Reviewer access required|', 'a non-reviewer still gets 42501');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(pg_temp.raised($$select remove_organizer_event('85000000-0000-4000-8000-0000000000e1')$$),
  'P0002|Published organizer event not found|', 'a Localist event is still P0002');
select is(pg_temp.raised($$select remove_organizer_event(gen_random_uuid())$$), 'P0002|Published organizer event not found|',
  'an unknown event is still P0002');
select is(pg_temp.raised(format($$select remove_organizer_event(%L)$$, pg_temp.event_of('87000000-0000-4000-8000-000000000003'))),
  'P0002|Published organizer event not found|', 'a non-live event is still P0002');
select lives_ok(format($$select remove_organizer_event(%L)$$, pg_temp.event_of('87000000-0000-4000-8000-000000000002')),
  'a reviewer can remove a live organizer event');
select is(pg_temp.raised(format($$select remove_organizer_event(%L)$$, pg_temp.event_of('87000000-0000-4000-8000-000000000002'))),
  'P0002|Published organizer event not found|', 'removing it again is P0002 (it is no longer live)');
reset role;
select results_eq(
  $$select status, status_reason, status_changed_by from events where id = pg_temp.event_of('87000000-0000-4000-8000-000000000002')$$,
  $$values ('removed'::text, 'Removed by a reviewer.'::text, 'a0000000-0000-4000-8000-000000000008'::uuid)$$,
  'the event is now removed (not archived) with the standard reason');
select results_eq(
  $$select action, details from audit_log where event_id = pg_temp.event_of('87000000-0000-4000-8000-000000000002')
    and action in ('listing_removed', 'event_update')$$,
  $$values ('listing_removed'::text, jsonb_build_object('listingType', 'event', 'title', 'Mod Event Two', 'reason', 'Removed by a reviewer.'))$$,
  'the audit row is listing_removed, with no event_update row');

-- ── Reviewer moderation: removing all of an organizer's listings ─────────────

set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000004', 'title', 'Mod Event Four'))) ->> 'ok', 'true', 'Mod Event Four');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000014', 'title', 'Mod Deal Four'))) ->> 'ok', 'true', 'Mod Deal Four');

select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.raised($$select reviewer_remove_organizer_listings('f7000000-0000-4000-8000-000000000005', 'abuse')$$),
  '42501|reviewer_required|', 'a student cannot remove an organizer''s listings');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(pg_temp.raised($$select reviewer_remove_organizer_listings('f7000000-0000-4000-8000-000000000005', ' ')$$),
  '22023|Enter a removal reason (up to 1,000 characters).|reason', 'a blank reason is refused');
select is(pg_temp.raised($$select reviewer_remove_organizer_listings(gen_random_uuid(), 'abuse')$$),
  'P0002|Organizer not found.|', 'an unknown organizer is P0002');
reset role;
create temporary table membership_before as
  select organizer_id, profile_id, role, revoked_at from organizer_memberships where organizer_id = 'f7000000-0000-4000-8000-000000000005';
create temporary table organizer_before as
  select posting_revoked_at, posting_revoked_by, posting_revocation_reason, active, approved_at
  from organizers where id = 'f7000000-0000-4000-8000-000000000005';
select is((select count(*) from events where organizer_id = 'f7000000-0000-4000-8000-000000000005' and status = 'published')
  + (select count(*) from deals where organizer_id = 'f7000000-0000-4000-8000-000000000005' and status = 'published'), 3::bigint,
  'three live listings before the bulk removal (Mod Deal Two, Mod Event Four, Mod Deal Four)');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(reviewer_remove_organizer_listings('f7000000-0000-4000-8000-000000000005', ' Abusive account '), 3,
  'the bulk removal returns how many listings it removed');
reset role;
select results_eq(
  $$select 'event'::text, title, status, status_reason from events where organizer_id = 'f7000000-0000-4000-8000-000000000005'
    union all select 'deal', title, status, status_reason from deals where organizer_id = 'f7000000-0000-4000-8000-000000000005'
    order by 1, 2$$,
  $$values ('deal'::text, 'Mod Deal Four'::text, 'removed'::text, 'Abusive account'::text),
           ('deal', 'Mod Deal One', 'removed', 'Misleading terms'),
           ('deal', 'Mod Deal Three', 'withdrawn', null),
           ('deal', 'Mod Deal Two', 'removed', 'Abusive account'),
           ('event', 'Mod Event Four', 'removed', 'Abusive account'),
           ('event', 'Mod Event One', 'removed', 'Spam listing'),
           ('event', 'Mod Event Three', 'withdrawn', null),
           ('event', 'Mod Event Two', 'removed', 'Removed by a reviewer.')$$,
  'every live listing is removed; withdrawn and already removed ones are left alone');
select is((select count(*) from audit_log where action = 'listing_removed' and (details ->> 'bulk')::boolean
    and organizer_id = 'f7000000-0000-4000-8000-000000000005'), 3::bigint,
  'each bulk removal is audited with bulk = true');
select results_eq(
  $$select actor_profile_id, organizer_id, event_id, deal_id, details from audit_log
    where action = 'organizer_listings_removed' and organizer_id = 'f7000000-0000-4000-8000-000000000005'$$,
  $$values ('a0000000-0000-4000-8000-000000000008'::uuid, 'f7000000-0000-4000-8000-000000000005'::uuid, null::uuid, null::uuid,
           jsonb_build_object('count', 3, 'reason', 'Abusive account'))$$,
  'one summary audit row with the count and reason');
select is((select count(*) from organizer_memberships where organizer_id = 'f7000000-0000-4000-8000-000000000005'
    and revoked_at is null), 1::bigint, 'the membership is not revoked');
select results_eq($$select organizer_id, profile_id, role, revoked_at from organizer_memberships
    where organizer_id = 'f7000000-0000-4000-8000-000000000005'$$,
  $$select * from membership_before$$, 'the membership is unchanged');
select results_eq($$select posting_revoked_at, posting_revoked_by, posting_revocation_reason, active, approved_at
    from organizers where id = 'f7000000-0000-4000-8000-000000000005'$$,
  $$select * from organizer_before$$, 'posting access is unchanged');
select is((select count(*) from organizer_publications where organizer_id = 'f7000000-0000-4000-8000-000000000005' and counts_toward_cap),
  (select count(*) from organizer_publications where organizer_id = 'f7000000-0000-4000-8000-000000000005') - 2,
  'slots are not given back (only the two withdrawals released theirs)');
select is((select count(*) from deals where title like 'Zebra%' and status = 'published'), 3::bigint, 'other organizers'' listings are untouched');

-- The organizer can publish again.
set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
select is(public.organizer_publishing_context('f7000000-0000-4000-8000-000000000005') ->> 'blockedCode', null, 'posting is not blocked');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000005', 'title', 'Mod Event Five'))) ->> 'ok', 'true',
  'the organizer can publish an event again');
select is(pg_temp.pubd(pg_temp.dinput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005',
    'requestKey', '87000000-0000-4000-8000-000000000015', 'title', 'Mod Deal Five'))) ->> 'ok', 'true',
  'and a deal');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(reviewer_remove_organizer_listings('f7000000-0000-4000-8000-000000000005', 'Again'), 2, 'a second bulk removal removes the new ones');
select is(reviewer_remove_organizer_listings('f7000000-0000-4000-8000-000000000005', 'Again'), 0, 'and a third has nothing to remove');
select is(reviewer_remove_organizer_listings('b0000000-0000-4000-8000-000000000005', 'Localist organizer'), 0,
  'the Localist organizer has nothing to remove');
reset role;
select is((select count(*) from events where id in (select id from localist_before) and status <> 'published'), 0::bigint,
  'Localist events are untouched');

-- ── Reviewer list of listings ────────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.raised($$select * from reviewer_list_listings()$$), '42501|reviewer_required|', 'a student cannot list listings');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(pg_temp.raised($$select * from reviewer_list_listings(p_status => 'archived')$$),
  '22023|Unknown listing status.|status', 'an unknown status filter is 22023 with HINT status');
select results_eq(
  $$select listing_type, title, status, organizer_name, organizer_posting_revoked
    from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000005') order by 1, 2$$,
  $$values ('deal'::text, 'Mod Deal Five'::text, 'removed'::text, 'Mod Org'::text, false),
           ('deal', 'Mod Deal Four', 'removed', 'Mod Org', false), ('deal', 'Mod Deal One', 'removed', 'Mod Org', false),
           ('deal', 'Mod Deal Three', 'withdrawn', 'Mod Org', false), ('deal', 'Mod Deal Two', 'removed', 'Mod Org', false),
           ('event', 'Mod Event Five', 'removed', 'Mod Org', false), ('event', 'Mod Event Four', 'removed', 'Mod Org', false),
           ('event', 'Mod Event One', 'removed', 'Mod Org', false), ('event', 'Mod Event Three', 'withdrawn', 'Mod Org', false),
           ('event', 'Mod Event Two', 'removed', 'Mod Org', false)$$,
  'the list has the organizer''s events and deals with their statuses');
select is((select count(*) from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000005', p_status => 'removed')),
  8::bigint, 'the status filter');
select is((select count(*) from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000005', p_status => 'withdrawn')),
  2::bigint, 'the withdrawn filter');
select results_eq(
  $$select listing_id, status, status_reason, valid_from is not null, valid_until is not null, starts_at = valid_from, ends_at = valid_until,
           published_at is not null, status_changed_at is not null
    from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000005', p_query => 'Mod Deal One')$$,
  $$values (pg_temp.deal_of('87000000-0000-4000-8000-000000000011'), 'removed'::text, 'Misleading terms'::text,
           true, true, true, true, true, true)$$,
  'a deal row has its dates and removal reason');
select results_eq(
  $$select listing_id, valid_from, valid_until, starts_at is not null
    from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000005', p_query => 'Mod Event One')$$,
  $$values (pg_temp.event_of('87000000-0000-4000-8000-000000000001'), null::timestamptz, null::timestamptz, true)$$,
  'an event row has starts_at and no valid_from/valid_until');
select is((select count(*) from reviewer_list_listings(p_query => 'mod org')) >= 10, true, 'the query matches the organizer name, ignoring case');
select is((select count(*) from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000005', p_limit => 3)), 3::bigint, 'limit');
select is((select count(*) from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000005', p_limit => 0)), 1::bigint,
  'a limit below 1 is clamped to 1');
select ok((select count(*) from reviewer_list_listings(p_limit => 100000)) <= 500, 'the limit never exceeds 500');
select ok((select bool_and(a.published_at >= b.published_at) from (
    select published_at, row_number() over () n from reviewer_list_listings()) a
    join (select published_at, row_number() over () n from reviewer_list_listings()) b on b.n = a.n + 1),
  'the list is ordered by published_at, newest first');
select is((select count(*) from reviewer_list_listings() where listing_type = 'event'
    and listing_id = '85000000-0000-4000-8000-0000000000e1'), 0::bigint, 'Localist events are not listed');
select is((select count(*) from reviewer_list_listings() where listing_id = '85000000-0000-4000-8000-0000000000e2'), 0::bigint,
  'events with no organizer are not listed');
select is((select count(*) from reviewer_list_listings() where status in ('draft', 'archived', 'cancelled')), 0::bigint,
  'only live, hidden, withdrawn, removed and expired appear');
reset role;

-- Hidden: live but not visible to students.
select pg_temp.fixture_deal('88000000-0000-4000-8000-000000000001', 'f7000000-0000-4000-8000-000000000002', 'Pct50% Promo', 'published',
  interval '-1 day', interval '5 days');
select pg_temp.fixture_event('88000000-0000-4000-8000-000000000002', 'f7000000-0000-4000-8000-000000000002', 'Revoked org event', 'published');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq(
  $$select title, status, organizer_posting_revoked from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000002')
    where title in ('Pct50% Promo', 'Revoked org event', 'Revoked org deal') order by title$$,
  $$values ('Pct50% Promo'::text, 'hidden'::text, true), ('Revoked org deal', 'hidden', true), ('Revoked org event', 'hidden', true)$$,
  'live listings of a revoked organizer are hidden');
select is((select count(*) from reviewer_list_listings(p_status => 'hidden', p_query => 'Revoked org')), 3::bigint,
  'the hidden filter (the query matches the three live titles of the revoked organizer)');
select is((select count(*) from reviewer_list_listings(p_query => 'Pct50%')), 1::bigint, 'a percent sign in the query is literal');
select is((select count(*) from reviewer_list_listings(p_query => 'Pct5_%')), 0::bigint, 'an underscore in the query is literal');
select is((select count(*) from reviewer_list_listings(p_query => '%')),
  (select count(*) from reviewer_list_listings() where title like '%\%%' or organizer_name like '%\%%'),
  'a lone percent sign matches only literal percent signs');
reset role;
update app_config set value = 'false'::jsonb where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is((select count(*) from reviewer_list_listings(p_status => 'live')), 0::bigint, 'with the kill switch off nothing is live');
select is((select status from reviewer_list_listings(p_organizer_id => 'b0000000-0000-4000-8000-000000000099', p_query => 'Zebra Deal')),
  'hidden', 'the live Sample Bookshop deal is hidden');
select is((select status from reviewer_list_listings(p_organizer_id => 'b0000000-0000-4000-8000-000000000099', p_query => 'Zebra Deal')
  limit 1), 'hidden', 'with the kill switch off, in good standing is not enough');
select is((select count(*) from reviewer_list_listings(p_status => 'hidden')) > 3, true, 'the hidden filter finds them all');
reset role;
update app_config set value = 'true'::jsonb where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is((select status from reviewer_list_listings(p_organizer_id => 'b0000000-0000-4000-8000-000000000099', p_query => 'Zebra Deal')),
  'live', 'back on, the deal is live again');
select is((select count(*) from reviewer_list_listings(p_organizer_id => 'f7000000-0000-4000-8000-000000000004', p_status => 'expired')),
  7::bigint, 'expired listings show as expired');
reset role;

-- ── Reviewer: weekly cap ─────────────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.raised($$select * from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000003', 5)$$),
  '42501|reviewer_required|', 'a student cannot change a cap');
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
select is(pg_temp.raised($$select * from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000005', 50)$$),
  '42501|reviewer_required|', 'an organizer cannot change its own cap');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(pg_temp.raised($$select * from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000003', -1)$$),
  '22023|The weekly cap must be between 0 and 50.|weekly_cap', 'a negative cap is 22023 with HINT weekly_cap');
select is(pg_temp.raised($$select * from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000003', 51)$$),
  '22023|The weekly cap must be between 0 and 50.|weekly_cap', 'a cap over 50');
select is(pg_temp.raised($$select * from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000003', null)$$),
  '22023|The weekly cap must be between 0 and 50.|weekly_cap', 'a null cap');
select is(pg_temp.raised($$select * from reviewer_set_weekly_cap(gen_random_uuid(), 5)$$), 'P0002|Organizer not found.|', 'an unknown organizer');
select is(pg_temp.raised($$select * from reviewer_set_weekly_cap('b0000000-0000-4000-8000-000000000005', 5)$$),
  'P0002|Organizer not found.|', 'a Localist organizer');
select results_eq(
  $$select organizer_id, weekly_cap, remaining_this_week, updated_at = now() from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000003', 5)$$,
  $$values ('f7000000-0000-4000-8000-000000000003'::uuid, 5, 5, true)$$,
  'setting a cap for an organizer with no settings row returns the new state');
reset role;
select results_eq($$select weekly_cap, updated_by from organizer_publishing_settings where organizer_id = 'f7000000-0000-4000-8000-000000000003'$$,
  $$values (5, 'a0000000-0000-4000-8000-000000000008'::uuid)$$, 'the settings row is created by the reviewer');
select results_eq(
  $$select actor_profile_id, organizer_id, details from audit_log
    where action = 'weekly_cap_changed' and organizer_id = 'f7000000-0000-4000-8000-000000000003'$$,
  $$values ('a0000000-0000-4000-8000-000000000008'::uuid, 'f7000000-0000-4000-8000-000000000003'::uuid,
           '{"previous": null, "new": 5}'::jsonb)$$,
  'the audit row has previous null when there was no row');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq($$select weekly_cap, remaining_this_week from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000003', 0)$$,
  $$values (0, 0)$$, 'a cap of 0 pauses posting');
reset role;
select results_eq(
  $$select details from audit_log where action = 'weekly_cap_changed' and organizer_id = 'f7000000-0000-4000-8000-000000000003'
    order by details ->> 'new' desc$$,
  $$values ('{"previous": null, "new": 5}'::jsonb), ('{"previous": 5, "new": 0}'::jsonb)$$,
  'a later change records the previous cap');

-- Immediate effect on a member's slots; lowering below the count clamps at 0.
set local role authenticated;
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
create temporary table cap_before as
  select (public.organizer_publishing_context('f7000000-0000-4000-8000-000000000005')) as ctx;
grant select on cap_before to authenticated;
select is((select ctx ->> 'weeklyCap' from cap_before), '10', 'the member sees the current cap');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq($$select weekly_cap, remaining_this_week from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000005', 1)$$,
  $$values (1, 0)$$, 'lowering the cap below what has been used leaves 0 slots, not a negative number');
select pg_temp.as_user('f6000000-0000-4000-8000-000000000003');
select is(public.organizer_publishing_context('f7000000-0000-4000-8000-000000000005'),
  jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005', 'organizerName', 'Mod Org', 'weeklyCap', 1,
    'remainingThisWeek', 0, 'blockedCode', 'weekly_cap_reached'),
  'the member sees the lower cap at once');
select is(pg_temp.pube(pg_temp.einput(jsonb_build_object('organizerId', 'f7000000-0000-4000-8000-000000000005', 'title', 'Over Cap')))
  ->> 'code', 'weekly_cap_reached', 'and cannot publish');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq($$select weekly_cap, remaining_this_week from reviewer_set_weekly_cap('f7000000-0000-4000-8000-000000000005', 50)$$,
  $$values (50, 50 - (select count(*)::integer from organizer_publications where organizer_id = 'f7000000-0000-4000-8000-000000000005'
    and counts_toward_cap and week_start = publication_week_start()))$$,
  'raising it again frees the slots at once');
reset role;
select results_eq(
  $$select details from audit_log where action = 'weekly_cap_changed' and organizer_id = 'f7000000-0000-4000-8000-000000000005'
    order by details ->> 'new'$$,
  $$values ('{"previous": 10, "new": 1}'::jsonb), ('{"previous": 1, "new": 50}'::jsonb)$$,
  'the audit rows record previous and new');
select is((select count(*) from organizer_memberships where organizer_id = 'f7000000-0000-4000-8000-000000000005' and revoked_at is null),
  1::bigint, 'changing a cap does not touch memberships');
update organizer_publishing_settings set weekly_cap = 10 where organizer_id = 'f7000000-0000-4000-8000-000000000005';

-- ── Reviewer: app_config ─────────────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.raised($$select * from reviewer_list_app_config()$$), '42501|reviewer_required|', 'a student cannot list the config');
select is(pg_temp.raised($$select * from reviewer_set_app_config('organizer_content_enabled', 'false')$$), '42501|reviewer_required|',
  'a student cannot set the config');
select ok(pg_temp.statement_denied($$update public.app_config set value = 'false'::jsonb where key = 'organizer_content_enabled'$$),
  'nor write the table');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq($$select key, value, updated_by_name from reviewer_list_app_config() order by key$$,
  $$select key, value, updated_by_name from baseline_config order by key$$,
  'the reviewer lists every setting (with the name of whoever last changed it)');
select is((select count(*) from reviewer_list_app_config() where description is not null and updated_at is not null), 3::bigint,
  'with descriptions and timestamps');
select is(pg_temp.raised($$select * from reviewer_set_app_config('nope', 'true')$$), '22023|Unknown app_config key.|key',
  'an unknown key is 22023 with HINT key');
select is(pg_temp.raised($$select * from reviewer_set_app_config(null, 'true')$$), '22023|Unknown app_config key.|key', 'a null key');
select is(pg_temp.raised($$select * from reviewer_set_app_config('organizer_content_enabled', '"yes"')$$),
  '22023|organizer_content_enabled must be true or false.|value', 'a string for a boolean key is 22023 with HINT value');
select is(pg_temp.raised($$select * from reviewer_set_app_config('localist_sync_enabled', '1')$$),
  '22023|localist_sync_enabled must be true or false.|value', 'a number for a boolean key');
select is(pg_temp.raised($$select * from reviewer_set_app_config('localist_sync_enabled', null)$$),
  '22023|localist_sync_enabled must be true or false.|value', 'a null value');
select is(pg_temp.raised($$select * from reviewer_set_app_config('default_weekly_cap', '51')$$),
  '22023|default_weekly_cap must be a whole number from 0 to 50.|value', 'a default cap over 50');
select is(pg_temp.raised($$select * from reviewer_set_app_config('default_weekly_cap', '-1')$$),
  '22023|default_weekly_cap must be a whole number from 0 to 50.|value', 'a negative default cap');
select is(pg_temp.raised($$select * from reviewer_set_app_config('default_weekly_cap', '2.5')$$),
  '22023|default_weekly_cap must be a whole number from 0 to 50.|value', 'a fractional default cap');
select is(pg_temp.raised($$select * from reviewer_set_app_config('default_weekly_cap', 'true')$$),
  '22023|default_weekly_cap must be a whole number from 0 to 50.|value', 'a boolean default cap');
select results_eq($$select key, value from reviewer_set_app_config('organizer_content_enabled', 'false')$$,
  $$values ('organizer_content_enabled'::text, 'false'::jsonb)$$, 'setting the kill switch returns the key and value');
select is(public.organizer_content_enabled(), false, 'and takes effect at once');
select results_eq($$select key, value from reviewer_set_app_config('localist_sync_enabled', 'false')$$,
  $$values ('localist_sync_enabled'::text, 'false'::jsonb)$$, 'pausing the Localist sync');
select results_eq($$select key, value from reviewer_set_app_config('default_weekly_cap', '7')$$,
  $$values ('default_weekly_cap'::text, '7'::jsonb)$$, 'setting the default cap');
select is(public.default_weekly_cap(), 7, 'which takes effect');
select results_eq($$select value, updated_by, updated_by_name from reviewer_list_app_config() where key = 'default_weekly_cap'$$,
  $$values ('7'::jsonb, 'a0000000-0000-4000-8000-000000000008'::uuid, 'Reese Reviewer'::text)$$,
  'the list shows who changed it');
select results_eq($$select key, value from reviewer_set_app_config('organizer_content_enabled', 'true')$$,
  $$values ('organizer_content_enabled'::text, 'true'::jsonb)$$, 'switching it back on');
select results_eq($$select key, value from reviewer_set_app_config('localist_sync_enabled', 'true')$$,
  $$values ('localist_sync_enabled'::text, 'true'::jsonb)$$, 'resuming the Localist sync');
select results_eq($$select key, value from reviewer_set_app_config('default_weekly_cap', '3')$$,
  $$values ('default_weekly_cap'::text, '3'::jsonb)$$, 'restoring the default cap');
reset role;
select results_eq(
  $$select actor_profile_id, details from audit_log where action = 'app_config_changed' and details ->> 'key' = 'default_weekly_cap'
    order by details ->> 'new'$$,
  $$values ('a0000000-0000-4000-8000-000000000008'::uuid, '{"key": "default_weekly_cap", "previous": 7, "new": 3}'::jsonb),
           ('a0000000-0000-4000-8000-000000000008'::uuid, '{"key": "default_weekly_cap", "previous": 3, "new": 7}'::jsonb)$$,
  'every change is audited with the previous and new value');
select is((select count(*) from audit_log where action = 'app_config_changed' and organizer_id is null and created_at >= now()), 6::bigint,
  'six changes, six audit rows (none for rejected ones)');

-- ── Reviewer: the activity read ──────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.raised($$select * from reviewer_list_listing_activity()$$), '42501|reviewer_required|', 'a student cannot read the activity');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq(
  $$select action, actor_name, listing_type, listing_title from reviewer_list_listing_activity(p_organizer_id => 'f7000000-0000-4000-8000-000000000004')
    where listing_title = 'Expiring Event' order by action$$,
  $$values ('listing_expired'::text, 'System'::text, 'event'::text, 'Expiring Event'::text),
           ('listing_published', 'Deals test 4', 'event', 'Expiring Event')$$,
  'activity shows the actor name, "System" for the expiry job, and the listing type and title');
select results_eq(
  $$select action, actor_name, listing_type, listing_id = pg_temp.deal_of('87000000-0000-4000-8000-000000000011'), listing_title, organizer_name
    from reviewer_list_listing_activity(p_organizer_id => 'f7000000-0000-4000-8000-000000000005')
    where listing_title = 'Mod Deal One' order by action$$,
  $$values ('listing_published'::text, 'Deals test 3'::text, 'deal'::text, true, 'Mod Deal One'::text, 'Mod Org'::text),
           ('listing_removed', 'Reese Reviewer', 'deal', true, 'Mod Deal One', 'Mod Org')$$,
  'a reviewer''s action shows the reviewer''s name');
select results_eq(
  $$select action, actor_name, listing_type, listing_id, listing_title, details
    from reviewer_list_listing_activity(p_organizer_id => 'f7000000-0000-4000-8000-000000000005') where action = 'organizer_listings_removed'
    order by details ->> 'reason', (details ->> 'count')::integer$$,
  $$values ('organizer_listings_removed'::text, 'Reese Reviewer'::text, null::text, null::uuid, null::text, '{"count": 3, "reason": "Abusive account"}'::jsonb),
           ('organizer_listings_removed', 'Reese Reviewer', null, null, null, '{"count": 0, "reason": "Again"}'::jsonb),
           ('organizer_listings_removed', 'Reese Reviewer', null, null, null, '{"count": 2, "reason": "Again"}'::jsonb)$$,
  'summary rows have no listing');
select is((select count(*) from reviewer_list_listing_activity(p_limit => 500) where action = 'app_config_changed' and actor_name = 'Reese Reviewer'
    and created_at >= now()), 6::bigint, 'config changes are in the unfiltered activity');
select is((select count(*) from reviewer_list_listing_activity(p_organizer_id => 'f7000000-0000-4000-8000-000000000005')
    where action = 'app_config_changed'), 0::bigint, 'and not in an organizer''s');
select is((select count(*) from reviewer_list_listing_activity(p_organizer_id => 'f7000000-0000-4000-8000-000000000005')
    where action = 'weekly_cap_changed'), 2::bigint, 'cap changes are in the organizer''s activity');
reset role;
-- Only the moderation actions are included; titles fall back to the audit details.
insert into audit_log (actor_profile_id, action, organizer_id, event_id, details)
values ('a0000000-0000-4000-8000-000000000008', 'event_update', 'f7000000-0000-4000-8000-000000000003', gen_random_uuid(), '{}');
insert into audit_log (actor_profile_id, action, organizer_id, deal_id, details, created_at) values
  ('a0000000-0000-4000-8000-000000000008', 'listing_withdrawn', 'f7000000-0000-4000-8000-000000000003', gen_random_uuid(),
    '{"listingType": "deal", "title": "Gone Deal"}', now() + interval '1 day'),
  (null, 'listing_expired', 'f7000000-0000-4000-8000-000000000003', null, '{"listingType": "event"}', now() + interval '2 days');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select results_eq(
  $$select action, listing_title, actor_name from reviewer_list_listing_activity(p_organizer_id => 'f7000000-0000-4000-8000-000000000003')$$,
  $$values ('listing_expired'::text, null::text, 'System'::text), ('listing_withdrawn', 'Gone Deal', 'Reese Reviewer'),
           ('weekly_cap_changed', null, 'Reese Reviewer'), ('weekly_cap_changed', null, 'Reese Reviewer')$$,
  'newest first; generic event rows are left out; a deleted listing falls back to the recorded title');
select is((select count(*) from reviewer_list_listing_activity(p_organizer_id => 'f7000000-0000-4000-8000-000000000003', p_limit => 2)),
  2::bigint, 'limit');
select is((select count(*) from reviewer_list_listing_activity(p_organizer_id => 'f7000000-0000-4000-8000-000000000003', p_limit => 0)),
  1::bigint, 'a limit below 1 is clamped to 1');
select ok((select count(*) from reviewer_list_listing_activity(p_limit => 100000)) <= 500, 'the limit never exceeds 500');
reset role;

-- ── Saved-event reminders skip hidden listings ───────────────────────────────

update profiles set notify_saved_reminders = true where id = 'a0000000-0000-4000-8000-000000000001';
insert into auth.sessions (id, user_id, created_at, updated_at)
values ('89000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', now(), now());
insert into push_devices (auth_session_id, profile_id, expo_push_token, platform)
values ('89000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'ExpoPushToken[deals-test]', 'android');
select pg_temp.fixture_event('89000000-0000-4000-8000-0000000000e1', 'f7000000-0000-4000-8000-000000000003', 'Reminder organizer event',
  'published', 'amherst_connect', interval '30 minutes');
select pg_temp.fixture_event('89000000-0000-4000-8000-0000000000e2', 'b0000000-0000-4000-8000-000000000005', 'Reminder Localist event',
  'published', 'localist', interval '40 minutes');
insert into bookmarks (profile_id, event_id) values
  ('a0000000-0000-4000-8000-000000000001', '89000000-0000-4000-8000-0000000000e1'),
  ('a0000000-0000-4000-8000-000000000001', '89000000-0000-4000-8000-0000000000e2');
create function pg_temp.reminder_count(p_event uuid) returns bigint language sql security definer as $$
  select count(*) from public.notification_inbox n join public.event_occurrences o on o.id = n.occurrence_id where o.event_id = p_event;
$$;

update app_config set value = 'false'::jsonb where key = 'organizer_content_enabled';
set local role service_role;
select is(public.enqueue_saved_event_reminders(), 1, 'with the kill switch off only the Localist event gets a reminder');
reset role;
select is(pg_temp.reminder_count('89000000-0000-4000-8000-0000000000e1'), 0::bigint, 'the organizer event has no reminder');
select is(pg_temp.reminder_count('89000000-0000-4000-8000-0000000000e2'), 1::bigint, 'the Localist event does');
update app_config set value = 'true'::jsonb where key = 'organizer_content_enabled';
update organizers set posting_revoked_at = now(), posting_revoked_by = 'a0000000-0000-4000-8000-000000000008',
  posting_revocation_reason = 'test' where id = 'f7000000-0000-4000-8000-000000000003';
set local role service_role;
select is(public.enqueue_saved_event_reminders(), 0, 'a revoked organizer''s event gets no reminder');
reset role;
update organizers set posting_revoked_at = null, posting_revoked_by = null, posting_revocation_reason = null
  where id = 'f7000000-0000-4000-8000-000000000003';
set local role service_role;
select is(public.enqueue_saved_event_reminders(), 1, 'a good-standing organizer''s event gets one');
reset role;
create function pg_temp.attempts_for(p_event uuid) returns integer language sql security definer as $$
  select max(d.attempts) from public.notification_deliveries d
    join public.notification_inbox n on n.id = d.notification_id
    join public.event_occurrences o on o.id = n.occurrence_id
  where o.event_id = p_event;
$$;
-- A pending delivery of a hidden organizer event is not claimed, so its
-- attempts are not burned, while the switch is off or the organizer is revoked.
select is(pg_temp.attempts_for('89000000-0000-4000-8000-0000000000e1'), 0, 'the organizer event''s delivery is pending');
update app_config set value = 'false'::jsonb where key = 'organizer_content_enabled';
set local role service_role;
create temporary table claimed as select * from public.claim_saved_event_deliveries();
reset role;
select is((select count(*) from claimed c join notification_inbox n on n.id = c.notification_id
    join event_occurrences o on o.id = n.occurrence_id where o.event_id = '89000000-0000-4000-8000-0000000000e1'), 0::bigint,
  'with the kill switch off the organizer event''s delivery is not claimed');
select is(pg_temp.attempts_for('89000000-0000-4000-8000-0000000000e1'), 0, 'and its attempts are not used up');
select is((select count(*) from claimed c join notification_inbox n on n.id = c.notification_id
    join event_occurrences o on o.id = n.occurrence_id where o.event_id = '89000000-0000-4000-8000-0000000000e2'), 1::bigint,
  'the Localist event''s delivery is claimed');
update app_config set value = 'true'::jsonb where key = 'organizer_content_enabled';
update organizers set posting_revoked_at = now(), posting_revoked_by = 'a0000000-0000-4000-8000-000000000008',
  posting_revocation_reason = 'test' where id = 'f7000000-0000-4000-8000-000000000003';
set local role service_role;
select is((select count(*) from public.claim_saved_event_deliveries()), 0::bigint, 'a revoked organizer''s delivery is not claimed');
reset role;
select is(pg_temp.attempts_for('89000000-0000-4000-8000-0000000000e1'), 0, 'and its attempts are not used up either');
update organizers set posting_revoked_at = null, posting_revoked_by = null, posting_revocation_reason = null
  where id = 'f7000000-0000-4000-8000-000000000003';
-- Back in good standing with the switch on, the delivery is claimed.
set local role service_role;
insert into claimed select * from public.claim_saved_event_deliveries();
reset role;
select is(pg_temp.attempts_for('89000000-0000-4000-8000-0000000000e1'), 1, 'once visible again the delivery is claimed');
select is((select count(*) from claimed c join notification_inbox n on n.id = c.notification_id
    join event_occurrences o on o.id = n.occurrence_id where o.event_id = '89000000-0000-4000-8000-0000000000e1'), 1::bigint,
  'its delivery is claimed');
create function pg_temp.current_for(p_event uuid) returns boolean language sql security definer as $$
  select public.is_saved_event_delivery_current(c.notification_id, c.auth_session_id, c.attempt_token, c.push_token)
  from claimed c join public.notification_inbox n on n.id = c.notification_id
    join public.event_occurrences o on o.id = n.occurrence_id
  where o.event_id = p_event;
$$;
select is(pg_temp.current_for('89000000-0000-4000-8000-0000000000e1'), true, 'the claimed delivery is current');
update app_config set value = 'false'::jsonb where key = 'organizer_content_enabled';
select is(pg_temp.current_for('89000000-0000-4000-8000-0000000000e1'), false, 'with the kill switch off it is no longer current');
select is(pg_temp.current_for('89000000-0000-4000-8000-0000000000e2'), true, 'a Localist delivery still is');
update app_config set value = 'true'::jsonb where key = 'organizer_content_enabled';
select is(pg_temp.current_for('89000000-0000-4000-8000-0000000000e1'), true, 'back on it is current again');
update organizers set posting_revoked_at = now(), posting_revoked_by = 'a0000000-0000-4000-8000-000000000008',
  posting_revocation_reason = 'test' where id = 'f7000000-0000-4000-8000-000000000003';
select is(pg_temp.current_for('89000000-0000-4000-8000-0000000000e1'), false, 'a revoked organizer''s delivery is not current');
update organizers set posting_revoked_at = null, posting_revoked_by = null, posting_revocation_reason = null
  where id = 'f7000000-0000-4000-8000-000000000003';
update events set status = 'withdrawn' where id = '89000000-0000-4000-8000-0000000000e1';
select is(pg_temp.current_for('89000000-0000-4000-8000-0000000000e1'), false, 'a withdrawn event''s delivery is not current');
update events set status = 'published' where id = '89000000-0000-4000-8000-0000000000e1';

-- ── Localist sync switch ─────────────────────────────────────────────────────

select is(localist_sync_enabled(), true, 'the Localist sync is on by default');
select is((select value from app_config where key = 'localist_sync_enabled'), 'true'::jsonb, 'the row is seeded');
update app_config set value = '"no"'::jsonb where key = 'localist_sync_enabled';
select is(localist_sync_enabled(), true, 'a non-boolean value means on');
delete from app_config where key = 'localist_sync_enabled';
select is(localist_sync_enabled(), true, 'a missing row means on');
insert into app_config (key, value) values ('localist_sync_enabled', 'true');

insert into import_runs (id, source_type, expected_records) values
  ('8a000000-0000-4000-8000-000000000001', 'localist', 1),
  ('8a000000-0000-4000-8000-000000000002', 'campus_pulse', 1);
select is(import_event_record('8a000000-0000-4000-8000-000000000001', 0, '{"externalId":"switch-1"}'::jsonb, '{}'::jsonb, repeat('a', 64),
    '{"outcome":"invalid","issues":[]}'::jsonb) ->> 'outcome', 'invalid', 'with the switch on a record is processed');
select lives_ok($$select begin_localist_sync()$$, 'with the switch on a sync run can begin');
update localist_sync_runs set status = 'failed', finished_at = now() where status = 'running';

update app_config set value = 'false'::jsonb where key = 'localist_sync_enabled';
select is(localist_sync_enabled(), false, 'the switch reads false');
select is(pg_temp.raised($$select import_event_record('8a000000-0000-4000-8000-000000000001', 1, '{"externalId":"switch-2"}'::jsonb, '{}'::jsonb, repeat('b', 64),
    '{"outcome":"invalid","issues":[]}'::jsonb)$$), '55000|localist_sync_disabled|',
  'with the switch off, importing a Localist record raises 55000 localist_sync_disabled');
select is(pg_temp.raised($$select import_event_record('8a000000-0000-4000-8000-000000000002', 0, '{"externalId":"switch-3"}'::jsonb, '{}'::jsonb, repeat('c', 64),
    '{"outcome":"invalid","issues":[]}'::jsonb)$$), '55000|localist_sync_disabled|', 'and a Campus Pulse record');
select is((select count(*) from event_import_records where run_id in ('8a000000-0000-4000-8000-000000000001', '8a000000-0000-4000-8000-000000000002')),
  1::bigint, 'nothing was recorded for the refused records');
select is(pg_temp.raised($$select begin_localist_sync()$$), '55000|localist_sync_disabled|', 'a sync run cannot begin');
select is((select count(*) from localist_sync_runs where status = 'running'), 0::bigint, 'and none was created');
update app_config set value = 'true'::jsonb where key = 'localist_sync_enabled';
select is(import_event_record('8a000000-0000-4000-8000-000000000001', 1, '{"externalId":"switch-2"}'::jsonb, '{}'::jsonb, repeat('b', 64),
    '{"outcome":"invalid","issues":[]}'::jsonb) ->> 'outcome', 'invalid', 'switching it back on resumes imports');

-- The two switches are independent.
update app_config set value = 'false'::jsonb where key = 'organizer_content_enabled';
select is(localist_sync_enabled(), true, 'the organizer kill switch does not pause the Localist sync');
update app_config set value = 'true'::jsonb where key = 'organizer_content_enabled';

select * from finish();
rollback;
