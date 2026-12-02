begin;
create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;
select no_plan();

-- Task 2.1: the weekly publication ledger, the read helpers and
-- publish_organizer_event. Uses the seeded demo organizer (Sample Bookshop,
-- seed.organizer) plus a few fixture organizers for the blocked cases.

-- Seeded identities (supabase/scripts/seed-data.mjs).
--   a0…01 seed.student1   a0…07 seed.organizer   a0…08 seed.reviewer
--   b0…99 Sample Bookshop (approved, cap 3)   b0…05 Campus Arts Series (Localist)
--   c0…06 Jones Library (has coordinates)
--   d0…02 Arts & Culture, d0…05 Food & Drink (selectable); d0…01 Music (not)

insert into auth.users (id, email) values
  ('72000000-0000-4000-8000-00000000000f', 'fixture.member@example.test'),
  ('72000000-0000-4000-8000-000000000001', 'fixture.revoked@example.test');
insert into profiles (id, display_name, role)
select id, 'Publishing test', 'user' from auth.users where id::text like '72000000-%';

insert into organizers (id, name, approved_at, posting_revoked_at, posting_revoked_by, posting_revocation_reason) values
  ('73000000-0000-4000-8000-000000000001', 'Paused Org', now(), null, null, null),
  ('73000000-0000-4000-8000-000000000002', 'Default Cap Org', now(), null, null, null),
  ('73000000-0000-4000-8000-000000000003', 'Revoked Org', now(), now(), 'a0000000-0000-4000-8000-000000000008', 'test'),
  ('73000000-0000-4000-8000-000000000004', 'Unapproved Org', null, null, null, null);
insert into organizer_publishing_settings (organizer_id, weekly_cap, updated_by)
values ('73000000-0000-4000-8000-000000000001', 0, 'a0000000-0000-4000-8000-000000000008');
insert into organizer_memberships (organizer_id, profile_id, role) values
  ('73000000-0000-4000-8000-000000000001', '72000000-0000-4000-8000-00000000000f', 'manager'),
  ('73000000-0000-4000-8000-000000000002', '72000000-0000-4000-8000-00000000000f', 'manager'),
  ('73000000-0000-4000-8000-000000000003', '72000000-0000-4000-8000-00000000000f', 'manager'),
  ('73000000-0000-4000-8000-000000000004', '72000000-0000-4000-8000-00000000000f', 'manager'),
  ('b0000000-0000-4000-8000-000000000005', '72000000-0000-4000-8000-00000000000f', 'manager');
insert into organizer_memberships (organizer_id, profile_id, role, revoked_at)
values ('b0000000-0000-4000-8000-000000000099', '72000000-0000-4000-8000-000000000001', 'manager', now());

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

create function pg_temp.field_error(p_input jsonb, p_field text) returns text language sql as $$
  select public.publish_organizer_event(p_input) -> 'fieldErrors' ->> p_field;
$$;

create function pg_temp.code(p_input jsonb) returns text language sql as $$
  select public.publish_organizer_event(p_input) ->> 'code';
$$;

create function pg_temp.event_of(p_key text) returns uuid language sql security definer as $$
  select event_id from public.organizer_publications where request_key = p_key::uuid;
$$;

-- Leftovers from earlier local runs (the integration suites commit listings
-- for Sample Bookshop) would skew the counts below. This file runs in a
-- rolled-back transaction, so clear that organizer's ledger rows and published
-- events here, before any assertion. Deleting an event cascades to its
-- occurrences, categories and bookmarks; the ledger keeps no FK cascade.
delete from organizer_publications where organizer_id = 'b0000000-0000-4000-8000-000000000099';
delete from events
where organizer_id = 'b0000000-0000-4000-8000-000000000099' and source_type = 'amherst_connect';

select is((select count(*) from events where organizer_id = 'b0000000-0000-4000-8000-000000000099'), 0::bigint,
  'the seed publishes no events for the demo organizer');
select is((select weekly_cap from organizer_publishing_settings where organizer_id = 'b0000000-0000-4000-8000-000000000099'),
  3, 'the seeded demo organizer has a cap of 3');

-- ── Week helper ──────────────────────────────────────────────────────────────

select is(publication_week_start('2026-11-30 00:00:00-05'), '2026-11-30 00:00:00-05'::timestamptz,
  'Monday 00:00 New York starts its own week');
select is(publication_week_start('2026-11-29 23:59:59-05'), '2026-11-23 00:00:00-05'::timestamptz,
  'Sunday 23:59:59 New York still belongs to the previous week');
select is(publication_week_start('2026-12-02 15:00:00-05'), '2026-11-30 00:00:00-05'::timestamptz,
  'midweek maps to that Monday');
select is(publication_week_start('2026-03-08 23:59:00-04'), '2026-03-02 00:00:00-05'::timestamptz,
  'spring-forward Sunday belongs to the week starting Monday 00:00 EST');
select is(publication_week_start('2026-03-09 00:00:00-04'), '2026-03-09 00:00:00-04'::timestamptz,
  'the Monday after spring-forward starts at 00:00 EDT');
select is(publication_week_start('2026-11-01 23:59:00-05'), '2026-10-26 00:00:00-04'::timestamptz,
  'fall-back Sunday belongs to the week starting Monday 00:00 EDT');
select is(publication_week_start('2026-11-02 00:00:00-05'), '2026-11-02 00:00:00-05'::timestamptz,
  'the Monday after fall-back starts at 00:00 EST');
