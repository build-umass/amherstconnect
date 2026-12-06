begin;

-- Task 2.1: organizer event publishing foundation and the weekly ledger.
--
-- Builds on 202611170001 (organizer permissions) and 202611220001/0002
-- (applications, decisions, publishing settings). This migration adds:
--   * the eight approved listing categories, marked listing-selectable;
--   * read helpers for the New listing form (categories, venue search);
--   * app_config, a small server-owned switchboard (kill switch, default cap);
--   * organizer_publications, the ledger that backs the weekly cap and makes
--     publishing idempotent per (organizer, request key);
--   * organizer_publishing_context and publish_organizer_event.
--
-- Published listings are written only through publish_organizer_event, a
-- SECURITY DEFINER function that checks everything first and then writes the
-- event, its categories, its occurrence, the ledger row and the audit row in
-- one transaction. Organizers can still create and edit DRAFT events through
-- the legacy AC-101 path (section 9 narrows organizer_event_update to drafts);
-- Task 2.2 removes direct writes entirely and adds update_organizer_event. Expected failures are RETURNED as {"ok":false,...} JSON
-- shaped like the mobile app's PublishResult; only unexpected errors raise.
--
-- Field mapping: listingUrl -> events.source_url (Event Details already shows
-- source_url as the official link); a typed streetAddress ->
-- event_occurrences.location_name (venue_id null). A typed address has no
-- coordinates, so the listing stays off the Map until an admin sets
-- event_occurrences.coordinates; a chosen venue uses the venue's coordinates.

-- ── 1. Listing categories ───────────────────────────────────────────────────

alter table public.categories
  add column listing_selectable boolean not null default false;

-- Hosted databases may already hold some of these slugs or names under other
-- ids, so every insert is guarded on id, slug and name.
insert into public.categories (id, name, slug, description)
select v.id, v.name, v.slug, v.description
from (values
  ('f444f2aa-461f-4e0b-8c6f-6395ee98993b'::uuid, 'Talks & Lectures', 'talks-lectures',
    'Lectures, panels and guest speakers.'),
  ('30bd3ddd-3100-4757-82a4-aa94068a8f41'::uuid, 'Workshops & Classes', 'workshops-classes',
    'Hands-on workshops, classes and skill-building sessions.'),
  ('d0000000-0000-4000-8000-000000000002'::uuid, 'Arts & Culture', 'arts-culture',
    'Exhibitions, theater, film and literature.'),
  ('d0000000-0000-4000-8000-000000000003'::uuid, 'Sports & Recreation', 'sports-recreation',
    'Games, runs and outdoor activities.'),
  ('a137e470-0b1a-4ce0-8c04-f7832f436f7b'::uuid, 'Career & Networking', 'career-networking',
    'Professional development, job fairs and networking.'),
  ('2f7aee1e-9cd3-4045-8f57-7701be5e58fc'::uuid, 'Health & Wellness', 'health-wellness',
    'Fitness, mindfulness and health.'),
  ('b7ceced3-2cab-4b90-8473-f939a96d8031'::uuid, 'Social & Community', 'social-community',
    'Neighborhood gatherings, meetups and volunteering.'),
  ('d0000000-0000-4000-8000-000000000005'::uuid, 'Food & Drink', 'food-drink',
    'Markets, tastings and community meals.')
) as v(id, name, slug, description)
where not exists (
  select 1 from public.categories c
  where c.id = v.id or c.slug = v.slug or lower(c.name) = lower(v.name)
);

