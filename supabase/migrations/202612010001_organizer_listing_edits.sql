begin;

-- Task 2.2: edit, withdraw and list organizer listings; lock down direct writes.
--
-- Builds on 202611300001 (publishing foundation and ledger). This migration:
--   * adds the withdrawn / removed / expired lifecycle statuses to events;
--   * removes the AC-101 direct write path (column grants and policies), so
--     organizers write events only through the RPCs below. This supersedes the
--     note in 202611300001 that organizers can still create and edit drafts
--     directly: they cannot any more;
--   * moves the shared authorization and validation out of
--     publish_organizer_event into internal helpers, so publishing and editing
--     cannot drift apart;
--   * adds update_organizer_event, withdraw_organizer_listing and
--     list_my_organizer_listings.
--
-- Same conventions as 202611300001: SECURITY DEFINER, search_path '', expected
-- failures RETURNED as {"ok":false,...} shaped like the app's PublishResult,
-- everything checked before any write. Revoked organizers are read-only
-- (publish, update and withdraw all return posting_revoked). The kill switch
-- blocks publish and update but not withdraw.

-- ── 1. Lifecycle statuses ───────────────────────────────────────────────────

-- Every student read path (events_authenticated_read, the occurrence and
-- category parent policies, the feed, details, map and organizer-filter RPCs,
-- saved-event reminders) allows an explicit list of statuses, so the new
-- values are hidden from students without touching those policies. Localist
-- expiry (expire_past_events) still writes 'archived'.
alter table public.events drop constraint events_status_valid;
alter table public.events add constraint events_status_valid check (
  status in ('draft', 'published', 'cancelled', 'postponed', 'archived', 'withdrawn', 'removed', 'expired')
);

alter table public.events
  add column status_changed_at timestamptz,
  add column status_changed_by uuid references public.profiles (id) on delete set null,
  add column status_reason text,
  add constraint events_status_reason_valid check (
    status_reason is null or char_length(status_reason) between 1 and 1000
  );

-- ── 2. No direct organizer writes on events ─────────────────────────────────

-- AC-101 let organizers insert and update draft events straight through the
-- table API. Listings now live only behind the RPCs (validation, the weekly
-- cap, the kill switch and the audit trail), so both paths close. The read
-- policy organizer_event_read stays: members can read their own events.
revoke insert (organizer_id, title, description, primary_category_id, registration_type, registration_url, is_free)
  on public.events from authenticated;
revoke update (title, description, primary_category_id, registration_type, registration_url, is_free)
  on public.events from authenticated;
drop policy organizer_event_insert on public.events;
drop policy organizer_event_update on public.events;

-- ── 3. Shared internal helpers ──────────────────────────────────────────────

-- Null when the caller may act for the organizer, else the {"ok":false,...}
-- result to return. The checks and messages are those publish_organizer_event
-- has always used, in the same order. Authorization never looks at
-- profiles.role (users can set it themselves). Withdrawing passes false for
-- the kill switch so organizers can always take a listing down.
--
-- Call it only while holding the organizer's advisory lock, so a revocation
-- or kill-switch change that committed while the caller waited is seen. It
-- takes FOR SHARE locks on the rows it reads (the kill switch, the organizer,
-- then the membership), so one that starts afterwards waits for the caller's
-- transaction: the decision holds through the caller's writes. Volatile,
-- because row locks are not allowed in a stable function.
create function public.listing_authorize(p_organizer_id uuid, p_check_kill_switch boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_organizer public.organizers%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'code', 'not_member',
      'message', 'Sign in to post.');
  end if;

  if p_check_kill_switch then
    perform 1 from public.app_config c where c.key = 'organizer_content_enabled' for share;
    if not public.organizer_content_enabled() then
      return jsonb_build_object('ok', false, 'code', 'organizer_content_disabled',
        'message', 'Posting is temporarily unavailable.');
    end if;
  end if;

  select * into v_organizer from public.organizers o where o.id = p_organizer_id for share;

  perform 1
  from public.organizer_memberships m
  where m.organizer_id = p_organizer_id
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
     or v_organizer.approved_at is null or not public.can_manage_organizer(p_organizer_id) then
    return jsonb_build_object('ok', false, 'code', 'not_member',
      'message', 'This organizer is not approved to post.');
  end if;

  return null;