select ok(
  (select bool_and(
      extract(isodow from publication_week_start(t) at time zone 'America/New_York') = 1
      and (publication_week_start(t) at time zone 'America/New_York')::time = '00:00')
   from unnest(array['2026-03-08 12:00:00-04', '2026-11-01 12:00:00-05', '2026-07-15 12:00:00-04']::timestamptz[]) as t),
  'week starts are always Monday 00:00 local time, including DST weekends'
);

-- ── Config helpers ───────────────────────────────────────────────────────────

select is(organizer_content_enabled(), true, 'organizer content is enabled by default');
select is(default_weekly_cap(), 3, 'the default weekly cap is 3');
update app_config set value = '"nope"' where key = 'organizer_content_enabled';
update app_config set value = '999' where key = 'default_weekly_cap';
select is(organizer_content_enabled(), true, 'a non-boolean kill switch value counts as enabled');
select is(default_weekly_cap(), 50, 'the default cap is clamped to 50');
update app_config set value = '-4' where key = 'default_weekly_cap';
select is(default_weekly_cap(), 0, 'the default cap is clamped to 0');
update app_config set value = 'false' where key = 'organizer_content_enabled';
select is(organizer_content_enabled(), false, 'the kill switch can be turned off');
delete from app_config;
select is(organizer_content_enabled(), true, 'a missing kill switch row means enabled');
select is(default_weekly_cap(), 3, 'a missing default cap row means 3');
insert into app_config (key, value) values
  ('organizer_content_enabled', 'true'::jsonb), ('default_weekly_cap', '3'::jsonb);

-- ── Categories and venue search ──────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');

select results_eq(
  $$select slug from listing_categories() order by slug$$,
  $$values ('arts-culture'::text), ('career-networking'), ('food-drink'), ('health-wellness'),
           ('social-community'), ('sports-recreation'), ('talks-lectures'), ('workshops-classes')$$,
  'listing_categories returns exactly the eight approved categories'
);
select is((select array_agg(name) from listing_categories()),
  (select array_agg(name order by name) from categories where listing_selectable),
  'listing_categories is ordered by name');

reset role;
insert into venues (id, name, address_line_1) values
  ('75000000-0000-4000-8000-000000000001', 'Zq Under_score Hall', null),
  ('75000000-0000-4000-8000-000000000002', 'Zq UnderXscore Hall', null),
  ('75000000-0000-4000-8000-000000000003', 'Zq 100% Hall', null),
  ('75000000-0000-4000-8000-000000000004', 'Zq Back\slash Hall', null),
  ('75000000-0000-4000-8000-000000000005', 'Alpha Oakridge Zq', null),
  ('75000000-0000-4000-8000-000000000006', 'Oakmont Zq', null),
  ('75000000-0000-4000-8000-000000000007', 'Zq Plain Hall', '12 Zqpine Street');
insert into venues (name)
select 'Zq Bulk Venue ' || lpad(n::text, 2, '0') from generate_series(1, 30) as n;
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');

select is((select count(*) from search_listing_venues('')), 0::bigint, 'a blank venue query returns nothing');
select is((select count(*) from search_listing_venues('   ')), 0::bigint, 'a whitespace venue query returns nothing');
select is((select count(*) from search_listing_venues(null)), 0::bigint, 'a null venue query returns nothing');
select results_eq(
  $$select name from search_listing_venues('zq under_')$$,
  $$values ('Zq Under_score Hall'::text)$$,
  'an underscore in the query is matched literally'
);
select results_eq(
  $$select name from search_listing_venues('100%')$$,
  $$values ('Zq 100% Hall'::text)$$,
  'a percent sign in the query is matched literally'
);
select results_eq(
  $$select name from search_listing_venues('back\')$$,
  $$values ('Zq Back\slash Hall'::text)$$,
  'a backslash in the query is matched literally'
);
select is((select count(*) from search_listing_venues('%')), 1::bigint, 'a lone percent sign matches only names containing it');
select results_eq(
  $$select name from search_listing_venues('zq plain')$$,
  $$values ('Zq Plain Hall'::text)$$,
  'venue names match case-insensitively'
);
select results_eq(
  $$select name from search_listing_venues('zqpine')$$,
  $$values ('Zq Plain Hall'::text)$$,
  'the first address line is searched too'
);
select results_eq(
  $$select name from search_listing_venues('oak')$$,
  $$values ('Oakmont Zq'::text), ('Alpha Oakridge Zq')$$,
  'a name that starts with the query comes before one that only contains it'
);
select is((select count(*) from search_listing_venues('zq bulk')), 10::bigint, 'the limit defaults to 10');
select is((select count(*) from search_listing_venues('zq bulk', 100)), 25::bigint, 'the limit is capped at 25');
select is((select count(*) from search_listing_venues('zq bulk', 0)), 1::bigint, 'the limit is at least 1');
select is((select count(*) from search_listing_venues('zq bulk', null)), 10::bigint, 'a null limit means 10');

-- ── Publishing context ───────────────────────────────────────────────────────

select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  organizer_publishing_context('b0000000-0000-4000-8000-000000000099'),
  jsonb_build_object('organizerId', 'b0000000-0000-4000-8000-000000000099'::uuid,
    'organizerName', 'Sample Bookshop', 'weeklyCap', 3, 'remainingThisWeek', 3, 'blockedCode', null),
  'a member sees the cap, the slots left and no blocked code'
);

select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select throws_ok($$select organizer_publishing_context('b0000000-0000-4000-8000-000000000099')$$,
  '42501', 'not_member', 'a non-member cannot read the context');
select pg_temp.as_user('72000000-0000-4000-8000-000000000001');
select throws_ok($$select organizer_publishing_context('b0000000-0000-4000-8000-000000000099')$$,
  '42501', 'not_member', 'a revoked member cannot read the context');