-- Mark selectable on the same three keys the insert guards on, so a hosted
-- row that already holds an approved name under another slug (or an approved
-- id under another name) is picked up too.
update public.categories
set listing_selectable = true
where id in (
  'f444f2aa-461f-4e0b-8c6f-6395ee98993b', '30bd3ddd-3100-4757-82a4-aa94068a8f41',
  'd0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000003',
  'a137e470-0b1a-4ce0-8c04-f7832f436f7b', '2f7aee1e-9cd3-4045-8f57-7701be5e58fc',
  'b7ceced3-2cab-4b90-8473-f939a96d8031', 'd0000000-0000-4000-8000-000000000005'
)
or slug in (
  'talks-lectures', 'workshops-classes', 'arts-culture', 'sports-recreation',
  'career-networking', 'health-wellness', 'social-community', 'food-drink'
)
or lower(name) in (
  'talks & lectures', 'workshops & classes', 'arts & culture', 'sports & recreation',
  'career & networking', 'health & wellness', 'social & community', 'food & drink'
);

-- The categories an organizer can pick in the New listing form. Invoker
-- rights: authenticated users already read every category.
create function public.listing_categories()
returns table (id uuid, name text, slug text)
language sql
stable
set search_path = ''
as $$
  select c.id, c.name, c.slug
  from public.categories c
  where c.listing_selectable
  order by c.name, c.id
$$;

revoke all on function public.listing_categories() from public, anon, authenticated;
grant execute on function public.listing_categories() to authenticated;

-- ── 2. Venue search ─────────────────────────────────────────────────────────