end;
$$;

-- Validates the event fields of a PublishEventInput (the same rules and
-- messages for publishing and editing) and returns
--   {"errors": {field: message}, "timezoneError": bool, "values": {...}}
-- where values holds the cleaned fields: trimmed text, de-duplicated category
-- ids in the order given, parsed instants. Values are only meaningful when
-- errors is empty. Text is trimmed first; lengths count characters. The first
-- error per field wins. It never raises and never writes.
--
-- Editing passes two instants of the stored occurrence. p_locked_starts_at is
-- set once the event has started: the start must then equal it (the future
-- and 400-day checks are skipped) and an end must still be in the future.
-- p_current_starts_at is the stored start: sending it back unchanged is
-- always accepted, even if it is in the past or inside the grace window.
create function public.listing_validate_event(
  p_input jsonb,
  p_locked_starts_at timestamptz default null,
  p_current_starts_at timestamptz default null
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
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
begin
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
  elsif p_locked_starts_at is not null then
    if v_starts <> p_locked_starts_at then
      v_errors := v_errors || jsonb_build_object('startsAt', 'This event has started, so its start time can''t change.');
    end if;
  elsif v_starts <= now() - interval '5 minutes' and v_starts is distinct from p_current_starts_at then
    v_errors := v_errors || jsonb_build_object('startsAt', 'That start time has passed. Choose a time in the future.');
  elsif v_starts >= now() + interval '400 days' then
    v_errors := v_errors || jsonb_build_object('startsAt', 'Choose a start within the next year.');
  end if;

  v_raw := p_input -> 'endsAt';
  if (v_raw is null or jsonb_typeof(v_raw) = 'null') and p_locked_starts_at is not null then
    -- Dropping the end of a started event would end it on the spot.
    v_errors := v_errors || jsonb_build_object('endsAt', 'An event that has started needs an end time in the future.');
  elsif v_raw is not null and jsonb_typeof(v_raw) <> 'null' then
    v_ends := case when jsonb_typeof(v_raw) = 'string' then public.listing_parse_timestamptz(v_raw #>> '{}') end;
    if v_ends is null or (v_starts is not null and v_ends <= v_starts) then
      v_errors := v_errors || jsonb_build_object('endsAt', 'The end must be after the start.');
    elsif v_starts is not null and v_ends > v_starts + interval '30 days' then
      v_errors := v_errors || jsonb_build_object('endsAt', 'Keep the event to 30 days or fewer.');
    elsif p_locked_starts_at is not null and v_ends <= now() then
      v_errors := v_errors || jsonb_build_object('endsAt', 'The end must be in the future.');
    end if;
  end if;

  return jsonb_build_object(
    'errors', v_errors,
    -- The app has no field for the zone, so the callers report a bad one
    -- without a key, and only when no field has an error.
    'timezoneError', (p_input ->> 'timezone') is distinct from 'America/New_York',
    'values', jsonb_build_object(
      'title', v_title,
      'description', v_description,
      'listingUrl', v_url,
      'venueId', v_venue_id,
      'streetAddress', v_address,
      'categoryIds', to_jsonb(v_category_ids),
      'startsAt', v_starts,
      'endsAt', v_ends
    )
  );
end;
$$;

revoke all on function public.listing_authorize(uuid, boolean) from public, anon, authenticated;
revoke all on function public.listing_validate_event(jsonb, timestamptz, timestamptz) from public, anon, authenticated;

-- ── 4. Publish an event (refactored onto the helpers) ───────────────────────

-- Behaviour is unchanged from 202611300001. The only difference in the data is
-- that event_categories.created_at now follows the order the categories were
-- sent in (one microsecond apart), so the order can be read back.
create or replace function public.publish_organizer_event(p_input jsonb)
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
  v_auth jsonb;
  v_ledger public.organizer_publications%rowtype;
  v_check jsonb;
  v_values jsonb;
  v_title text;
  v_description text;
  v_url text;
  v_venue_id uuid;
  v_address text;
  v_category_ids uuid[];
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

  -- One publisher per organizer at a time: the cap check and the ledger
  -- insert below must not interleave with another publish.
  perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || v_organizer_id::text, 0));

  -- Authorize under the lock: see listing_authorize.
  v_auth := public.listing_authorize(v_organizer_id, true);
  if v_auth is not null then
    return v_auth;
  end if;

  -- Replay: a retry of an earlier call returns the original listing, even if
  -- it was withdrawn since. This runs after authorization on purpose, so a
  -- revoked user still gets the error.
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

  v_check := public.listing_validate_event(p_input);
  if (v_check ->> 'timezoneError')::boolean and v_check -> 'errors' = '{}'::jsonb then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Only America/New_York is supported.');
  end if;
  if v_check -> 'errors' <> '{}'::jsonb then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Some fields need changes.', 'fieldErrors', v_check -> 'errors');
  end if;

  v_values := v_check -> 'values';
  v_title := v_values ->> 'title';
  v_description := v_values ->> 'description';
  v_url := v_values ->> 'listingUrl';
  v_venue_id := (v_values ->> 'venueId')::uuid;
  v_address := v_values ->> 'streetAddress';
  v_starts := (v_values ->> 'startsAt')::timestamptz;
  v_ends := (v_values ->> 'endsAt')::timestamptz;
  select array_agg(c.id::uuid order by c.ord)
  into v_category_ids
  from jsonb_array_elements_text(v_values -> 'categoryIds') with ordinality as c(id, ord);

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

  insert into public.event_categories (event_id, category_id, created_at)
  select v_event_id, chosen.id, now() + (chosen.ord - 1) * interval '1 microsecond'
  from unnest(v_category_ids) with ordinality as chosen(id, ord);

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