select pg_temp.as_user('');
select throws_ok($$select organizer_publishing_context('b0000000-0000-4000-8000-000000000099')$$,
  '42501', 'not_member', 'a signed-out caller cannot read the context');

select pg_temp.as_user('72000000-0000-4000-8000-00000000000f');
select is(organizer_publishing_context('73000000-0000-4000-8000-000000000001'),
  jsonb_build_object('organizerId', '73000000-0000-4000-8000-000000000001'::uuid,
    'organizerName', 'Paused Org', 'weeklyCap', 0, 'remainingThisWeek', 0, 'blockedCode', 'weekly_cap_reached'),
  'a cap of 0 reports weekly_cap_reached');
select is(organizer_publishing_context('73000000-0000-4000-8000-000000000002') ->> 'weeklyCap', '3',
  'an organizer without settings uses the default cap');
select is(organizer_publishing_context('73000000-0000-4000-8000-000000000003') ->> 'blockedCode', 'posting_revoked',
  'a posting-revoked organizer reports posting_revoked');
select is((organizer_publishing_context('73000000-0000-4000-8000-000000000003') ->> 'remainingThisWeek')::integer, 0,
  'a blocked organizer has no remaining slots');
select is(organizer_publishing_context('73000000-0000-4000-8000-000000000004') ->> 'blockedCode', 'not_member',
  'an unapproved organizer reports not_member');
select is(organizer_publishing_context('b0000000-0000-4000-8000-000000000005') ->> 'blockedCode', 'not_member',
  'a Localist organizer reports not_member');

reset role;
update app_config set value = 'false' where key = 'organizer_content_enabled';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(organizer_publishing_context('b0000000-0000-4000-8000-000000000099') ->> 'blockedCode',
  'organizer_content_disabled', 'the kill switch reports organizer_content_disabled');
select is((organizer_publishing_context('b0000000-0000-4000-8000-000000000099') ->> 'remainingThisWeek')::integer, 0,
  'the kill switch leaves no remaining slots');

-- ── Kill switch and authorization order ─────────────────────────────────────

select is(pg_temp.code(pg_temp.input()), 'organizer_content_disabled', 'a member is told the kill switch is on');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is(pg_temp.code(pg_temp.input()), 'organizer_content_disabled',
  'the kill switch is checked before membership');
reset role;
update app_config set value = 'true' where key = 'organizer_content_enabled';
set local role authenticated;

select is(pg_temp.code(pg_temp.input()), 'not_member', 'a non-member cannot publish');
select is(pg_temp.pub(pg_temp.input()) ->> 'message', 'You are not a member of this organizer.',
  'a non-member gets a clear message');
select pg_temp.as_user('');
select is(pg_temp.code(pg_temp.input()), 'not_member', 'a signed-out caller cannot publish');
select pg_temp.as_user('72000000-0000-4000-8000-000000000001');
select is(pg_temp.code(pg_temp.input()), 'not_member', 'a revoked member cannot publish');

select pg_temp.as_user('72000000-0000-4000-8000-00000000000f');
select is(pg_temp.code(pg_temp.input('{"organizerId":"73000000-0000-4000-8000-000000000003"}')), 'posting_revoked',
  'a posting-revoked organizer cannot publish');
select is(pg_temp.code(pg_temp.input('{"organizerId":"73000000-0000-4000-8000-000000000004"}')), 'not_member',
  'an unapproved organizer cannot publish');
select is(pg_temp.code(pg_temp.input('{"organizerId":"b0000000-0000-4000-8000-000000000005"}')), 'not_member',
  'a Localist organizer cannot publish');
select is(pg_temp.code(pg_temp.input('{"organizerId":"b0000000-0000-4000-8000-000000000099"}')), 'not_member',
  'a member of another organizer cannot publish for this one');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is(pg_temp.code(pg_temp.input()), 'not_member', 'being a reviewer does not grant posting');

reset role;
set local role anon;
select throws_ok($$select public.publish_organizer_event('{}'::jsonb)$$, '42501', null, 'anon cannot publish');
select throws_ok($$select public.organizer_publishing_context('b0000000-0000-4000-8000-000000000099')$$, '42501', null,
  'anon cannot read the context');
select throws_ok($$select * from public.listing_categories()$$, '42501', null, 'anon cannot list categories');
reset role;
select ok(
  not exists (
    select 1
    from unnest(array[
      'public.organizer_remaining_this_week(uuid, timestamptz)', 'public.organizer_weekly_cap(uuid)',
      'public.listing_parse_uuid(text)', 'public.listing_parse_timestamptz(text)', 'public.listing_url_is_valid(text)',
      'public.listing_trim(text)'
    ]) as helper(signature)
    where has_function_privilege('anon', helper.signature, 'execute')
       or has_function_privilege('authenticated', helper.signature, 'execute')
  ),
  'internal helpers are not granted to clients'
);

-- ── Pure helpers ─────────────────────────────────────────────────────────────

-- listing_trim strips exactly what JavaScript's trim() strips.
select is(listing_trim(E'\u00a0\u00a0\u00a0'), '', 'listing_trim strips NBSP');
select is(listing_trim(E'\u3000\ufeff\u2028\u2029\u202f\u205f\u1680\u2000\u200a\t\n\v\f\r  x y \u00a0\u2003'), 'x y',
  'listing_trim strips Unicode whitespace at both ends and keeps the inside');