-- Type-ahead for the venue picker. Matches the name or first address line
-- anywhere in the text; LIKE wildcards in the query are matched literally.
create function public.search_listing_venues(p_query text, p_limit integer default 10)
returns table (id uuid, name text, address_line_1 text)
language sql
stable
set search_path = ''
as $$
  with q as (
    select replace(replace(replace(
      left(btrim(coalesce(p_query, '')), 100), '\', '\\'), '%', '\%'), '_', '\_') as escaped
  )
  select v.id, v.name, v.address_line_1
  from public.venues v
  cross join q
  where q.escaped <> ''
    and (v.name ilike '%' || q.escaped || '%' or v.address_line_1 ilike '%' || q.escaped || '%')
  order by (v.name ilike q.escaped || '%') desc, v.name, v.id
  limit least(greatest(coalesce(p_limit, 10), 1), 25)
$$;

revoke all on function public.search_listing_venues(text, integer) from public, anon, authenticated;
grant execute on function public.search_listing_venues(text, integer) to authenticated;

-- ── 3. app_config ───────────────────────────────────────────────────────────

-- Server-owned settings. Clients can read them; only trusted backend code
-- writes (reviewer write operations arrive with Task 2.3).
create table public.app_config (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{1,62}$'),
  value jsonb not null,
  description text,
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz not null default now()
);

create trigger app_config_set_updated_at
before update on public.app_config
for each row execute function public.set_updated_at();

alter table public.app_config enable row level security;
revoke all on public.app_config from public, anon, authenticated;
grant select on public.app_config to authenticated;
grant select, insert, update, delete on public.app_config to service_role;

create policy app_config_authenticated_read on public.app_config
for select to authenticated
using (true);

insert into public.app_config (key, value, description) values
  ('organizer_content_enabled', 'true'::jsonb,
    'Kill switch: false hides all organizer content and blocks publishing.'),
  ('default_weekly_cap', '3'::jsonb,
    'Weekly listing cap for organizers without a publishing settings row.');

-- Missing or non-boolean value means enabled, so a bad edit cannot silently
-- turn publishing off.
create function public.organizer_content_enabled()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select case when jsonb_typeof(c.value) = 'boolean' then (c.value #>> '{}')::boolean end
     from public.app_config c
     where c.key = 'organizer_content_enabled'),
    true
  )
$$;

-- Missing or non-numeric value falls back to 3; anything else is clamped to
-- the same 0..50 range as organizer_publishing_settings.weekly_cap.
create function public.default_weekly_cap()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select case when jsonb_typeof(c.value) = 'number'
       then least(greatest(floor((c.value #>> '{}')::numeric), 0), 50)::integer end
     from public.app_config c
     where c.key = 'default_weekly_cap'),
    3
  )
$$;

revoke all on function public.organizer_content_enabled() from public, anon, authenticated;
grant execute on function public.organizer_content_enabled() to authenticated;
revoke all on function public.default_weekly_cap() from public, anon, authenticated;
grant execute on function public.default_weekly_cap() to authenticated;

-- ── 4. Week helper ──────────────────────────────────────────────────────────

-- The weekly cap resets Monday 00:00 America/New_York wall-clock time. Doing
-- the truncation on local time keeps the boundary right across DST changes.
create function public.publication_week_start(p_at timestamptz default now())
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select date_trunc('week', p_at at time zone 'America/New_York') at time zone 'America/New_York'
$$;

revoke all on function public.publication_week_start(timestamptz) from public, anon, authenticated;
grant execute on function public.publication_week_start(timestamptz) to authenticated;

-- ── 5. Publication ledger ───────────────────────────────────────────────────

-- One row per published listing. It backs the weekly cap and makes publishing
-- idempotent: a retry with the same request key finds its row instead of
-- posting twice. Withdrawing in the same week (Task 2.2) sets released_at and
-- gives the slot back; removal and expiry never do.
create table public.organizer_publications (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null references public.organizers (id) on delete cascade,
  request_key uuid not null,
  listing_type text not null check (listing_type in ('event', 'deal')),
  event_id uuid references public.events (id) on delete set null,
  deal_id uuid, -- the foreign key to public.deals arrives with Task 2.3
  week_start timestamptz not null,
  published_at timestamptz not null default now(),
  published_by uuid references public.profiles (id) on delete set null,
  counts_toward_cap boolean not null default true,
  released_at timestamptz,
  created_at timestamptz not null default now(),
  unique (organizer_id, request_key),
  unique (event_id),
  unique (deal_id),
  check (listing_type <> 'event' or deal_id is null),
  check (listing_type <> 'deal' or event_id is null),
  check ((released_at is null) = counts_toward_cap)
);

create index organizer_publications_week_idx
  on public.organizer_publications (organizer_id, week_start)
  where counts_toward_cap;

alter table public.organizer_publications enable row level security;
revoke all on public.organizer_publications from public, anon, authenticated;
grant select on public.organizer_publications to authenticated;
grant select, insert, update, delete on public.organizer_publications to service_role;

-- Current members see their organizer's rows; reviewers see all.
create policy organizer_publications_read on public.organizer_publications
for select to authenticated
using (
  (select public.is_content_reviewer())
  or exists (
    select 1
    from public.organizer_memberships m
    where m.organizer_id = organizer_publications.organizer_id
      and m.profile_id = (select auth.uid())
      and m.revoked_at is null
  )
);

-- Internal helpers (not granted to clients).

create function public.organizer_weekly_cap(p_organizer_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select s.weekly_cap from public.organizer_publishing_settings s where s.organizer_id = p_organizer_id),
    public.default_weekly_cap()
  )
$$;

create function public.organizer_remaining_this_week(
  p_organizer_id uuid,
  p_at timestamptz default now()
)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(
    0,
    public.organizer_weekly_cap(p_organizer_id) - (
      select count(*)::integer
      from public.organizer_publications p
      where p.organizer_id = p_organizer_id
        and p.week_start = public.publication_week_start(p_at)
        and p.counts_toward_cap
    )
  )
$$;

-- Pure parsers shared by the validation below (and by the update and deal
-- functions that follow in Tasks 2.2 and 2.3). They never raise.

create function public.listing_parse_uuid(p_value text)
returns uuid
language sql
immutable
set search_path = ''
as $$
  select case
    when p_value ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then p_value::uuid
  end
$$;

-- Trims the same characters as JavaScript's String.prototype.trim() at both
-- ends (the app trims with it): tab, LF, VT, FF, CR, space, NBSP, U+1680,
-- U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF. (U+0085
-- is not stripped by JavaScript, so it is not stripped here either.)
create function public.listing_trim(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select regexp_replace(
    p_value,
    E'^[\\t\\n\\v\\f\\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\\t\\n\\v\\f\\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$',
    '',
    'g'
  )
$$;

-- ISO-8601 with an explicit offset or Z only; anything else is null. Offsets
-- are limited to +-15:59 (hours 00-15), and every data exception (class 22)
-- from the cast, including out-of-range offsets, returns null.
create function public.listing_parse_timestamptz(p_value text)
returns timestamptz
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_value is null
     or p_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]{1,9})?)?([Zz]|[+-](0[0-9]|1[0-5])(:?[0-5][0-9])?)$'
  then
    return null;
  end if;
  return p_value::timestamptz;
exception
  when data_exception then
    return null;
end;
$$;

-- https only, no whitespace or userinfo, a dotted ASCII host and an optional
-- numeric port. The host may only contain the ASCII characters A-Z, a-z, 0-9,
-- '.', '_', '~' and '-'. Anything else is rejected: non-ASCII characters
-- (including look-alikes such as U+2044, invisible or bidi characters and
-- fullwidth punctuation), quotes, '<', '!' and percent escapes. International
-- domain names must arrive as punycode (xn--...); the app converts them with
-- the standard URL parser (new URL(link).href) before sending. The server also
-- rejects an empty port (https://example.com:/x), port 0 or more than five
-- port digits (:0, :000443), an empty host (https:///example.com/), an empty
-- userinfo (https://@example.com/), an empty host label (https://example..com/)
-- and whitespace such as U+0085 anywhere in the link.
create function public.listing_url_is_valid(p_url text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_authority text;
  v_parts text[];
  v_host text;
begin
  if p_url is null or char_length(p_url) > 2048
     or p_url ~ '[[:space:]]' or p_url !~* '^https://' then
    return false;
  end if;
  v_authority := (regexp_match(p_url, '^https://([^/?#]*)', 'i'))[1];
  if v_authority is null or v_authority = '' or position('@' in v_authority) > 0 then
    return false;
  end if;
  -- Host: ASCII letters, digits, '.', '_', '~' and '-' only (explicit ranges,
  -- so no locale-dependent character class can let a non-ASCII letter in).
  v_parts := regexp_match(v_authority, '^([A-Za-z0-9._~-]+)(?::([0-9]{1,5}))?$');
  if v_parts is null then
    return false;
  end if;
  v_host := v_parts[1];
  if position('.' in v_host) = 0 or v_host like '.%' or v_host like '%.' or v_host like '%..%' then
    return false;
  end if;
  if v_parts[2] is not null and v_parts[2]::integer not between 1 and 65535 then
    return false;
  end if;
  return true;
end;
$$;

revoke all on function public.organizer_weekly_cap(uuid) from public, anon, authenticated;
revoke all on function public.organizer_remaining_this_week(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.listing_parse_uuid(text) from public, anon, authenticated;
revoke all on function public.listing_parse_timestamptz(text) from public, anon, authenticated;
revoke all on function public.listing_url_is_valid(text) from public, anon, authenticated;
revoke all on function public.listing_trim(text) from public, anon, authenticated;

-- ── 6. Audit ────────────────────────────────────────────────────────────────

-- publish_organizer_event writes its own richer 'listing_published' audit row,
-- so the generic event trigger stays quiet while it runs. The function sets a
-- transaction-local flag around its writes; every other path (reviewer
-- removal, direct updates) still records event_insert / event_update.
create or replace function public.record_organizer_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'events' then
    if current_setting('amherst.listing_rpc', true) = 'on' then
      return new;
    end if;
    if new.organizer_id is not null and new.source_type = 'amherst_connect' then
      insert into public.audit_log(actor_profile_id,action,organizer_id,event_id)
      values (auth.uid(),'event_' || lower(tg_op),new.organizer_id,new.id);
    end if;
  elsif tg_table_name = 'organizer_applications' then
    insert into public.audit_log(actor_profile_id,action,organizer_id,organizer_application_id)
    values (auth.uid(),'application_' || new.status,new.approved_organizer_id,new.id);
  else
    insert into public.audit_log(actor_profile_id,action,organizer_id)
    values (auth.uid(),'organizer_revoked',new.id);
  end if;
  return new;
end;
$$;

-- ── 7. Publishing context ───────────────────────────────────────────────────

-- What the New listing screen needs before it renders: the cap, the slots
-- left this week, and why posting is off (blockedCode) when it is. Members
-- only; the app has no error union here, so a stranger gets 42501 'not_member'.
create function public.organizer_publishing_context(p_organizer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_organizer public.organizers%rowtype;
  v_cap integer;
  v_remaining integer;
  v_blocked text;
begin
  if v_uid is null or not exists (
    select 1
    from public.organizer_memberships m
    where m.organizer_id = p_organizer_id
      and m.profile_id = v_uid
      and m.revoked_at is null
  ) then
    raise exception 'not_member' using errcode = '42501';
  end if;

  select * into v_organizer from public.organizers o where o.id = p_organizer_id;
  v_cap := public.organizer_weekly_cap(p_organizer_id);
  v_remaining := public.organizer_remaining_this_week(p_organizer_id);

  v_blocked := case
    when not public.organizer_content_enabled() then 'organizer_content_disabled'
    when v_organizer.posting_revoked_at is not null then 'posting_revoked'
    when v_organizer.source_type <> 'amherst_connect' or not v_organizer.active
      or v_organizer.approved_at is null or not public.can_manage_organizer(p_organizer_id)
      then 'not_member'
    when v_remaining <= 0 then 'weekly_cap_reached'
  end;

  return jsonb_build_object(
    'organizerId', v_organizer.id,
    'organizerName', v_organizer.name,
    'weeklyCap', v_cap,
    'remainingThisWeek', case when v_blocked is null then v_remaining else 0 end,
    'blockedCode', v_blocked
  );
end;
$$;

revoke all on function public.organizer_publishing_context(uuid) from public, anon, authenticated;
grant execute on function public.organizer_publishing_context(uuid) to authenticated;

-- ── 8. Publish an event ─────────────────────────────────────────────────────

-- p_input keys are the app's PublishEventInput (camelCase):
--   organizerId, requestKey, title, description, listingUrl,
--   location {venueId | streetAddress}, categoryIds[], startsAt, endsAt,
--   timezone.
-- Returns {"ok":true,"listingId":uuid,"remainingThisWeek":int} or
-- {"ok":false,"code":text,"message":text,"fieldErrors":{field:text}}
-- (fieldErrors only when there are some). Everything is checked before any
-- write, so a failed call leaves no trace and does not use up its request key.
create function public.publish_organizer_event(p_input jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_organizer_id uuid;
  v_request_key uuid;
  v_organizer public.organizers%rowtype;
  v_ledger public.organizer_publications%rowtype;
  v_errors jsonb := '{}'::jsonb;
  v_raw jsonb;
  v_title text;
  v_description text;
  v_url text;
  v_venue_id uuid;
  v_address text;
  v_has_venue boolean := false;
  v_has_address boolean := false;
  v_category_ids uuid[] := array[]::uuid[];
  v_bad_category boolean := false;
  v_starts timestamptz;
  v_ends timestamptz;
  v_cap integer;
  v_remaining integer;
  v_week_start timestamptz := public.publication_week_start();
  v_event_id uuid;
begin
  -- The advisory lock below only serializes the weekly-cap check under READ
  -- COMMITTED, where each statement sees the previous publisher's committed
  -- ledger row. Under REPEATABLE READ or SERIALIZABLE the snapshot could
  -- predate it, so refuse instead of silently allowing a cap overrun.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'publish_organizer_event requires READ COMMITTED isolation'
      using errcode = '25001';
  end if;

  if p_input is null or jsonb_typeof(p_input) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Send the listing as a JSON object.');
  end if;

  v_organizer_id := public.listing_parse_uuid(p_input ->> 'organizerId');
  v_request_key := public.listing_parse_uuid(p_input ->> 'requestKey');
  if v_organizer_id is null or v_request_key is null then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'organizerId and requestKey must be UUIDs');
  end if;

  if v_uid is null then
    return jsonb_build_object('ok', false, 'code', 'not_member',
      'message', 'Sign in to post.');
  end if;

  -- One publisher per organizer at a time: the cap check and the ledger
  -- insert below must not interleave with another publish.
  perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || v_organizer_id::text, 0));

  -- Authorization runs after the lock, so a revocation or kill-switch change
  -- that committed while this call waited is seen. It also takes FOR SHARE
  -- locks on the rows it reads (the kill switch, the organizer, then the
  -- membership), so one that starts now waits for this publish to commit:
  -- the decision holds through the writes below.
  perform 1 from public.app_config c where c.key = 'organizer_content_enabled' for share;
  if not public.organizer_content_enabled() then
    return jsonb_build_object('ok', false, 'code', 'organizer_content_disabled',
      'message', 'Posting is temporarily unavailable.');
  end if;

  select * into v_organizer from public.organizers o where o.id = v_organizer_id for share;

  -- Authorization never looks at profiles.role (users can set it themselves).
  perform 1
  from public.organizer_memberships m
  where m.organizer_id = v_organizer_id
    and m.profile_id = v_uid
    and m.revoked_at is null
  for share;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_member',
      'message', 'You are not a member of this organizer.');
  end if;

  if v_organizer.posting_revoked_at is not null then
    return jsonb_build_object('ok', false, 'code', 'posting_revoked',
      'message', 'Posting access for this organizer has been revoked.');
  end if;
  if v_organizer.source_type <> 'amherst_connect' or not v_organizer.active
     or v_organizer.approved_at is null or not public.can_manage_organizer(v_organizer_id) then
    return jsonb_build_object('ok', false, 'code', 'not_member',
      'message', 'This organizer is not approved to post.');
  end if;

  -- Replay: a retry of an earlier call returns the original listing. This
  -- runs after authorization on purpose, so a revoked user still gets the error.
  select * into v_ledger
  from public.organizer_publications p
  where p.organizer_id = v_organizer_id and p.request_key = v_request_key;
  if found then
    if v_ledger.listing_type <> 'event' then
      return jsonb_build_object('ok', false, 'code', 'validation',
        'message', 'requestKey was already used for a different listing');
    end if;
    if v_ledger.event_id is null then
      return jsonb_build_object('ok', false, 'code', 'validation',
        'message', 'requestKey was already used for a listing that no longer exists');
    end if;
    return jsonb_build_object('ok', true, 'listingId', v_ledger.event_id,
      'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
  end if;

  -- Validation. Text is trimmed first; lengths count characters, not bytes.
  -- The first error per field wins.
  v_raw := p_input -> 'title';
  v_title := case when jsonb_typeof(v_raw) = 'string' then public.listing_trim(v_raw #>> '{}') end;
  if v_title is null or v_title = '' then
    v_errors := v_errors || jsonb_build_object('title', 'Add a title.');
  elsif char_length(v_title) > 120 then
    v_errors := v_errors || jsonb_build_object('title', 'Keep the title to 120 characters or fewer.');
  end if;

  v_raw := p_input -> 'description';
  v_description := case when jsonb_typeof(v_raw) = 'string' then public.listing_trim(v_raw #>> '{}') end;
  if v_description is null or v_description = '' then
    v_errors := v_errors || jsonb_build_object('description', 'Add a description.');
  elsif char_length(v_description) > 1000 then
    v_errors := v_errors || jsonb_build_object('description', 'Keep the description to 1,000 characters or fewer.');
  end if;

  v_raw := p_input -> 'listingUrl';
  if v_raw is null or jsonb_typeof(v_raw) = 'null' then
    v_url := null;
  elsif jsonb_typeof(v_raw) <> 'string' then
    v_errors := v_errors || jsonb_build_object('listingUrl', 'Use a full link that starts with https://');
  else
    v_url := nullif(public.listing_trim(v_raw #>> '{}'), '');
    if v_url is not null and not public.listing_url_is_valid(v_url) then
      v_errors := v_errors || jsonb_build_object('listingUrl', 'Use a full link that starts with https://');
    end if;
  end if;

  -- Exactly one of venueId / streetAddress; the unused one may be null or blank.
  v_raw := p_input -> 'location';
  if jsonb_typeof(v_raw) = 'object' then
    v_has_venue := coalesce(jsonb_typeof(v_raw -> 'venueId'), 'null') <> 'null'
      and coalesce(public.listing_trim(v_raw ->> 'venueId'), '') <> '';
    v_has_address := coalesce(jsonb_typeof(v_raw -> 'streetAddress'), 'null') <> 'null'
      and coalesce(public.listing_trim(v_raw ->> 'streetAddress'), '') <> '';
  end if;
  if v_has_venue and v_has_address then
    v_errors := v_errors || jsonb_build_object('location', 'Choose a venue from the list or type an address.');
  elsif v_has_venue then
    v_venue_id := public.listing_parse_uuid(public.listing_trim(v_raw ->> 'venueId'));
    if v_venue_id is null or not exists (select 1 from public.venues v where v.id = v_venue_id) then
      v_venue_id := null;
      v_errors := v_errors || jsonb_build_object('location', 'Choose a venue from the list or type an address.');
    end if;
  elsif v_has_address then
    if jsonb_typeof(v_raw -> 'streetAddress') <> 'string' then
      v_errors := v_errors || jsonb_build_object('location', 'Add a venue or address.');
    else
      v_address := public.listing_trim(v_raw ->> 'streetAddress');
      if char_length(v_address) > 300 then
        v_errors := v_errors || jsonb_build_object('location', 'Keep the address to 300 characters or fewer.');
      end if;
    end if;
  else
    v_errors := v_errors || jsonb_build_object('location', 'Add a venue or address.');
  end if;

  -- Categories: unique, in the order given; the first becomes the primary one.
  v_raw := p_input -> 'categoryIds';
  if jsonb_typeof(v_raw) is distinct from 'array' or jsonb_array_length(v_raw) = 0 then
    v_errors := v_errors || jsonb_build_object('categoryIds', 'Choose at least one category.');
  elsif jsonb_array_length(v_raw) > 50 then
    v_errors := v_errors || jsonb_build_object('categoryIds', 'Choose from the listed categories.');
  else
    select coalesce(array_agg(g.category_id order by g.first_position) filter (where g.category_id is not null), array[]::uuid[]),
           coalesce(bool_or(g.category_id is null), false)
    into v_category_ids, v_bad_category
    from (
      select e.category_id, min(e.ord) as first_position
      from (
        select case when jsonb_typeof(item.value) = 'string'
                 then public.listing_parse_uuid(item.value #>> '{}') end as category_id,
               item.ord
        from jsonb_array_elements(v_raw) with ordinality as item(value, ord)
      ) e
      group by e.category_id
    ) g;
    if v_bad_category
       or cardinality(v_category_ids) > 8
       or exists (
         select 1
         from unnest(v_category_ids) as chosen(id)
         where not exists (
           select 1 from public.categories c where c.id = chosen.id and c.listing_selectable
         )
       )
    then
      v_errors := v_errors || jsonb_build_object('categoryIds', 'Choose from the listed categories.');
    end if;
  end if;

  v_raw := p_input -> 'startsAt';
  v_starts := case when jsonb_typeof(v_raw) = 'string' then public.listing_parse_timestamptz(v_raw #>> '{}') end;
  if v_starts is null then
    v_errors := v_errors || jsonb_build_object('startsAt', 'Choose a start date and time.');
  elsif v_starts <= now() - interval '5 minutes' then
    v_errors := v_errors || jsonb_build_object('startsAt', 'That start time has passed. Choose a time in the future.');
  elsif v_starts >= now() + interval '400 days' then
    v_errors := v_errors || jsonb_build_object('startsAt', 'Choose a start within the next year.');
  end if;

  v_raw := p_input -> 'endsAt';
  if v_raw is not null and jsonb_typeof(v_raw) <> 'null' then
    v_ends := case when jsonb_typeof(v_raw) = 'string' then public.listing_parse_timestamptz(v_raw #>> '{}') end;
    if v_ends is null or (v_starts is not null and v_ends <= v_starts) then
      v_errors := v_errors || jsonb_build_object('endsAt', 'The end must be after the start.');
    elsif v_starts is not null and v_ends > v_starts + interval '30 days' then
      v_errors := v_errors || jsonb_build_object('endsAt', 'Keep the event to 30 days or fewer.');
    end if;
  end if;

  -- The app has no field for the zone, so a bad one is reported without a key.
  if (p_input ->> 'timezone') is distinct from 'America/New_York' and v_errors = '{}'::jsonb then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Only America/New_York is supported.');
  end if;

  if v_errors <> '{}'::jsonb then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Some fields need changes.', 'fieldErrors', v_errors);
  end if;

  -- Weekly cap (per organizer). Ledger rows of earlier weeks do not count.
  v_cap := public.organizer_weekly_cap(v_organizer_id);
  v_remaining := public.organizer_remaining_this_week(v_organizer_id);
  if v_remaining <= 0 then
    return jsonb_build_object('ok', false, 'code', 'weekly_cap_reached',
      'message', case when v_cap = 0 then 'Posting is paused for this organizer.'
        else 'This organizer has used all its listings for this week.' end);
  end if;

  -- Writes. The flag keeps the generic event trigger from adding a second
  -- audit row next to the 'listing_published' one below.
  perform set_config('amherst.listing_rpc', 'on', true);

  insert into public.events (
    organizer_id, title, description, primary_category_id, status, visibility,
    timezone, registration_type, is_free, source_type, source_url, created_by, updated_by
  ) values (
    v_organizer_id, v_title, v_description, v_category_ids[1], 'published', 'public',
    'America/New_York', 'none', false, 'amherst_connect', v_url, v_uid, v_uid
  )
  returning id into v_event_id;

  insert into public.event_categories (event_id, category_id)
  select v_event_id, chosen.id from unnest(v_category_ids) as chosen(id);

  insert into public.event_occurrences (
    event_id, venue_id, starts_at, ends_at, status, location_type, location_name
  ) values (
    v_event_id, v_venue_id, v_starts, v_ends, 'scheduled', 'physical', v_address
  );

  insert into public.organizer_publications (
    organizer_id, request_key, listing_type, event_id, week_start, published_by
  ) values (
    v_organizer_id, v_request_key, 'event', v_event_id, v_week_start, v_uid
  );

  insert into public.audit_log (actor_profile_id, action, organizer_id, event_id, details)
  values (
    v_uid, 'listing_published', v_organizer_id, v_event_id,
    jsonb_build_object(
      'listingType', 'event',
      'requestKey', v_request_key,
      'weekStart', v_week_start,
      'title', v_title
    )
  );

  perform set_config('amherst.listing_rpc', 'off', true);

  return jsonb_build_object('ok', true, 'listingId', v_event_id,
    'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
end;
$$;

revoke all on function public.publish_organizer_event(jsonb) from public, anon, authenticated;
grant execute on function public.publish_organizer_event(jsonb) to authenticated;

-- ── 9. Published events are no longer directly editable ────────────────────

-- The AC-101 policy let organizers UPDATE their published events straight
-- through PostgREST (column grants on title, description, ...), skipping the
-- RPC's validation and the kill switch. Narrow it to drafts: USING stops
-- updates to a published row and WITH CHECK stops an update from leaving
-- draft. Everything else in the predicate is unchanged. Task 2.2 replaces the
-- remaining direct draft writes with RPCs.
drop policy organizer_event_update on public.events;
create policy organizer_event_update on public.events for update to authenticated
using (source_type = 'amherst_connect' and status = 'draft' and public.can_manage_organizer(organizer_id))
with check (source_type = 'amherst_connect' and status = 'draft' and public.can_manage_organizer(organizer_id));

commit;