-- ── 5. Edit an event ────────────────────────────────────────────────────────

-- p_input keys: organizerId, listingId, and the event fields of the app's
-- PublishEventInput (title, description, listingUrl, location, categoryIds,
-- startsAt, endsAt, timezone). requestKey is ignored if present. Editing uses
-- no slot. Only a live listing (status 'published') can be edited; once the
-- event has started its start time is fixed and an end must still be ahead,
-- and once it has ended (latest end, or start when there is no end, is in the
-- past) it can't be edited at all (not_editable). Changing the location clears
-- the occurrence's own coordinates so an old pin doesn't outlive the address.
-- Returns {"ok":true,"listingId":uuid,"remainingThisWeek":int} or
-- {"ok":false,"code":text,"message":text,"fieldErrors":{field:text}}.
create function public.update_organizer_event(p_input jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_organizer_id uuid;
  v_event_id uuid;
  v_auth jsonb;
  v_event public.events%rowtype;
  v_occurrence public.event_occurrences%rowtype;
  v_old_categories uuid[];
  v_check jsonb;
  v_values jsonb;
  v_title text;
  v_description text;
  v_url text;
  v_venue_id uuid;
  v_address text;
  v_category_ids uuid[];
  v_starts timestamptz;
  v_ends timestamptz;
  v_changed text[];
begin
  -- Same isolation rule as publishing: the per-organizer lock below only
  -- orders edits, withdrawals and publishes under READ COMMITTED.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'update_organizer_event requires READ COMMITTED isolation'
      using errcode = '25001';
  end if;

  if p_input is null or jsonb_typeof(p_input) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Send the listing as a JSON object.');
  end if;

  v_organizer_id := public.listing_parse_uuid(p_input ->> 'organizerId');
  v_event_id := public.listing_parse_uuid(p_input ->> 'listingId');
  if v_organizer_id is null or v_event_id is null then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'organizerId and listingId must be UUIDs');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || v_organizer_id::text, 0));

  -- Authorize under the lock: see listing_authorize.
  v_auth := public.listing_authorize(v_organizer_id, true);
  if v_auth is not null then
    return v_auth;
  end if;

  -- Locking the row keeps a concurrent reviewer removal from slipping between
  -- the status check and the writes. The ownership test is in the SELECT so
  -- that another organizer's or a Localist row is never locked.
  select * into v_event
  from public.events e
  where e.id = v_event_id
    and e.organizer_id = v_organizer_id
    and e.source_type = 'amherst_connect'
  for no key update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found',
      'message', 'We couldn''t find that listing.');
  end if;
  if v_event.status <> 'published' then
    return jsonb_build_object('ok', false, 'code', 'not_editable',
      'message', 'This listing can''t be edited because it is '
        || case when v_event.status in ('withdrawn', 'removed', 'expired') then v_event.status else 'not live' end
        || '.');
  end if;

  -- Organizer events have one occurrence; use the earliest if there are more.
  select * into v_occurrence
  from public.event_occurrences o
  where o.event_id = v_event_id
  order by o.starts_at, o.id
  limit 1;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found',
      'message', 'We couldn''t find that listing.');
  end if;

  -- Over is over: once the last occurrence has ended (an event without an end
  -- time ends when it starts) the listing is history. Same test as
  -- expire_organizer_listings.
  if (select max(coalesce(o.ends_at, o.starts_at))
      from public.event_occurrences o
      where o.event_id = v_event_id) <= now() then
    return jsonb_build_object('ok', false, 'code', 'not_editable',
      'message', 'This listing has ended, so it can''t be edited.');
  end if;

  v_check := public.listing_validate_event(
    p_input,
    case when v_occurrence.starts_at <= now() then v_occurrence.starts_at end,
    v_occurrence.starts_at
  );
  if (v_check ->> 'timezoneError')::boolean and v_check -> 'errors' = '{}'::jsonb then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Only America/New_York is supported.');
  end if;
  if v_check -> 'errors' <> '{}'::jsonb then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Some fields need changes.', 'fieldErrors', v_check -> 'errors');
  end if;

  v_values := v_check -> 'values';
  v_title := v_values ->> 'title';
  v_description := v_values ->> 'description';
  v_url := v_values ->> 'listingUrl';
  v_venue_id := (v_values ->> 'venueId')::uuid;
  v_address := v_values ->> 'streetAddress';
  v_starts := (v_values ->> 'startsAt')::timestamptz;
  v_ends := (v_values ->> 'endsAt')::timestamptz;
  select array_agg(c.id::uuid order by c.ord)
  into v_category_ids
  from jsonb_array_elements_text(v_values -> 'categoryIds') with ordinality as c(id, ord);

  select coalesce(array_agg(ec.category_id order by (ec.category_id = v_event.primary_category_id) desc,
                            ec.created_at, ec.category_id), array[]::uuid[])
  into v_old_categories
  from public.event_categories ec
  where ec.event_id = v_event_id;

  v_changed := array_remove(array[
    case when v_title is distinct from v_event.title then 'title' end,
    case when v_description is distinct from v_event.description then 'description' end,
    case when v_url is distinct from v_event.source_url then 'listingUrl' end,
    case when v_venue_id is distinct from v_occurrence.venue_id
           or v_address is distinct from v_occurrence.location_name then 'location' end,
    case when v_category_ids is distinct from v_old_categories then 'categoryIds' end,
    case when v_starts is distinct from v_occurrence.starts_at then 'startsAt' end,
    case when v_ends is distinct from v_occurrence.ends_at then 'endsAt' end
  ], null);

  -- Nothing changed: succeed without touching the listing or the audit trail.
  if cardinality(v_changed) > 0 then
    -- The flag keeps the generic event trigger from adding an event_update row
    -- next to the 'listing_updated' one below.
    perform set_config('amherst.listing_rpc', 'on', true);

    update public.events
    set title = v_title,
        description = v_description,
        primary_category_id = v_category_ids[1],
        source_url = v_url,
        updated_by = v_uid,
        updated_at = now()
    where id = v_event_id;

    if 'categoryIds' = any (v_changed) then
      delete from public.event_categories where event_id = v_event_id;
      insert into public.event_categories (event_id, category_id, created_at)
      select v_event_id, chosen.id, now() + (chosen.ord - 1) * interval '1 microsecond'
      from unnest(v_category_ids) with ordinality as chosen(id, ord);
    end if;

    update public.event_occurrences
    set starts_at = v_starts,
        ends_at = v_ends,
        venue_id = v_venue_id,
        location_name = v_address,
        -- A pin set for the old address would otherwise outlive it, because
        -- readers use coalesce(o.coordinates, v.coordinates).
        coordinates = case when 'location' = any (v_changed) then null else coordinates end
    where id = v_occurrence.id;

    insert into public.audit_log (actor_profile_id, action, organizer_id, event_id, details)
    values (
      v_uid, 'listing_updated', v_organizer_id, v_event_id,
      jsonb_build_object(
        'listingType', 'event',
        'title', v_title,
        'changedFields', to_jsonb(v_changed)
      )
    );

    perform set_config('amherst.listing_rpc', 'off', true);
  end if;

  return jsonb_build_object('ok', true, 'listingId', v_event_id,
    'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
end;
$$;

-- ── 6. Withdraw a listing ───────────────────────────────────────────────────

-- p_input keys: organizerId, listingType ('event' | 'deal'), listingId. Takes
-- a live listing down. Withdrawing the listing again is a no-op that returns
-- ok. A listing published in the current week that has not started yet gives
-- its slot back; an older one does not (the ledger row of an earlier week no
-- longer counts anyway), and neither does one whose earliest occurrence has
-- already started.
-- The kill switch does not block withdrawing, a revoked organizer cannot.
-- Deals arrive with Task 2.3, which replaces this function.
create function public.withdraw_organizer_listing(p_input jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_organizer_id uuid;
  v_event_id uuid;
  v_auth jsonb;
  v_event public.events%rowtype;
  v_restored integer;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'withdraw_organizer_listing requires READ COMMITTED isolation'
      using errcode = '25001';
  end if;

  if p_input is null or jsonb_typeof(p_input) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Send the listing as a JSON object.');
  end if;

  v_organizer_id := public.listing_parse_uuid(p_input ->> 'organizerId');
  v_event_id := public.listing_parse_uuid(p_input ->> 'listingId');
  if v_organizer_id is null or v_event_id is null then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'organizerId and listingId must be UUIDs');
  end if;
  if (p_input ->> 'listingType') is null or (p_input ->> 'listingType') not in ('event', 'deal') then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'listingType must be event or deal');
  end if;

  -- Shares the publish lock, so a withdrawal and a publish at the cap are
  -- ordered: the slot is either back before the publish counts or not at all.
  perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || v_organizer_id::text, 0));

  -- Authorize under the lock: see listing_authorize.
  v_auth := public.listing_authorize(v_organizer_id, false);
  if v_auth is not null then
    return v_auth;
  end if;

  if p_input ->> 'listingType' = 'deal' then
    return jsonb_build_object('ok', false, 'code', 'not_found',
      'message', 'We couldn''t find that listing.');
  end if;

  -- Only the organizer's own listing is locked; the ownership test is part of
  -- the SELECT so another organizer's or a Localist row is never locked.
  select * into v_event
  from public.events e
  where e.id = v_event_id
    and e.organizer_id = v_organizer_id
    and e.source_type = 'amherst_connect'
  for no key update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found',
      'message', 'We couldn''t find that listing.');
  end if;
  if v_event.status = 'withdrawn' then
    return jsonb_build_object('ok', true, 'listingId', v_event_id,
      'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
  end if;
  if v_event.status <> 'published' then
    return jsonb_build_object('ok', false, 'code', 'not_editable',
      'message', 'This listing can''t be withdrawn because it is '
        || case when v_event.status in ('removed', 'expired') then v_event.status else 'not live' end
        || '.');
  end if;

  perform set_config('amherst.listing_rpc', 'on', true);

  update public.events
  set status = 'withdrawn',
      status_changed_at = now(),
      status_changed_by = v_uid,
      status_reason = null,
      updated_by = v_uid,
      updated_at = now()
  where id = v_event_id;

  -- Only a listing published this week and not yet started gives its slot
  -- back: once its earliest occurrence has begun the audience may already have
  -- seen it. Legacy events have no ledger row, which is fine.
  update public.organizer_publications
  set counts_toward_cap = false,
      released_at = now()
  where event_id = v_event_id
    and counts_toward_cap
    and week_start = public.publication_week_start()
    and (select min(o.starts_at) from public.event_occurrences o where o.event_id = v_event_id) > now();
  get diagnostics v_restored = row_count;

  insert into public.audit_log (actor_profile_id, action, organizer_id, event_id, details)
  values (
    v_uid, 'listing_withdrawn', v_organizer_id, v_event_id,
    jsonb_build_object(
      'listingType', 'event',
      'title', v_event.title,
      'slotRestored', v_restored > 0
    )
  );

  perform set_config('amherst.listing_rpc', 'off', true);

  return jsonb_build_object('ok', true, 'listingId', v_event_id,
    'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
end;
$$;

-- ── 7. List an organizer's own listings ─────────────────────────────────────

-- The manage screen's data: up to 200 of the organizer's own events (live,
-- withdrawn, removed or expired; drafts and the Localist-style statuses are
-- left out), live first, then newest start first. Any current member can read
-- it, including members of an organizer whose posting was revoked (they can
-- see their listings but not change them). Others get 42501 'not_member'.
create function public.list_my_organizer_listings(p_organizer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_can_withdraw boolean;
  v_can_edit boolean;
  v_result jsonb;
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

  v_can_withdraw := public.can_manage_organizer(p_organizer_id);
  v_can_edit := v_can_withdraw and public.organizer_content_enabled();

  select coalesce(jsonb_agg(l.item order by l.is_live desc, l.starts_at desc nulls last, l.id), '[]'::jsonb)
  into v_result
  from (
    select
      e.id,
      (e.status = 'published') as is_live,
      o.starts_at,
      jsonb_build_object(
        'listingType', 'event',
        'listingId', e.id,
        'status', case e.status when 'published' then 'live' else e.status end,
        'title', e.title,
        'description', e.description,
        'listingUrl', e.source_url,
        'categoryIds', to_jsonb(coalesce(cats.ids, array[]::uuid[])),
        'startsAt', o.starts_at,
        'endsAt', o.ends_at,
        'location', jsonb_build_object(
          'venueId', o.venue_id,
          'venueName', v.name,
          'streetAddress', o.location_name
        ),
        'publishedAt', coalesce(p.published_at, e.created_at),
        'updatedAt', e.updated_at,
        'statusChangedAt', e.status_changed_at,
        'removalReason', case when e.status = 'removed' then e.status_reason end,
        'canEdit', e.status = 'published' and v_can_edit
          and not coalesce((
            select max(coalesce(oc.ends_at, oc.starts_at)) <= now()
            from public.event_occurrences oc
            where oc.event_id = e.id
          ), false),
        'canWithdraw', e.status = 'published' and v_can_withdraw,
        'saveCount', (select count(*) from public.bookmarks b where b.event_id = e.id)
      ) as item
    from public.events e
    left join lateral (
      select oc.*
      from public.event_occurrences oc
      where oc.event_id = e.id
      order by oc.starts_at, oc.id
      limit 1
    ) o on true
    left join public.venues v on v.id = o.venue_id
    left join public.organizer_publications p on p.event_id = e.id
    left join lateral (
      select array_agg(ec.category_id order by (ec.category_id = e.primary_category_id) desc,
                       ec.created_at, ec.category_id) as ids
      from public.event_categories ec
      where ec.event_id = e.id
    ) cats on true
    where e.organizer_id = p_organizer_id
      and e.source_type = 'amherst_connect'
      and e.status in ('published', 'withdrawn', 'removed', 'expired')
    order by (e.status = 'published') desc, o.starts_at desc nulls last, e.id
    limit 200
  ) l;

  return v_result;
end;
$$;

-- ── 8. Grants ───────────────────────────────────────────────────────────────

revoke all on function public.update_organizer_event(jsonb) from public, anon, authenticated;
revoke all on function public.withdraw_organizer_listing(jsonb) from public, anon, authenticated;
revoke all on function public.list_my_organizer_listings(uuid) from public, anon, authenticated;
grant execute on function public.update_organizer_event(jsonb) to authenticated;
grant execute on function public.withdraw_organizer_listing(jsonb) to authenticated;
grant execute on function public.list_my_organizer_listings(uuid) to authenticated;

commit;