select is(listing_trim(E'\u0085a\u0085'), E'\u0085a\u0085', 'listing_trim leaves U+0085 alone, like JavaScript');
select is(listing_trim(null), null, 'listing_trim of null is null');
select is(listing_parse_timestamptz('2026-12-05T10:00:00-05:00'), '2026-12-05 15:00:00+00'::timestamptz, 'a normal offset parses');
select is(listing_parse_timestamptz('2026-12-05T10:00:00+15:59'), '2026-12-04 18:01:00+00'::timestamptz, 'the largest offset parses');
select is(listing_parse_timestamptz('2026-12-05T10:00:00+16:00'), null, 'an offset above 15:59 is null');
select is(listing_parse_timestamptz('2026-12-05T10:00:00+15:99'), null, 'invalid offset minutes are null');
select is(listing_parse_timestamptz('2026-12-05T10:00:00+9999'), null, 'a +9999 offset is null');

-- ── Validation ───────────────────────────────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');

select is(pg_temp.pub('[]'::jsonb) ->> 'code', 'validation', 'a non-object input is a validation error');
select is(pg_temp.pub(null::jsonb) ->> 'code', 'validation', 'a null input is a validation error');
select is(pg_temp.pub(pg_temp.input('{"organizerId":"abc"}')),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'organizerId and requestKey must be UUIDs'),
  'a malformed organizerId is a validation error, not an exception');
select is(pg_temp.pub(pg_temp.input('{"requestKey":"1234"}')) ->> 'message', 'organizerId and requestKey must be UUIDs',
  'a malformed requestKey is a validation error, not an exception');
select is(pg_temp.pub(pg_temp.input() - 'requestKey') ->> 'code', 'validation', 'a missing requestKey is a validation error');
select is(pg_temp.pub(pg_temp.input('{"organizerId":42}')) ->> 'code', 'validation', 'a numeric organizerId is a validation error');

select is(pg_temp.field_error(pg_temp.input('{"title":"   "}'), 'title'), 'Add a title.', 'a blank title is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('title', E'\u00a0\u00a0\u00a0')), 'title'), 'Add a title.',
  'a title of only NBSPs is rejected, like the client''s trim()');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('title', E'\u3000\ufeff\u2003')), 'title'), 'Add a title.',
  'a title of only other Unicode whitespace is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('description', E'\u00a0\u2028')), 'description'), 'Add a description.',
  'a description of only Unicode whitespace is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', E'\u00a0\u00a0', 'title', '')), 'listingUrl'), null,
  'a link of only NBSPs means no link');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('location', jsonb_build_object('venueId', null, 'streetAddress', E'\u00a0\u3000'))), 'location'),
  'Add a venue or address.', 'an address of only Unicode whitespace counts as missing');
select is(pg_temp.field_error(pg_temp.input('{"title":7}'), 'title'), 'Add a title.', 'a non-string title is rejected');
select is(pg_temp.field_error(pg_temp.input() - 'title', 'title'), 'Add a title.', 'a missing title is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('title', repeat('x', 121))), 'title'),
  'Keep the title to 120 characters or fewer.', 'a 121-character title is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('title', repeat('é', 121))), 'title'),
  'Keep the title to 120 characters or fewer.', 'title length counts characters, not bytes');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('title', ' ' || repeat('x', 120) || ' ', 'description', '')), 'title'),
  null, 'a 120-character title is accepted after trimming');

select is(pg_temp.field_error(pg_temp.input('{"description":""}'), 'description'), 'Add a description.',
  'a blank description is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('description', repeat('d', 1001))), 'description'),
  'Keep the description to 1,000 characters or fewer.', 'a 1001-character description is rejected');

select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"http://example.com"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'an http link is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://user:pw@example.com"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a link with userinfo is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://localhost"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a host without a dot is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://.example.com"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a host starting with a dot is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://example.com."}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a host ending with a dot is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://example.com:99999/x"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'an out-of-range port is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://example.com:abc"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a non-numeric port is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://exa mple.com"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a link with whitespace is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', 'https://example.com/' || repeat('a', 2040))), 'listingUrl'),
  'Use a full link that starts with https://', 'a link over 2048 characters is rejected');
select is(pg_temp.field_error(pg_temp.input('{"title":"","listingUrl":"HTTPS://Example.com:8443/path?q=1#top"}'), 'listingUrl'),
  null, 'a valid https link with a port, path and query is accepted');
select is(pg_temp.field_error(pg_temp.input('{"title":"","listingUrl":"   "}'), 'listingUrl'),
  null, 'a blank link means no link');

select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://exa<mple.com/"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with < is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://a^b|c.com/"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with ^ and | is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://evil.com\"x.com/"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with a quote is rejected');
select is(pg_temp.field_error(pg_temp.input('{"listingUrl":"https://exa%2Ecom/"}'), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with a percent escape is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', 'https://example' || chr(8238) || 'moc.evil.com/')), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with a bidi override (U+202E) is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', 'https://exam' || chr(128) || 'ple.com/')), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with a C1 control (U+0080) is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', 'https://exa' || chr(65308) || 'mple.com/')), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with a fullwidth less-than (U+FF1C) is rejected');
select is(pg_temp.field_error(pg_temp.input('{"title":"","listingUrl":"https://sub-domain.my_site.example.co.uk:8080/a"}'), 'listingUrl'),
  null, 'a normal host with hyphen, underscore and subdomains is accepted');
select is(pg_temp.field_error(pg_temp.input('{"title":"","listingUrl":"https://xn--mnchen-3ya.example.de/"}'), 'listingUrl'),
  null, 'a punycode host is accepted');
select is(pg_temp.field_error(pg_temp.input('{"title":"","listingUrl":"https://xn--r8jz45g.jp/"}'), 'listingUrl'),
  null, 'a punycode host for a non-Latin domain is accepted');
select is(pg_temp.field_error(pg_temp.input('{"title":"","listingUrl":"https://sub.example-site.co.uk:8443/a"}'), 'listingUrl'),
  null, 'a normal ASCII host with a port is accepted');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', 'https://münchen.de/')), 'listingUrl'),
  'Use a full link that starts with https://', 'a raw internationalized host (münchen.de) is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', 'https://例え.jp/')), 'listingUrl'),
  'Use a full link that starts with https://', 'a raw non-Latin host is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', 'https://google.com' || chr(8260) || 'login.evil.com/')), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with a fraction slash look-alike (U+2044) is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('listingUrl', 'https://exam' || chr(173) || 'ple.com/')), 'listingUrl'),
  'Use a full link that starts with https://', 'a host with a soft hyphen (U+00AD) is rejected');

select is(pg_temp.field_error(pg_temp.input() - 'location', 'location'), 'Add a venue or address.',
  'a missing location is rejected');
select is(pg_temp.field_error(pg_temp.input('{"location":{"venueId":null,"streetAddress":null}}'), 'location'),
  'Add a venue or address.', 'a location with neither a venue nor an address is rejected');
select is(pg_temp.field_error(pg_temp.input('{"location":{"venueId":null,"streetAddress":"   "}}'), 'location'),
  'Add a venue or address.', 'a blank address counts as missing');
select is(pg_temp.field_error(pg_temp.input('{"location":{"venueId":"c0000000-0000-4000-8000-000000000006","streetAddress":"1 Main St"}}'), 'location'),
  'Choose a venue from the list or type an address.', 'giving both a venue and an address is rejected');
select is(pg_temp.field_error(pg_temp.input('{"location":{"venueId":"c0000000-0000-4000-8000-0000000000ff","streetAddress":null}}'), 'location'),
  'Choose a venue from the list or type an address.', 'an unknown venue is rejected');
select is(pg_temp.field_error(pg_temp.input('{"location":{"venueId":"not-a-uuid","streetAddress":null}}'), 'location'),
  'Choose a venue from the list or type an address.', 'a malformed venue id is rejected, not an exception');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('location',
    jsonb_build_object('venueId', null, 'streetAddress', repeat('a', 301)))), 'location'),
  'Keep the address to 300 characters or fewer.', 'a 301-character address is rejected');

select is(pg_temp.field_error(pg_temp.input('{"categoryIds":[]}'), 'categoryIds'), 'Choose at least one category.',
  'an empty category list is rejected');
select is(pg_temp.field_error(pg_temp.input() - 'categoryIds', 'categoryIds'), 'Choose at least one category.',
  'a missing category list is rejected');
select is(pg_temp.field_error(pg_temp.input('{"categoryIds":["d0000000-0000-4000-8000-000000000001"]}'), 'categoryIds'),
  'Choose from the listed categories.', 'a category that is not listing-selectable is rejected');
select is(pg_temp.field_error(pg_temp.input('{"categoryIds":["d0000000-0000-4000-8000-000000000005","d0000000-0000-4000-8000-0000000000ff"]}'), 'categoryIds'),
  'Choose from the listed categories.', 'an unknown category is rejected');
select is(pg_temp.field_error(pg_temp.input('{"categoryIds":["nope"]}'), 'categoryIds'),
  'Choose from the listed categories.', 'a malformed category id is rejected, not an exception');
select is(pg_temp.field_error(pg_temp.input('{"categoryIds":[7]}'), 'categoryIds'),
  'Choose from the listed categories.', 'a non-string category id is rejected');

select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('startsAt', pg_temp.iso(interval '-1 hour'))), 'startsAt'),
  'That start time has passed. Choose a time in the future.', 'a start in the past is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('startsAt', pg_temp.iso(interval '401 days'))), 'startsAt'),
  'Choose a start within the next year.', 'a start more than 400 days away is rejected');
select is(pg_temp.field_error(pg_temp.input('{"startsAt":"2031-01-01T10:00:00"}'), 'startsAt'),
  'Choose a start date and time.', 'a start without an offset is rejected');
select is(pg_temp.field_error(pg_temp.input('{"startsAt":"tomorrow"}'), 'startsAt'),
  'Choose a start date and time.', 'an unparseable start is rejected');
select is(pg_temp.field_error(pg_temp.input('{"startsAt":"2027-13-45T10:00:00Z"}'), 'startsAt'),
  'Choose a start date and time.', 'an impossible date is rejected, not an exception');
select is(pg_temp.field_error(pg_temp.input('{"startsAt":"2026-12-05T10:00:00+16:00"}'), 'startsAt'),
  'Choose a start date and time.', 'an out-of-range start offset is a field error, not an exception');
select is(pg_temp.field_error(pg_temp.input('{"startsAt":"2026-12-05T10:00:00+15:99"}'), 'startsAt'),
  'Choose a start date and time.', 'invalid start offset minutes are a field error');
select is(pg_temp.field_error(pg_temp.input('{"startsAt":"2026-12-05T10:00:00+9999"}'), 'startsAt'),
  'Choose a start date and time.', 'a +9999 start offset is a field error');
select is(pg_temp.field_error(pg_temp.input() - 'startsAt', 'startsAt'),
  'Choose a start date and time.', 'a missing start is rejected');

select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('endsAt', pg_temp.iso(interval '3 days'))), 'endsAt'),
  'The end must be after the start.', 'an end equal to the start is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('endsAt', pg_temp.iso(interval '2 days'))), 'endsAt'),
  'The end must be after the start.', 'an end before the start is rejected');
select is(pg_temp.field_error(pg_temp.input(jsonb_build_object('endsAt', pg_temp.iso(interval '34 days'))), 'endsAt'),
  'Keep the event to 30 days or fewer.', 'an event longer than 30 days is rejected');
select is(pg_temp.field_error(pg_temp.input('{"endsAt":"2026-12-05T10:00:00-99:00"}'), 'endsAt'),
  'The end must be after the start.', 'an out-of-range end offset is a field error, not an exception');
select is(pg_temp.field_error(pg_temp.input('{"endsAt":"garbage"}'), 'endsAt'),
  'The end must be after the start.', 'an unparseable end is rejected');

select is(pg_temp.pub(pg_temp.input('{"timezone":"UTC"}')),
  jsonb_build_object('ok', false, 'code', 'validation', 'message', 'Only America/New_York is supported.'),
  'another time zone is rejected without a field key');
select is(pg_temp.pub(pg_temp.input('{"timezone":"UTC","title":""}')) -> 'fieldErrors' ->> 'title', 'Add a title.',
  'field errors are still reported next to a bad time zone');
select is(pg_temp.pub(pg_temp.input('{"title":""}')) ->> 'message', 'Some fields need changes.',
  'field errors come with the summary message');
select is((pg_temp.pub(pg_temp.input('{"title":"","description":""}')) -> 'fieldErrors') ?& array['title', 'description'], true,
  'every invalid field is reported at once');

reset role;
select is((select count(*) from organizer_publications), 0::bigint, 'failed validation wrote no ledger rows');
select is((select count(*) from events where organizer_id = 'b0000000-0000-4000-8000-000000000099'), 0::bigint,
  'failed validation wrote no events');

-- ── Publishing: success, ledger, audit ───────────────────────────────────────

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');

select is(
  pg_temp.pub(pg_temp.input(jsonb_build_object(
    'requestKey', '74000000-0000-4000-8000-000000000001', 'title', ' Poetry Night ',
    'description', 'Open mic for poems.',
    'listingUrl', 'https://bookshop.example.test/poetry',
    'categoryIds', jsonb_build_array('d0000000-0000-4000-8000-000000000005', 'd0000000-0000-4000-8000-000000000002'),
    'startsAt', pg_temp.iso(interval '3 days'), 'endsAt', pg_temp.iso(interval '3 days 2 hours')))) ->> 'ok',
  'true', 'a venue-based event publishes');

reset role;
select is((select count(*) from events where id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')), 1::bigint,
  'the event was created');
select results_eq(
  $$select status, source_type, organizer_id, visibility, is_free, registration_type, source_url, timezone,
           title, primary_category_id, created_by, updated_by, external_id
    from events where id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')$$,
  $$values ('published'::text, 'amherst_connect'::text, 'b0000000-0000-4000-8000-000000000099'::uuid, 'public'::text,
            false, 'none'::text, 'https://bookshop.example.test/poetry'::text, 'America/New_York'::text,
            'Poetry Night'::text, 'd0000000-0000-4000-8000-000000000005'::uuid,
            'a0000000-0000-4000-8000-000000000007'::uuid, 'a0000000-0000-4000-8000-000000000007'::uuid, null::text)$$,
  'the event is published, public, organizer-owned and attributed to the caller'
);
select results_eq(
  $$select category_id from event_categories where event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')
    order by category_id$$,
  $$values ('d0000000-0000-4000-8000-000000000002'::uuid), ('d0000000-0000-4000-8000-000000000005'::uuid)$$,
  'every chosen category is attached (the first one is primary)'
);
select results_eq(
  $$select venue_id, location_name, status, location_type, ends_at - starts_at
    from event_occurrences where event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')$$,
  $$values ('c0000000-0000-4000-8000-000000000006'::uuid, null::text, 'scheduled'::text, 'physical'::text, interval '2 hours')$$,
  'one scheduled physical occurrence uses the chosen venue'
);
select results_eq(
  $$select organizer_id, listing_type, published_by, week_start, counts_toward_cap, released_at, deal_id
    from organizer_publications where request_key = '74000000-0000-4000-8000-000000000001'$$,
  $$values ('b0000000-0000-4000-8000-000000000099'::uuid, 'event'::text, 'a0000000-0000-4000-8000-000000000007'::uuid,
            publication_week_start(now()), true, null::timestamptz, null::uuid)$$,
  'the ledger row records the organizer, the week and the publisher'
);
select is((select count(*) from audit_log where action = 'listing_published'
    and event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')), 1::bigint,
  'publishing writes exactly one listing_published audit row');
select is((select count(*) from audit_log where action like 'event\_%'
    and event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')), 0::bigint,
  'the generic event_insert audit row is suppressed');
select results_eq(
  $$select actor_profile_id, organizer_id, details ->> 'listingType', details ->> 'requestKey', details ->> 'title',
           (details ->> 'weekStart')::timestamptz
    from audit_log where action = 'listing_published'
      and event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')$$,
  $$values ('a0000000-0000-4000-8000-000000000007'::uuid, 'b0000000-0000-4000-8000-000000000099'::uuid, 'event'::text,
            '74000000-0000-4000-8000-000000000001'::text, 'Poetry Night'::text, publication_week_start(now()))$$,
  'the audit row carries the listing details'
);
select is(current_setting('amherst.listing_rpc', true), 'off', 'the audit-suppression flag is reset after publishing');

-- A direct event update still audits through the generic trigger.
update events set description = 'Open mic for poems and songs.'
where id = pg_temp.event_of('74000000-0000-4000-8000-000000000001');
select is((select count(*) from audit_log where action = 'event_update'
    and event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')), 1::bigint,
  'updates outside the RPC still write event_update');
update events set description = 'Open mic for poems.'
where id = pg_temp.event_of('74000000-0000-4000-8000-000000000001');

-- Visible to a student everywhere organizer events should appear.
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from event_feed_filtered(now(), p_search => 'Poetry Night')), 1::bigint,
  'a student sees the new event in the Home feed');
select is((select organizer_name from event_feed_filtered(now(), p_search => 'Poetry Night')), 'Sample Bookshop',
  'the feed shows the organizer name');
select is((select count(*) from event_details(pg_temp.event_of('74000000-0000-4000-8000-000000000001'), now())), 1::bigint,
  'a student can open Event Details');
select is((select count(*) from event_feed_organizations(now()) where name = 'Sample Bookshop'), 1::bigint,
  'the organizer appears in the organizer filter list');
select is((select count(*) from map_occurrences_in_bounds(42.37, -72.55, 42.40, -72.50, now(), now() + interval '10 days')
          where event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')), 1::bigint,
  'a venue-based event appears on the Map');

-- Organizers have no direct write path on events at all (Task 2.2).
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select throws_ok(
  format($q$update events set title = 'Directly edited' where id = %L$q$,
    pg_temp.event_of('74000000-0000-4000-8000-000000000001')),
  '42501', null, 'an organizer cannot directly update a published event');
select is((select title from events where id = pg_temp.event_of('74000000-0000-4000-8000-000000000001')), 'Poetry Night',
  'the published title is unchanged after the attempted direct update');
select throws_ok(
  format($q$update events set description = 'Directly unpublished' where id = %L$q$,
    pg_temp.event_of('74000000-0000-4000-8000-000000000001')),
  '42501', null, 'an organizer cannot directly edit the description of a published event either');

-- Replay, validation does not burn the key, street address, cap.
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-000000000001', 'title', 'Different title'))),
  jsonb_build_object('ok', true, 'listingId', pg_temp.event_of('74000000-0000-4000-8000-000000000001'), 'remainingThisWeek', 2),
  'replaying a request key returns the original listing without using another slot'
);
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-000000000001'))) ->> 'ok', 'true',
  'replaying again is still ok');
reset role;
select is((select count(*) from organizer_publications where request_key = '74000000-0000-4000-8000-000000000001'), 1::bigint,
  'a replay adds no ledger row');
select is((select count(*) from events where title = 'Different title'), 0::bigint, 'a replay creates no event');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-000000000002', 'title', ''))) ->> 'code',
  'validation', 'a failed attempt reports validation');
reset role;
select is((select count(*) from organizer_publications where request_key = '74000000-0000-4000-8000-000000000002'), 0::bigint,
  'a failed attempt does not burn its request key');
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  pg_temp.pub(pg_temp.input(jsonb_build_object(
    'requestKey', '74000000-0000-4000-8000-000000000002', 'title', 'Street Fair',
    'location', jsonb_build_object('venueId', null, 'streetAddress', '  12 Main Street  '),
    'categoryIds', jsonb_build_array('d0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000002'),
    'startsAt', pg_temp.iso(interval '4 days')))) ->> 'remainingThisWeek',
  '1', 'the same key then succeeds with a street address');
reset role;
select results_eq(
  $$select venue_id, location_name from event_occurrences where event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000002')$$,
  $$values (null::uuid, '12 Main Street'::text)$$,
  'a typed address is stored (trimmed) as location_name with no venue'
);
select is((select count(*) from event_categories where event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000002')), 1::bigint,
  'duplicate category ids are stored once');
select is((select primary_category_id from events where id = pg_temp.event_of('74000000-0000-4000-8000-000000000002')),
  'd0000000-0000-4000-8000-000000000002'::uuid, 'the first category is the primary one');

set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(
  pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-000000000003', 'title', 'Book Club',
    'startsAt', pg_temp.iso(interval '5 days')))),
  jsonb_build_object('ok', true, 'listingId', pg_temp.event_of('74000000-0000-4000-8000-000000000003'), 'remainingThisWeek', 0),
  'the third listing uses the last slot');
select is(
  pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-000000000004', 'title', 'One too many',
    'startsAt', pg_temp.iso(interval '6 days')))),
  jsonb_build_object('ok', false, 'code', 'weekly_cap_reached', 'message', 'This organizer has used all its listings for this week.'),
  'the fourth listing in a week is refused');
select is(organizer_publishing_context('b0000000-0000-4000-8000-000000000099') ->> 'blockedCode', 'weekly_cap_reached',
  'the context reports weekly_cap_reached once the cap is used');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-000000000001'))) ->> 'ok', 'true',
  'a replay still works after the cap is reached');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-000000000001'))) ->> 'remainingThisWeek',
  '0', 'a replay reports the fresh remaining count');
select is(pg_temp.field_error(pg_temp.input('{"title":""}'), 'title'), 'Add a title.',
  'validation is reported before the cap');

-- ── Ledger reads, replay authorization, other-week and released rows ─────────

select is((select count(*) from organizer_publications), 3::bigint, 'a member reads their organizer''s ledger rows');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000001');
select is((select count(*) from organizer_publications), 0::bigint, 'a student cannot read ledger rows');
select pg_temp.as_user('72000000-0000-4000-8000-00000000000f');
select is((select count(*) from organizer_publications where organizer_id = 'b0000000-0000-4000-8000-000000000099'), 0::bigint,
  'a member of another organizer cannot read this organizer''s ledger rows');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select is((select count(*) from organizer_publications), 3::bigint, 'a reviewer reads all ledger rows');
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select throws_ok($$insert into organizer_publications (organizer_id, request_key, listing_type, week_start)
    values ('b0000000-0000-4000-8000-000000000099', gen_random_uuid(), 'event', now())$$,
  '42501', null, 'clients cannot insert ledger rows');
select throws_ok($$update organizer_publications set counts_toward_cap = false, released_at = now()$$,
  '42501', null, 'clients cannot update ledger rows');
select throws_ok($$delete from organizer_publications$$, '42501', null, 'clients cannot delete ledger rows');
select ok((select count(*) from app_config) >= 2, 'clients can read app_config');
select throws_ok($$insert into app_config (key, value) values ('hello', '1')$$, '42501', null, 'clients cannot insert app_config');
select throws_ok($$update app_config set value = 'false'$$, '42501', null, 'clients cannot update app_config');
select throws_ok($$delete from app_config$$, '42501', null, 'clients cannot delete app_config');

-- Authorization runs before replay: a revoked member replaying gets the error.
reset role;
update organizer_memberships set revoked_at = now()
where organizer_id = 'b0000000-0000-4000-8000-000000000099' and profile_id = 'a0000000-0000-4000-8000-000000000007';
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.code(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-000000000001'))), 'not_member',
  'a revoked member replaying a request key gets not_member');
reset role;
update organizer_memberships set revoked_at = null
where organizer_id = 'b0000000-0000-4000-8000-000000000099' and profile_id = 'a0000000-0000-4000-8000-000000000007';

-- An unrelated deal-type key cannot be replayed as an event.
insert into deals (id, organizer_id, title, description, category_id, street_address, valid_from, valid_until, terms)
values ('74000000-0000-4000-8000-0000000000d2', 'b0000000-0000-4000-8000-000000000099', 'Old deal', 'Fixture',
  'd0000000-0000-4000-8000-000000000005', '1 Main Street', now() - interval '14 days', now() + interval '14 days', 'Fixture');
insert into organizer_publications (organizer_id, request_key, listing_type, deal_id, week_start, counts_toward_cap, released_at)
values ('b0000000-0000-4000-8000-000000000099', '74000000-0000-4000-8000-0000000000d1', 'deal',
  '74000000-0000-4000-8000-0000000000d2', publication_week_start(now() - interval '14 days'), true, null);
set local role authenticated;
select pg_temp.as_user('a0000000-0000-4000-8000-000000000007');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('requestKey', '74000000-0000-4000-8000-0000000000d1'))) ->> 'message',
  'requestKey was already used for a different listing', 'a deal request key cannot be replayed as an event');

-- Default cap (no settings row), previous-week rows, released rows.
reset role;
insert into organizer_publications (organizer_id, request_key, listing_type, week_start, counts_toward_cap, released_at)
select '73000000-0000-4000-8000-000000000002', gen_random_uuid(), 'event',
  publication_week_start(now() - interval '7 days'), true, null
from generate_series(1, 3);
insert into organizer_publications (organizer_id, request_key, listing_type, week_start, counts_toward_cap, released_at)
values ('73000000-0000-4000-8000-000000000002', gen_random_uuid(), 'event', publication_week_start(now()), false, now());
set local role authenticated;
select pg_temp.as_user('72000000-0000-4000-8000-00000000000f');
select is((organizer_publishing_context('73000000-0000-4000-8000-000000000002') ->> 'remainingThisWeek')::integer, 3,
  'rows from a previous week and released rows do not count toward the cap');
select is(
  pg_temp.pub(pg_temp.input(jsonb_build_object('organizerId', '73000000-0000-4000-8000-000000000002',
    'requestKey', '74000000-0000-4000-8000-0000000000a1', 'title', 'Default cap listing'))) ->> 'remainingThisWeek',
  '2', 'an organizer without settings publishes under the default cap');
reset role;
update app_config set value = '1' where key = 'default_weekly_cap';
set local role authenticated;
select pg_temp.as_user('72000000-0000-4000-8000-00000000000f');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('organizerId', '73000000-0000-4000-8000-000000000002',
    'requestKey', '74000000-0000-4000-8000-0000000000a2', 'title', 'Default cap listing 2'))) ->> 'code',
  'weekly_cap_reached', 'lowering the default cap applies to organizers without settings');
reset role;
update app_config set value = '3' where key = 'default_weekly_cap';

-- A cap of 0 pauses posting.
set local role authenticated;
select pg_temp.as_user('72000000-0000-4000-8000-00000000000f');
select is(pg_temp.pub(pg_temp.input(jsonb_build_object('organizerId', '73000000-0000-4000-8000-000000000001',
    'requestKey', '74000000-0000-4000-8000-0000000000b1'))),
  jsonb_build_object('ok', false, 'code', 'weekly_cap_reached', 'message', 'Posting is paused for this organizer.'),
  'a cap of 0 refuses every listing');

-- ── Reviewer removal ─────────────────────────────────────────────────────────

select pg_temp.as_user('a0000000-0000-4000-8000-000000000008');
select lives_ok($$select remove_organizer_event(pg_temp.event_of('74000000-0000-4000-8000-000000000003'))$$,
  'a reviewer can still remove an organizer event');
reset role;
select is((select count(*) from audit_log where action = 'listing_removed'
    and event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000003')), 1::bigint,
  'removal writes listing_removed (2.3 replaced the generic event_update row)');
select is((select count(*) from organizer_publications where event_id = pg_temp.event_of('74000000-0000-4000-8000-000000000003')
    and counts_toward_cap), 1::bigint, 'removal does not give the slot back');

select * from finish();
rollback;
