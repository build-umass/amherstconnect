begin;

-- Task 2.3: deals, reviewer moderation and automatic expiry.
--
-- Builds on 202611300001 (publishing foundation, ledger) and 202612010001
-- (edit, withdraw, list). This migration:
--   * adds public.deals and the organizer deal RPCs (publish, edit; withdraw and
--     the manage list now cover deals), sharing the weekly cap with events;
--   * adds the student deal reads (deal_feed, deal_details);
--   * makes the kill switch (app_config.organizer_content_enabled) hide organizer
--     events and deals from students, and keeps saved-event reminders quiet for
--     hidden listings;
--   * expires organizer events and deals when they end (pg_cron, every 5 min);
--   * adds the reviewer API: remove a listing, remove all of an organizer's
--     listings, list listings, change the weekly cap, read and set app_config,
--     read the listing activity;
--   * adds app_config.localist_sync_enabled, which pauses the Localist sync.
--
-- Same conventions as before: SECURITY DEFINER, search_path '', organizer RPCs
-- RETURN {"ok":false,...} shaped like the app's PublishResult for expected
-- failures; reviewer RPCs raise (42501 reviewer_required, P0002 not found,
-- 22023 + HINT bad input, 55000 + HINT wrong state).

-- ── 1. Deals ────────────────────────────────────────────────────────────────

create table public.deals (
  id uuid primary key default gen_random_uuid(),
  organizer_id uuid not null references public.organizers (id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 120),
  description text not null check (char_length(btrim(description)) between 1 and 1000),
  category_id uuid not null references public.categories (id) on delete restrict,
  listing_url text check (listing_url is null or (listing_url ~* '^https://' and char_length(listing_url) <= 2048)),
  venue_id uuid references public.venues (id) on delete restrict,
  street_address text check (street_address is null or char_length(street_address) between 1 and 300),
  valid_from timestamptz not null,
  valid_until timestamptz not null,
  terms text not null check (char_length(btrim(terms)) between 1 and 1000),
  eligibility_note text check (eligibility_note is null or char_length(eligibility_note) between 1 and 300),
  timezone text not null default 'America/New_York',
  status text not null default 'published'
    check (status in ('published', 'withdrawn', 'removed', 'expired')),
  status_changed_at timestamptz,
  status_changed_by uuid references public.profiles (id) on delete set null,
  status_reason text check (status_reason is null or char_length(status_reason) between 1 and 1000),
  created_by uuid references public.profiles (id) on delete set null,
  updated_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Exactly one of a venue from the list or a typed address, like events.
  check ((venue_id is null) <> (street_address is null)),
  check (valid_until > valid_from)
);

create index deals_organizer_idx on public.deals (organizer_id);
create index deals_live_expiry_idx on public.deals (valid_until) where status = 'published';
create index deals_category_idx on public.deals (category_id);

create trigger deals_set_updated_at
before update on public.deals
for each row execute function public.set_updated_at();

-- Students read live deals. Organizers write only through the RPCs below and
-- read their own through list_my_organizer_listings; reviewers read through
-- reviewer_list_listings (both definer functions), so no other policy is needed.
alter table public.deals enable row level security;
revoke all on public.deals from public, anon, authenticated;
grant select on public.deals to authenticated;
grant select, insert, update, delete on public.deals to service_role;

create policy deals_student_read on public.deals
for select to authenticated
using (status = 'published' and valid_until > now());

-- The same two guards as organizer events: a revoked organizer's deals and,
-- with the kill switch off, every organizer deal are hidden from students.
-- The kill switch does not hide anything from reviewers, who still need to see
-- listings to moderate them.
create policy deals_hide_revoked_organizers on public.deals
as restrictive for select to authenticated
using (
  exists (
    select 1
    from public.organizers o
    where o.id = deals.organizer_id
      and o.posting_revoked_at is null
  )
);

create policy deals_hide_when_organizer_content_disabled on public.deals
as restrictive for select to authenticated
using ((select public.organizer_content_enabled()) or (select public.is_content_reviewer()));

-- The ledger and the audit trail learn about deals.
alter table public.organizer_publications
  add constraint organizer_publications_deal_id_fkey
  foreign key (deal_id) references public.deals (id) on delete set null;

-- Like event_id, no foreign key: the trail outlives the listing.
alter table public.audit_log add column deal_id uuid;

-- ── 2. The kill switch hides organizer events ───────────────────────────────

-- Every student read of events (the feed, details, map and organizer-filter
-- RPCs, and the occurrence and category parent policies) is security invoker,
-- so one restrictive policy covers them all. Localist events are not touched,
-- and reviewers keep seeing organizer events so they can moderate them while
-- the switch is off.
create policy events_hide_when_organizer_content_disabled on public.events
as restrictive for select to authenticated
using (
  organizer_id is null
  or source_type <> 'amherst_connect'
  or (select public.organizer_content_enabled())
  or (select public.is_content_reviewer())
);

-- ── 3. Saved-event reminders skip hidden listings ───────────────────────────

-- Only the event predicates change: a revoked organizer's events and, with the
-- kill switch off, organizer events no longer produce reminders, and a reminder
-- already claimed stops being current. Both still need status 'published'.
create or replace function public.enqueue_saved_event_reminders()
returns integer
language plpgsql
set search_path = ''
as $$
declare inserted integer;
begin
  insert into public.notification_inbox(profile_id, occurrence_id)
  select bookmark.profile_id, occurrence.id
  from public.bookmarks bookmark
  join public.profiles profile on profile.id = bookmark.profile_id
  join public.events event on event.id = bookmark.event_id
  join public.event_occurrences occurrence on occurrence.event_id = event.id
  where profile.notify_saved_reminders
    and event.status = 'published' and event.visibility in ('public', 'authenticated')
    and coalesce(to_jsonb(event)->>'duplicate_review_status', 'clear') in ('clear', 'released')
    and (event.organizer_id is null or exists (
      select 1 from public.organizers organizer
      where organizer.id = event.organizer_id and organizer.posting_revoked_at is null))
    and (event.organizer_id is null or event.source_type <> 'amherst_connect'
      or public.organizer_content_enabled())
    and occurrence.status = 'scheduled'
    and occurrence.starts_at > now() and occurrence.starts_at <= now() + interval '1 hour'
  on conflict (profile_id, occurrence_id) do nothing;
  get diagnostics inserted = row_count;

  insert into public.notification_deliveries(notification_id, auth_session_id)
  select notice.id, device.auth_session_id
  from public.notification_inbox notice
  join public.push_devices device on device.profile_id = notice.profile_id
  join public.event_occurrences occurrence on occurrence.id = notice.occurrence_id
  where occurrence.starts_at > now()
  on conflict do nothing;
  return inserted;
end;
$$;

create or replace function public.is_saved_event_delivery_current(
  p_notification_id uuid, p_session_id uuid, p_attempt_token uuid, p_push_token text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.notification_deliveries delivery
    join public.notification_inbox notice on notice.id = delivery.notification_id
    join public.push_devices device on device.auth_session_id = delivery.auth_session_id
      and device.profile_id = notice.profile_id
    join auth.sessions session on session.id = device.auth_session_id
    join public.profiles profile on profile.id = notice.profile_id
    join public.event_occurrences occurrence on occurrence.id = notice.occurrence_id
    join public.events event on event.id = occurrence.event_id
    join public.bookmarks bookmark on bookmark.profile_id = notice.profile_id and bookmark.event_id = event.id
    where delivery.notification_id = p_notification_id and delivery.auth_session_id = p_session_id
      and delivery.attempt_token = p_attempt_token and delivery.completed_at is null
      and device.expo_push_token = p_push_token
      and (session.not_after is null or session.not_after > now())
      and profile.notify_saved_reminders
      and event.status = 'published' and event.visibility in ('public', 'authenticated')
      and (event.organizer_id is null or exists (
        select 1 from public.organizers organizer
        where organizer.id = event.organizer_id and organizer.posting_revoked_at is null))
      and (event.organizer_id is null or event.source_type <> 'amherst_connect'
        or public.organizer_content_enabled())
      and occurrence.status = 'scheduled' and occurrence.starts_at > now()
      and coalesce(to_jsonb(event)->>'duplicate_review_status', 'clear') in ('clear', 'released')
  );
$$;

-- The claim step has to apply the same two predicates. Without them it would
-- claim deliveries for hidden organizer events and burn their attempts (a row
-- stops being claimable after 3) while the switch is off or the organizer is
-- revoked, so a reminder could be lost for good. Everything else is the 2.x
-- definition: same signature, security definer with an empty search_path (it
-- reads auth.sessions) and the same service_role-only grants.
create or replace function public.claim_saved_event_deliveries()
returns table (notification_id uuid, auth_session_id uuid, attempt_token uuid, push_token text, event_title text)
language sql volatile security definer set search_path = '' as $$
  with eligible as (
    select delivery.notification_id, delivery.auth_session_id, device.expo_push_token, event.title
    from public.notification_deliveries delivery
    join public.notification_inbox notice on notice.id = delivery.notification_id
    join public.push_devices device on device.auth_session_id = delivery.auth_session_id and device.profile_id = notice.profile_id
    join auth.sessions session on session.id = device.auth_session_id
    join public.profiles profile on profile.id = notice.profile_id
    join public.event_occurrences occurrence on occurrence.id = notice.occurrence_id
    join public.events event on event.id = occurrence.event_id
    join public.bookmarks bookmark on bookmark.profile_id = notice.profile_id and bookmark.event_id = event.id
    where delivery.completed_at is null and delivery.attempts < 3 and delivery.retry_after <= now()
      and (session.not_after is null or session.not_after > now())
      and profile.notify_saved_reminders
      and event.status = 'published' and event.visibility in ('public', 'authenticated')
      and (event.organizer_id is null or exists (
        select 1 from public.organizers organizer
        where organizer.id = event.organizer_id and organizer.posting_revoked_at is null))
      and (event.organizer_id is null or event.source_type <> 'amherst_connect'
        or public.organizer_content_enabled())
      and occurrence.status = 'scheduled' and occurrence.starts_at > now()
      and coalesce(to_jsonb(event)->>'duplicate_review_status', 'clear') in ('clear', 'released')
    order by occurrence.starts_at, delivery.notification_id, delivery.auth_session_id
    limit 25
    for update of delivery skip locked
  )
  update public.notification_deliveries delivery
  set attempts = delivery.attempts + 1, attempt_token = gen_random_uuid(),
    retry_after = now() + interval '5 minutes'
  from eligible
  where delivery.notification_id = eligible.notification_id and delivery.auth_session_id = eligible.auth_session_id
  returning delivery.notification_id, delivery.auth_session_id, delivery.attempt_token, eligible.expo_push_token, eligible.title;
$$;
revoke all on function public.claim_saved_event_deliveries() from public, anon, authenticated;
grant execute on function public.claim_saved_event_deliveries() to service_role;

-- ── 4. Localist sync switch ─────────────────────────────────────────────────

insert into public.app_config (key, value, description) values
  ('localist_sync_enabled', 'true'::jsonb,
    'Set to false to pause the UMass (Localist) sync; imports are refused while it is off.')
on conflict (key) do nothing;

-- Missing or non-boolean value means enabled, so a bad edit cannot silently
-- stop the sync. Used by the importer's database entry points (service role).
create function public.localist_sync_enabled()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select case when jsonb_typeof(c.value) = 'boolean' then (c.value #>> '{}')::boolean end
     from public.app_config c
     where c.key = 'localist_sync_enabled'),
    true
  )
$$;

revoke all on function public.localist_sync_enabled() from public, anon, authenticated;
grant execute on function public.localist_sync_enabled() to service_role;

-- Starting a hosted sync run is refused while the switch is off. The sync
-- script checks the switch first and skips quietly; this is the backstop.
create or replace function public.begin_localist_sync() returns uuid language plpgsql security invoker set search_path = '' as $$
declare result uuid;
begin
 if not public.localist_sync_enabled() then
  raise exception 'localist_sync_disabled' using errcode='55000';
 end if;
 perform pg_advisory_xact_lock(831103);
 if exists(select 1 from public.localist_sync_runs where status='running' and lease_until>now()) then
  raise exception 'Localist sync already running' using errcode='55P03';
 end if;
 update public.localist_sync_runs set status='failed',finished_at=now() where status='running';
 insert into public.localist_sync_runs default values returning id into result;
 return result;
end $$;

-- Importing a record is refused for Localist and Campus Pulse runs while the
-- switch is off. The only change from 202611060004 is the check after the run
-- is read; it sits outside the record's exception block, so it raises.
CREATE OR REPLACE FUNCTION public.import_event_record(p_run_id uuid, p_record_index integer, p_draft jsonb, p_mapping jsonb, p_payload_hash text, p_failure jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $$
declare
  v_source text;
  v_event public.events%rowtype;
  v_occ public.event_occurrences%rowtype;
  v_id uuid;
  v_outcome text;
  v_issues jsonb := '[]'::jsonb;
  v_item jsonb;
  v_index integer := 0;
  v_new boolean;
  v_updated timestamptz;
  v_category_ids uuid[];
  v_primary uuid;
  v_existing jsonb;
  v_cancelled_occurrences jsonb := '[]'::jsonb;
begin
  select source_type into strict v_source from public.import_runs
    where id = p_run_id and status = 'running' for update;
  if v_source in ('localist', 'campus_pulse') and not public.localist_sync_enabled() then
    raise exception 'localist_sync_disabled' using errcode = '55000';
  end if;
  select jsonb_build_object('outcome', outcome, 'eventId', event_id, 'issues', issues)
    into v_existing from public.event_import_records
    where run_id = p_run_id and record_index = p_record_index;
  if found then return v_existing; end if;

  if p_failure is not null then
    if p_failure->>'outcome' not in ('invalid', 'unresolved') then
      raise exception 'Invalid preflight outcome';
    end if;
    v_outcome := p_failure->>'outcome';
    v_issues := p_failure->'issues';
  else
    begin
      if p_draft->>'sourceType' is distinct from v_source
        or nullif(btrim(p_draft->>'externalId'), '') is null
        or jsonb_array_length(p_draft->'occurrences') < 1 then
        raise exception 'Invalid imported identity or occurrences';
      end if;
      -- Serialize imports of a source event, including first import races.
      perform pg_advisory_xact_lock(hashtextextended(v_source || ':' || (p_draft->>'externalId'), 0));
      select * into v_event from public.events
        where source_type = v_source and external_id = p_draft->>'externalId' for update;
      v_new := not found;
      v_id := case when v_new then gen_random_uuid() else v_event.id end;
      v_updated := (p_draft->>'sourceUpdatedAt')::timestamptz;
      if not v_new and v_event.source_updated_at is not null
        and (v_updated is null or v_updated < v_event.source_updated_at) then
        v_outcome := 'stale';
      end if;
      -- Refuse identity theft and stale occurrence changes as a whole record.
      for v_item in select value from jsonb_array_elements(p_draft->'occurrences') loop
        if v_item->>'sourceType' is distinct from v_source
          or nullif(btrim(v_item->>'externalId'), '') is null then
          raise exception 'Invalid occurrence source identity';
        end if;
        select * into v_occ from public.event_occurrences
          where source_type = v_source and external_id = v_item->>'externalId' for update;
        if found then
          if v_occ.event_id <> v_id then raise exception 'Occurrence belongs to a different event'; end if;
          if v_occ.source_updated_at is not null and
            ((v_item->>'sourceUpdatedAt') is null or (v_item->>'sourceUpdatedAt')::timestamptz < v_occ.source_updated_at) then
            v_outcome := 'stale';
          end if;
        end if;
        if v_item->>'status' = 'cancelled' and v_occ.status is distinct from 'cancelled' then
          v_cancelled_occurrences := v_cancelled_occurrences || jsonb_build_array(v_item->>'externalId');
        end if;
      end loop;
      if not v_new and v_event.manual_override and v_outcome is null then
        -- Preserve the editor's override, but surface provider cancellations for review.
        if (p_draft->>'status' = 'cancelled' and v_event.status <> 'cancelled')
           or (v_event.status <> 'cancelled' and jsonb_array_length(v_cancelled_occurrences) > 0) then
          v_issues := jsonb_build_array(jsonb_build_object(
            'code', 'manual_override_cancellation_conflict',
            'message', 'Provider cancellation was not applied because of a manual override; review the event.',
            'providerEventCancelled', p_draft->>'status' = 'cancelled',
            'providerCancelledOccurrenceIds', v_cancelled_occurrences));
        end if;
        v_outcome := 'unchanged';
      end if;

      if v_outcome is null and exists (
        select 1 from public.event_import_state where source_type = v_source
          and external_id = p_draft->>'externalId' and payload_hash = p_payload_hash
      ) then v_outcome := 'unchanged'; end if;

      if v_outcome is null then
        select array_agg(value::uuid) into v_category_ids
          from jsonb_array_elements_text(p_mapping->'categoryIds');
        v_primary := (p_mapping->>'primaryCategoryId')::uuid;
        if cardinality(v_category_ids) is null or not (v_primary = any(v_category_ids)) then
          raise exception 'Primary category must be in the mapped category set';
        end if;
        if (select count(*) from public.categories where id = any(v_category_ids)) <> cardinality(v_category_ids) then
          raise exception 'Mapped categories must exist and be unique';
        end if;
        if jsonb_array_length(p_mapping->'venueIds') <> jsonb_array_length(p_draft->'occurrences') then
          raise exception 'Venue mappings must align with occurrences';
        end if;
        insert into public.events(id, title, description, image_url, organizer_id, primary_category_id,
          status, visibility, timezone, registration_type, registration_url, is_free, featured_rank,
          source_type, external_id, source_url, source_updated_at)
        values (v_id, p_draft->>'title', p_draft->>'description', p_draft->>'imageUrl',
          (p_mapping->>'organizationId')::uuid, v_primary, p_draft->>'status', p_draft->>'visibility',
          p_draft->>'timezone', p_draft->>'registrationType', p_draft->>'registrationUrl',
          (p_draft->>'isFree')::boolean, (p_draft->>'featuredRank')::smallint,
          v_source, p_draft->>'externalId', p_draft->>'sourceUrl', v_updated)
        on conflict (id) do update set title=excluded.title, description=excluded.description,
          image_url=excluded.image_url, organizer_id=excluded.organizer_id,
          primary_category_id=excluded.primary_category_id, status=excluded.status,
          visibility=excluded.visibility, timezone=excluded.timezone,
          registration_type=excluded.registration_type, registration_url=excluded.registration_url,
          is_free=excluded.is_free, featured_rank=excluded.featured_rank,
          source_url=excluded.source_url, source_updated_at=excluded.source_updated_at;
        delete from public.event_categories where event_id = v_id and not (category_id = any(v_category_ids));
        insert into public.event_categories(event_id, category_id)
          select v_id, unnest(v_category_ids) on conflict (event_id, category_id) do nothing;
        set constraints public.event_occurrences_event_start_key deferred;
        for v_item in select value from jsonb_array_elements(p_draft->'occurrences') loop
          insert into public.event_occurrences(event_id, venue_id, starts_at, ends_at, all_day, status,
            location_type, location_name, coordinates, virtual_url, source_attendance_count,
            source_type, external_id, source_updated_at)
          values (v_id, (p_mapping->'venueIds'->>v_index)::uuid,
            (v_item->>'startsAt')::timestamptz, (v_item->>'endsAt')::timestamptz,
            (v_item->>'allDay')::boolean, v_item->>'status', v_item->>'locationType', v_item->>'locationName',
            case when v_item->'coordinates' <> 'null'::jsonb then
              extensions.st_setsrid(extensions.st_makepoint(
                (v_item->'coordinates'->>'longitude')::double precision,
                (v_item->'coordinates'->>'latitude')::double precision),4326)::extensions.geography
              else null end,
            v_item->>'virtualUrl', (v_item->>'sourceAttendanceCount')::integer,
            v_source, v_item->>'externalId', (v_item->>'sourceUpdatedAt')::timestamptz)
          on conflict (source_type, external_id) where external_id is not null do update set
            venue_id=excluded.venue_id, starts_at=excluded.starts_at, ends_at=excluded.ends_at,
            all_day=excluded.all_day, status=excluded.status, location_type=excluded.location_type,
            location_name=excluded.location_name, coordinates=excluded.coordinates,
            virtual_url=excluded.virtual_url, source_attendance_count=excluded.source_attendance_count,
            source_updated_at=excluded.source_updated_at
          where public.event_occurrences.event_id = excluded.event_id;
          if not found then raise exception 'Occurrence belongs to a different event'; end if;
          v_index := v_index + 1;
        end loop;
        -- Check here, inside the content subtransaction, not at RPC commit:
        -- invalid final schedules must roll back and record a failed outcome.
        set constraints public.event_occurrences_event_start_key immediate;

        update public.events e
        set expires_at = dates.expiry,
            status = case
              when e.status = 'published' and dates.expiry < now()
              then 'archived'
              else e.status
            end
        from (
          select max(coalesce(ends_at, starts_at))
                 + interval '1 day' as expiry
          from public.event_occurrences
          where event_id = v_id
        ) dates
        where e.id = v_id;

        insert into public.event_import_state(source_type, external_id, event_id, payload_hash)
          values(v_source, p_draft->>'externalId', v_id, p_payload_hash)
          on conflict(source_type, external_id) do update set payload_hash=excluded.payload_hash;
        v_outcome := case when v_new then 'created' else 'updated' end;
      end if;
    exception when others then
      -- Do not persist raw SQL errors or payloads that might include input data.
      v_outcome := 'failed';
      v_issues := jsonb_build_array(jsonb_build_object('code', SQLSTATE, 'message', 'Atomic database write rejected; check constraints and mapping IDs.'));
      v_id := null;
    end;
  end if;
  insert into public.event_import_records(run_id, record_index, external_id, event_id, payload_hash, outcome, issues)
    values(p_run_id, p_record_index, p_draft->>'externalId', v_id, p_payload_hash, v_outcome, v_issues);
  return jsonb_build_object('outcome', v_outcome, 'eventId', v_id, 'issues', v_issues);
end;
$$;

-- ── 5. Shared deal helpers ──────────────────────────────────────────────────

-- Validates the deal fields of a PublishDealInput (the same rules and messages
-- for publishing and editing) and returns
--   {"errors": {field: message}, "timezoneError": false, "values": {...}}
-- like listing_validate_event. Title, description, link and location follow
-- the event rules exactly; a timezone in the input is ignored (deals are
-- America/New_York). It never raises and never writes.
--
-- Editing passes two instants of the stored deal. p_locked_valid_from is set
-- once the deal has started: validFrom must then equal it (the "not before
-- today" and 400-day checks are skipped). p_current_valid_from is the stored
-- start: sending it back unchanged is always accepted. validUntil must always
-- be in the future, so an active deal can only be extended or shortened.
create function public.listing_validate_deal(
  p_input jsonb,
  p_locked_valid_from timestamptz default null,
  p_current_valid_from timestamptz default null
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
  v_category_id uuid;
  v_from timestamptz;
  v_until timestamptz;
  v_terms text;
  v_note text;
  v_today_start timestamptz := date_trunc('day', now() at time zone 'America/New_York') at time zone 'America/New_York';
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

  -- One category (events can have several). The key is categoryId; the app maps
  -- it onto its category picker.
  v_raw := p_input -> 'categoryId';
  if v_raw is null or jsonb_typeof(v_raw) = 'null'
     or (jsonb_typeof(v_raw) = 'string' and public.listing_trim(v_raw #>> '{}') = '') then
    v_errors := v_errors || jsonb_build_object('categoryId', 'Choose a category.');
  else
    v_category_id := case when jsonb_typeof(v_raw) = 'string'
      then public.listing_parse_uuid(public.listing_trim(v_raw #>> '{}')) end;
    if v_category_id is null or not exists (
      select 1 from public.categories c where c.id = v_category_id and c.listing_selectable
    ) then
      v_category_id := null;
      v_errors := v_errors || jsonb_build_object('categoryId', 'Choose from the listed categories.');
    end if;
  end if;

  v_raw := p_input -> 'validFrom';
  v_from := case when jsonb_typeof(v_raw) = 'string' then public.listing_parse_timestamptz(v_raw #>> '{}') end;
  if v_from is null then
    v_errors := v_errors || jsonb_build_object('validFrom', 'Choose a start date.');
  elsif p_locked_valid_from is not null then
    if v_from <> p_locked_valid_from then
      v_errors := v_errors || jsonb_build_object('validFrom', 'This deal has started, so its start date can''t change.');
    end if;
  elsif v_from < v_today_start - interval '5 minutes' and v_from is distinct from p_current_valid_from then
    v_errors := v_errors || jsonb_build_object('validFrom', 'The deal can''t start before today.');
  elsif v_from >= now() + interval '400 days' then
    v_errors := v_errors || jsonb_build_object('validFrom', 'Choose a start within the next year.');
  end if;

  v_raw := p_input -> 'validUntil';
  v_until := case when jsonb_typeof(v_raw) = 'string' then public.listing_parse_timestamptz(v_raw #>> '{}') end;
  if v_until is null then
    v_errors := v_errors || jsonb_build_object('validUntil', 'Choose an end date.');
  elsif v_from is not null and v_until <= v_from then
    v_errors := v_errors || jsonb_build_object('validUntil', 'The end must be after the start.');
  elsif v_until <= now() then
    v_errors := v_errors || jsonb_build_object('validUntil', 'That end time has passed. Choose a time in the future.');
  elsif v_from is not null and v_until > v_from + interval '366 days' then
    v_errors := v_errors || jsonb_build_object('validUntil', 'Keep the deal to one year or less.');
  end if;

  v_raw := p_input -> 'terms';
  v_terms := case when jsonb_typeof(v_raw) = 'string' then public.listing_trim(v_raw #>> '{}') end;
  if v_terms is null or v_terms = '' then
    v_errors := v_errors || jsonb_build_object('terms', 'Add the deal terms.');
  elsif char_length(v_terms) > 1000 then
    v_errors := v_errors || jsonb_build_object('terms', 'Keep the terms to 1,000 characters or fewer.');
  end if;

  -- Optional; blank means none.
  v_raw := p_input -> 'eligibilityNote';
  if v_raw is not null and jsonb_typeof(v_raw) <> 'null' then
    v_note := case when jsonb_typeof(v_raw) = 'string' then nullif(public.listing_trim(v_raw #>> '{}'), '') end;
    if jsonb_typeof(v_raw) <> 'string' or char_length(v_note) > 300 then
      v_errors := v_errors || jsonb_build_object('eligibilityNote', 'Keep the eligibility note to 300 characters or fewer.');
    end if;
  end if;

  return jsonb_build_object(
    'errors', v_errors,
    'timezoneError', false,
    'values', jsonb_build_object(
      'title', v_title,
      'description', v_description,
      'listingUrl', v_url,
      'venueId', v_venue_id,
      'streetAddress', v_address,
      'categoryId', v_category_id,
      'validFrom', v_from,
      'validUntil', v_until,
      'terms', v_terms,
      'eligibilityNote', v_note
    )
  );
end;
$$;

-- Takes one live listing down for a reviewer: status 'removed', the reason, who
-- and when, plus a 'listing_removed' audit row. Returns false when the listing
-- is not a live organizer listing. The caller has already checked that the
-- user is a reviewer and holds the organizer's publishing lock. The ledger is
-- left alone, so a removal never gives a slot back, and posting access is never
-- touched.
create function public.listing_apply_removal(
  p_listing_type text,
  p_listing_id uuid,
  p_reason text,
  p_bulk boolean default false
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_organizer_id uuid;
  v_title text;
begin
  if p_listing_type = 'event' then
    -- The flag keeps the generic event trigger from adding an event_update row
    -- next to the 'listing_removed' one below.
    perform set_config('amherst.listing_rpc', 'on', true);
    update public.events
    set status = 'removed',
        status_reason = p_reason,
        status_changed_at = now(),
        status_changed_by = v_uid,
        updated_by = v_uid
    where id = p_listing_id
      and source_type = 'amherst_connect'
      and organizer_id is not null
      and status = 'published'
    returning organizer_id, title into v_organizer_id, v_title;
    perform set_config('amherst.listing_rpc', 'off', true);
  else
    update public.deals
    set status = 'removed',
        status_reason = p_reason,
        status_changed_at = now(),
        status_changed_by = v_uid,
        updated_by = v_uid
    where id = p_listing_id
      and status = 'published'
    returning organizer_id, title into v_organizer_id, v_title;
  end if;
  if v_organizer_id is null then
    return false;
  end if;

  insert into public.audit_log (actor_profile_id, action, organizer_id, event_id, deal_id, details)
  values (
    v_uid, 'listing_removed', v_organizer_id,
    case when p_listing_type = 'event' then p_listing_id end,
    case when p_listing_type = 'deal' then p_listing_id end,
    jsonb_build_object('listingType', p_listing_type, 'title', v_title, 'reason', p_reason)
      || case when p_bulk then jsonb_build_object('bulk', true) else '{}'::jsonb end
  );
  return true;
end;
$$;

revoke all on function public.listing_validate_deal(jsonb, timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.listing_apply_removal(text, uuid, text, boolean) from public, anon, authenticated;

-- ── 6. Publish a deal ───────────────────────────────────────────────────────

-- p_input keys are the app's PublishDealInput (camelCase):
--   organizerId, requestKey, title, description, listingUrl,
--   location {venueId | streetAddress}, categoryId, validFrom, validUntil,
--   terms, eligibilityNote.
-- Same flow, result shape and cap as publish_organizer_event: a deal uses one
-- slot of the organizer's weekly cap, shared with events.
create function public.publish_organizer_deal(p_input jsonb)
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
  v_cap integer;
  v_remaining integer;
  v_week_start timestamptz := public.publication_week_start();
  v_deal_id uuid;
begin
  -- Same isolation rule as publish_organizer_event: the per-organizer lock only
  -- serializes the cap check under READ COMMITTED.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'publish_organizer_deal requires READ COMMITTED isolation'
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

  -- The same lock key as events: one publisher per organizer at a time.
  perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || v_organizer_id::text, 0));

  -- Authorize under the lock: see listing_authorize.
  v_auth := public.listing_authorize(v_organizer_id, true);
  if v_auth is not null then
    return v_auth;
  end if;

  -- Replay: a retry of an earlier call returns the original deal, even if it
  -- was withdrawn since. Runs after authorization, like publish_organizer_event.
  select * into v_ledger
  from public.organizer_publications p
  where p.organizer_id = v_organizer_id and p.request_key = v_request_key;
  if found then
    if v_ledger.listing_type <> 'deal' then
      return jsonb_build_object('ok', false, 'code', 'validation',
        'message', 'requestKey was already used for a different listing');
    end if;
    if v_ledger.deal_id is null then
      return jsonb_build_object('ok', false, 'code', 'validation',
        'message', 'requestKey was already used for a listing that no longer exists');
    end if;
    return jsonb_build_object('ok', true, 'listingId', v_ledger.deal_id,
      'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
  end if;

  v_check := public.listing_validate_deal(p_input);
  if v_check -> 'errors' <> '{}'::jsonb then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Some fields need changes.', 'fieldErrors', v_check -> 'errors');
  end if;
  v_values := v_check -> 'values';

  v_cap := public.organizer_weekly_cap(v_organizer_id);
  v_remaining := public.organizer_remaining_this_week(v_organizer_id);
  if v_remaining <= 0 then
    return jsonb_build_object('ok', false, 'code', 'weekly_cap_reached',
      'message', case when v_cap = 0 then 'Posting is paused for this organizer.'
        else 'This organizer has used all its listings for this week.' end);
  end if;

  insert into public.deals (
    organizer_id, title, description, category_id, listing_url, venue_id, street_address,
    valid_from, valid_until, terms, eligibility_note, status, created_by, updated_by
  ) values (
    v_organizer_id, v_values ->> 'title', v_values ->> 'description',
    (v_values ->> 'categoryId')::uuid, v_values ->> 'listingUrl',
    (v_values ->> 'venueId')::uuid, v_values ->> 'streetAddress',
    (v_values ->> 'validFrom')::timestamptz, (v_values ->> 'validUntil')::timestamptz,
    v_values ->> 'terms', v_values ->> 'eligibilityNote', 'published', v_uid, v_uid
  )
  returning id into v_deal_id;

  insert into public.organizer_publications (
    organizer_id, request_key, listing_type, deal_id, week_start, published_by
  ) values (
    v_organizer_id, v_request_key, 'deal', v_deal_id, v_week_start, v_uid
  );

  insert into public.audit_log (actor_profile_id, action, organizer_id, deal_id, details)
  values (
    v_uid, 'listing_published', v_organizer_id, v_deal_id,
    jsonb_build_object(
      'listingType', 'deal',
      'requestKey', v_request_key,
      'weekStart', v_week_start,
      'title', v_values ->> 'title'
    )
  );

  return jsonb_build_object('ok', true, 'listingId', v_deal_id,
    'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
end;
$$;

-- ── 7. Edit a deal ──────────────────────────────────────────────────────────

-- p_input keys: organizerId, listingId, and the deal fields of PublishDealInput
-- (requestKey is ignored if present). Mirrors update_organizer_event: only a
-- live deal can be edited, editing uses no slot, and once the deal has started
-- (valid_from in the past) validFrom cannot change and validUntil must still be
-- in the future. A deal that has ended (valid_until at or before now) cannot be
-- edited at all (not_editable).
create function public.update_organizer_deal(p_input jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_organizer_id uuid;
  v_deal_id uuid;
  v_auth jsonb;
  v_deal public.deals%rowtype;
  v_check jsonb;
  v_values jsonb;
  v_title text;
  v_description text;
  v_url text;
  v_venue_id uuid;
  v_address text;
  v_category_id uuid;
  v_from timestamptz;
  v_until timestamptz;
  v_terms text;
  v_note text;
  v_changed text[];
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'update_organizer_deal requires READ COMMITTED isolation'
      using errcode = '25001';
  end if;

  if p_input is null or jsonb_typeof(p_input) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'Send the listing as a JSON object.');
  end if;

  v_organizer_id := public.listing_parse_uuid(p_input ->> 'organizerId');
  v_deal_id := public.listing_parse_uuid(p_input ->> 'listingId');
  if v_organizer_id is null or v_deal_id is null then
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
  -- the status check and the write. The ownership test is in the SELECT so
  -- another organizer's deal is never locked.
  select * into v_deal
  from public.deals d
  where d.id = v_deal_id
    and d.organizer_id = v_organizer_id
  for no key update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found',
      'message', 'We couldn''t find that listing.');
  end if;
  if v_deal.status <> 'published' then
    return jsonb_build_object('ok', false, 'code', 'not_editable',
      'message', 'This listing can''t be edited because it is '
        || case when v_deal.status in ('withdrawn', 'removed', 'expired') then v_deal.status else 'not live' end
        || '.');
  end if;

  -- Over is over: a deal whose end has passed is history, whether or not the
  -- expiry job has marked it yet (the same test as expire_organizer_listings).
  if v_deal.valid_until <= now() then
    return jsonb_build_object('ok', false, 'code', 'not_editable',
      'message', 'This listing has ended, so it can''t be edited.');
  end if;

  v_check := public.listing_validate_deal(
    p_input,
    case when v_deal.valid_from <= now() then v_deal.valid_from end,
    v_deal.valid_from
  );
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
  v_category_id := (v_values ->> 'categoryId')::uuid;
  v_from := (v_values ->> 'validFrom')::timestamptz;
  v_until := (v_values ->> 'validUntil')::timestamptz;
  v_terms := v_values ->> 'terms';
  v_note := v_values ->> 'eligibilityNote';

  v_changed := array_remove(array[
    case when v_title is distinct from v_deal.title then 'title' end,
    case when v_description is distinct from v_deal.description then 'description' end,
    case when v_url is distinct from v_deal.listing_url then 'listingUrl' end,
    case when v_venue_id is distinct from v_deal.venue_id
           or v_address is distinct from v_deal.street_address then 'location' end,
    case when v_category_id is distinct from v_deal.category_id then 'categoryId' end,
    case when v_from is distinct from v_deal.valid_from then 'validFrom' end,
    case when v_until is distinct from v_deal.valid_until then 'validUntil' end,
    case when v_terms is distinct from v_deal.terms then 'terms' end,
    case when v_note is distinct from v_deal.eligibility_note then 'eligibilityNote' end
  ], null);

  -- Nothing changed: succeed without touching the listing or the audit trail.
  if cardinality(v_changed) > 0 then
    update public.deals
    set title = v_title,
        description = v_description,
        listing_url = v_url,
        venue_id = v_venue_id,
        street_address = v_address,
        category_id = v_category_id,
        valid_from = v_from,
        valid_until = v_until,
        terms = v_terms,
        eligibility_note = v_note,
        updated_by = v_uid
    where id = v_deal_id;

    insert into public.audit_log (actor_profile_id, action, organizer_id, deal_id, details)
    values (
      v_uid, 'listing_updated', v_organizer_id, v_deal_id,
      jsonb_build_object(
        'listingType', 'deal',
        'title', v_title,
        'changedFields', to_jsonb(v_changed)
      )
    );
  end if;

  return jsonb_build_object('ok', true, 'listingId', v_deal_id,
    'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
end;
$$;

-- ── 8. Withdraw an event or a deal ──────────────────────────────────────────

-- Replaces the 2.2 version: 'deal' now works with the same semantics as 'event'
-- (idempotent, not_editable once removed or expired). The slot comes back only
-- for a listing published this week that has not started yet: an event's
-- earliest occurrence, or a deal's valid_from, must still be in the future. A
-- later withdrawal still succeeds, with slotRestored false.
create or replace function public.withdraw_organizer_listing(p_input jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_organizer_id uuid;
  v_listing_id uuid;
  v_type text;
  v_auth jsonb;
  v_event public.events%rowtype;
  v_deal public.deals%rowtype;
  v_status text;
  v_title text;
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
  v_listing_id := public.listing_parse_uuid(p_input ->> 'listingId');
  if v_organizer_id is null or v_listing_id is null then
    return jsonb_build_object('ok', false, 'code', 'validation',
      'message', 'organizerId and listingId must be UUIDs');
  end if;
  v_type := p_input ->> 'listingType';
  if v_type is null or v_type not in ('event', 'deal') then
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

  if v_type = 'event' then
    -- Only the organizer's own listing is locked; the ownership test is part
    -- of the SELECT so another organizer's or a Localist row is never locked.
    select * into v_event
    from public.events e
    where e.id = v_listing_id
      and e.organizer_id = v_organizer_id
      and e.source_type = 'amherst_connect'
    for no key update;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'not_found',
        'message', 'We couldn''t find that listing.');
    end if;
    v_status := v_event.status;
    v_title := v_event.title;
  else
    select * into v_deal
    from public.deals d
    where d.id = v_listing_id
      and d.organizer_id = v_organizer_id
    for no key update;
    if not found then
      return jsonb_build_object('ok', false, 'code', 'not_found',
        'message', 'We couldn''t find that listing.');
    end if;
    v_status := v_deal.status;
    v_title := v_deal.title;
  end if;

  if v_status = 'withdrawn' then
    return jsonb_build_object('ok', true, 'listingId', v_listing_id,
      'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
  end if;
  if v_status <> 'published' then
    return jsonb_build_object('ok', false, 'code', 'not_editable',
      'message', 'This listing can''t be withdrawn because it is '
        || case when v_status in ('removed', 'expired') then v_status else 'not live' end
        || '.');
  end if;

  if v_type = 'event' then
    perform set_config('amherst.listing_rpc', 'on', true);
    update public.events
    set status = 'withdrawn',
        status_changed_at = now(),
        status_changed_by = v_uid,
        status_reason = null,
        updated_by = v_uid,
        updated_at = now()
    where id = v_listing_id;
    perform set_config('amherst.listing_rpc', 'off', true);

    -- Only a listing published this week and not yet started gives its slot
    -- back; legacy events have no ledger row, which is fine.
    update public.organizer_publications
    set counts_toward_cap = false,
        released_at = now()
    where event_id = v_listing_id
      and counts_toward_cap
      and week_start = public.publication_week_start()
      and (select min(o.starts_at) from public.event_occurrences o where o.event_id = v_listing_id) > now();
  else
    update public.deals
    set status = 'withdrawn',
        status_changed_at = now(),
        status_changed_by = v_uid,
        status_reason = null,
        updated_by = v_uid
    where id = v_listing_id;

    update public.organizer_publications
    set counts_toward_cap = false,
        released_at = now()
    where deal_id = v_listing_id
      and counts_toward_cap
      and week_start = public.publication_week_start()
      and v_deal.valid_from > now();
  end if;
  get diagnostics v_restored = row_count;

  insert into public.audit_log (actor_profile_id, action, organizer_id, event_id, deal_id, details)
  values (
    v_uid, 'listing_withdrawn', v_organizer_id,
    case when v_type = 'event' then v_listing_id end,
    case when v_type = 'deal' then v_listing_id end,
    jsonb_build_object(
      'listingType', v_type,
      'title', v_title,
      'slotRestored', v_restored > 0
    )
  );

  return jsonb_build_object('ok', true, 'listingId', v_listing_id,
    'remainingThisWeek', public.organizer_remaining_this_week(v_organizer_id));
end;
$$;

-- ── 9. List an organizer's own listings (now with deals) ────────────────────

-- Same contract as the 2.2 version, now returning deals too. A deal item has
-- the event item's keys with startsAt = validFrom, endsAt = validUntil and
-- categoryIds = [categoryId], plus categoryId, validFrom, validUntil, terms and
-- eligibilityNote. Live first, then newest start first; up to 200 in all.
-- canEdit is false for a listing that has ended (an event's latest
-- coalesce(ends_at, starts_at), a deal's valid_until, at or before now), as
-- update_organizer_event and update_organizer_deal refuse it.
create or replace function public.list_my_organizer_listings(p_organizer_id uuid)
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
    select *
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
      union all
      select
        d.id,
        (d.status = 'published') as is_live,
        d.valid_from as starts_at,
        jsonb_build_object(
          'listingType', 'deal',
          'listingId', d.id,
          'status', case d.status when 'published' then 'live' else d.status end,
          'title', d.title,
          'description', d.description,
          'listingUrl', d.listing_url,
          'categoryId', d.category_id,
          'categoryIds', jsonb_build_array(d.category_id),
          'startsAt', d.valid_from,
          'endsAt', d.valid_until,
          'validFrom', d.valid_from,
          'validUntil', d.valid_until,
          'terms', d.terms,
          'eligibilityNote', d.eligibility_note,
          'location', jsonb_build_object(
            'venueId', d.venue_id,
            'venueName', v.name,
            'streetAddress', d.street_address
          ),
          'publishedAt', coalesce(p.published_at, d.created_at),
          'updatedAt', d.updated_at,
          'statusChangedAt', d.status_changed_at,
          'removalReason', case when d.status = 'removed' then d.status_reason end,
          'canEdit', d.status = 'published' and v_can_edit and d.valid_until > now(),
          'canWithdraw', d.status = 'published' and v_can_withdraw,
          -- Deals cannot be saved yet.
          'saveCount', 0
        ) as item
      from public.deals d
      left join public.venues v on v.id = d.venue_id
      left join public.organizer_publications p on p.deal_id = d.id
      where d.organizer_id = p_organizer_id
    ) u
    order by u.is_live desc, u.starts_at desc nulls last, u.id
    limit 200
  ) l;

  return v_result;
end;
$$;

-- ── 10. Student deal reads ──────────────────────────────────────────────────

-- Live deals for the Deals tab. Invoker rights: the deals policies decide what a
-- student can see (published, not yet ended, organizer not revoked, kill switch
-- on). Active deals first, then the ones ending soonest. Venue coordinates are
-- the venue's point; a typed address has none. The search matches the title,
-- description and organizer name; LIKE wildcards are matched literally.
create function public.deal_feed(
  p_category_slugs text[] default null,
  p_search text default null,
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  deal_id uuid,
  title text,
  description text,
  terms text,
  eligibility_note text,
  listing_url text,
  valid_from timestamptz,
  valid_until timestamptz,
  is_active boolean,
  category_id uuid,
  category_name text,
  category_slug text,
  organizer_id uuid,
  organizer_name text,
  venue_id uuid,
  venue_name text,
  address_line_1 text,
  street_address text,
  latitude double precision,
  longitude double precision
)
language sql
stable
set search_path = ''
as $$
  with params as (
    select
      -- Blank slugs are dropped; an empty list means all categories.
      (
        select array_agg(btrim(slug))
        from unnest(p_category_slugs) as slug
        where nullif(btrim(slug), '') is not null
      ) as category_slugs,
      '%' || replace(replace(replace(
        left(btrim(p_search), 100), '\', '\\'), '%', '\%'), '_', '\_') || '%' as search_pattern,
      nullif(btrim(p_search), '') is not null as has_search
  )
  select
    d.id, d.title, d.description, d.terms, d.eligibility_note, d.listing_url,
    d.valid_from, d.valid_until, (d.valid_from <= now()),
    c.id, c.name, c.slug,
    org.id, org.name,
    v.id, v.name, v.address_line_1, d.street_address,
    extensions.st_y(v.coordinates::extensions.geometry),
    extensions.st_x(v.coordinates::extensions.geometry)
  from public.deals d
  join public.categories c on c.id = d.category_id
  join public.organizers org on org.id = d.organizer_id
  left join public.venues v on v.id = d.venue_id
  cross join params p
  where (p.category_slugs is null or c.slug = any(p.category_slugs))
    and (
      not p.has_search
      or d.title ilike p.search_pattern
      or d.description ilike p.search_pattern
      or org.name ilike p.search_pattern
    )
  order by (d.valid_from <= now()) desc, d.valid_until, d.id
  limit least(greatest(coalesce(p_limit, 50), 1), 100)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

-- One deal with the same columns; no rows when it is not visible to the caller.
create function public.deal_details(p_deal_id uuid)
returns table (
  deal_id uuid,
  title text,
  description text,
  terms text,
  eligibility_note text,
  listing_url text,
  valid_from timestamptz,
  valid_until timestamptz,
  is_active boolean,
  category_id uuid,
  category_name text,
  category_slug text,
  organizer_id uuid,
  organizer_name text,
  venue_id uuid,
  venue_name text,
  address_line_1 text,
  street_address text,
  latitude double precision,
  longitude double precision
)
language sql
stable
set search_path = ''
as $$
  select
    d.id, d.title, d.description, d.terms, d.eligibility_note, d.listing_url,
    d.valid_from, d.valid_until, (d.valid_from <= now()),
    c.id, c.name, c.slug,
    org.id, org.name,
    v.id, v.name, v.address_line_1, d.street_address,
    extensions.st_y(v.coordinates::extensions.geometry),
    extensions.st_x(v.coordinates::extensions.geometry)
  from public.deals d
  join public.categories c on c.id = d.category_id
  join public.organizers org on org.id = d.organizer_id
  left join public.venues v on v.id = d.venue_id
  where d.id = p_deal_id
$$;

-- ── 11. Expiry ──────────────────────────────────────────────────────────────

-- Marks organizer listings that have ended as 'expired': an event once its
-- latest occurrence has ended (an occurrence without an end counts as ending
-- when it starts, like expire_past_events); a deal at valid_until. One
-- 'listing_expired' audit row per listing (no actor). The ledger is untouched,
-- so expiry never gives a slot back. Localist events are left to
-- expire_past_events. Returns how many listings expired. Run by the pg_cron job
-- below; also callable by the service role.
--
-- It works one organizer at a time and takes the same per-organizer lock as
-- publish, edit, withdraw and removal, but only if it is free. An organizer
-- that is busy (say, extending an event right now) is skipped and picked up by
-- the next run: a decision made from a snapshot cannot overwrite an edit that
-- commits a moment later. Once the lock is held the updates below are fresh
-- statements, so under READ COMMITTED they see everything committed so far.
create function public.expire_organizer_listings(p_at timestamptz default now())
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_organizer_id uuid;
  v_events integer;
  v_deals integer;
  v_total integer := 0;
begin
  -- Fresh per-statement snapshots are what make the re-check after the lock work.
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'expire_organizer_listings requires READ COMMITTED isolation'
      using errcode = '25001';
  end if;

  for v_organizer_id in
    select c.organizer_id
    from (
      select e.organizer_id
      from public.events e
      where e.source_type = 'amherst_connect'
        and e.organizer_id is not null
        and e.status = 'published'
        and (
          select max(coalesce(o.ends_at, o.starts_at))
          from public.event_occurrences o
          where o.event_id = e.id
        ) <= p_at
      union
      select d.organizer_id
      from public.deals d
      where d.status = 'published'
        and d.valid_until <= p_at
    ) c
    order by c.organizer_id
  loop
    -- Busy organizer: leave it for the next run (never wait, never deadlock).
    if not pg_try_advisory_xact_lock(hashtextextended('organizer_publications:' || v_organizer_id::text, 0)) then
      continue;
    end if;

    -- The flag keeps the generic event trigger from adding event_update rows
    -- next to the 'listing_expired' ones below.
    perform set_config('amherst.listing_rpc', 'on', true);
    with expired as (
      update public.events e
      set status = 'expired',
          status_changed_at = p_at,
          status_changed_by = null
      where e.organizer_id = v_organizer_id
        and e.source_type = 'amherst_connect'
        and e.status = 'published'
        and (
          select max(coalesce(o.ends_at, o.starts_at))
          from public.event_occurrences o
          where o.event_id = e.id
        ) <= p_at
      returning e.id, e.organizer_id, e.title
    )
    insert into public.audit_log (actor_profile_id, action, organizer_id, event_id, details)
    select null, 'listing_expired', x.organizer_id, x.id,
           jsonb_build_object('listingType', 'event', 'title', x.title)
    from expired x;
    get diagnostics v_events = row_count;
    perform set_config('amherst.listing_rpc', 'off', true);

    with expired as (
      update public.deals d
      set status = 'expired',
          status_changed_at = p_at,
          status_changed_by = null
      where d.organizer_id = v_organizer_id
        and d.status = 'published'
        and d.valid_until <= p_at
      returning d.id, d.organizer_id, d.title
    )
    insert into public.audit_log (actor_profile_id, action, organizer_id, deal_id, details)
    select null, 'listing_expired', x.organizer_id, x.id,
           jsonb_build_object('listingType', 'deal', 'title', x.title)
    from expired x;
    get diagnostics v_deals = row_count;

    v_total := v_total + v_events + v_deals;
  end loop;

  return v_total;
end;
$$;

revoke all on function public.expire_organizer_listings(timestamptz) from public, anon, authenticated;
grant execute on function public.expire_organizer_listings(timestamptz) to service_role;

-- pg_cron ships with Supabase (preloaded locally); the extension lives in
-- pg_catalog and the jobs in the cron schema. scheduling by name replaces any
-- earlier job of the same name, so re-running this migration is safe.
create extension if not exists pg_cron with schema pg_catalog;

select cron.schedule(
  'expire-organizer-listings',
  '*/5 * * * *',
  'select public.expire_organizer_listings();'
);

-- ── 12. Reviewer moderation ─────────────────────────────────────────────────

-- Remove one live organizer listing (an event or a deal) with a reason the
-- organizer can read in their listing list. Idempotent: a listing that is
-- already removed is returned as is. Other non-live listings are 55000 with the
-- current status as the HINT. Removal never gives a slot back and never touches
-- the organizer's membership or posting access.
create function public.reviewer_remove_listing(
  p_listing_type text,
  p_listing_id uuid,
  p_reason text
)
returns table (listing_type text, listing_id uuid, status text)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_reason text := public.listing_trim(coalesce(p_reason, ''));
  v_organizer_id uuid;
  v_status text;
begin
  if not public.is_content_reviewer() then
    raise exception 'reviewer_required' using errcode = '42501';
  end if;
  if p_listing_type is null or p_listing_type not in ('event', 'deal') then
    raise exception 'listing_type must be event or deal.'
      using errcode = '22023', hint = 'listing_type';
  end if;
  if char_length(v_reason) not between 1 and 1000 then
    raise exception 'Enter a removal reason (up to 1,000 characters).'
      using errcode = '22023', hint = 'reason';
  end if;

  if p_listing_type = 'event' then
    select e.organizer_id into v_organizer_id
    from public.events e
    where e.id = p_listing_id and e.source_type = 'amherst_connect' and e.organizer_id is not null;
  else
    select d.organizer_id into v_organizer_id
    from public.deals d
    where d.id = p_listing_id;
  end if;
  if v_organizer_id is null then
    raise exception 'Listing not found.' using errcode = 'P0002';
  end if;

  -- Orders this against the organizer's own publish, edit and withdraw calls.
  perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || v_organizer_id::text, 0));

  if p_listing_type = 'event' then
    select e.status into v_status from public.events e where e.id = p_listing_id for no key update;
  else
    select d.status into v_status from public.deals d where d.id = p_listing_id for no key update;
  end if;
  if v_status is null then
    raise exception 'Listing not found.' using errcode = 'P0002';
  end if;
  if v_status <> 'removed' then
    if v_status <> 'published' then
      raise exception 'Only a live listing can be removed.'
        using errcode = '55000', hint = v_status;
    end if;
    perform public.listing_apply_removal(p_listing_type, p_listing_id, v_reason);
  end if;

  return query select p_listing_type, p_listing_id, 'removed'::text;
end;
$$;

-- remove_organizer_event(p_event_id) from AC-101, kept for the reviewer portal.
-- Signature and error codes are unchanged; it now removes through the shared
-- path with a standard reason, so the event ends up 'removed' (it used to be
-- 'archived') and the audit row is 'listing_removed' (not 'event_update').
create or replace function public.remove_organizer_event(p_event_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_organizer_id uuid;
begin
  if not public.is_content_reviewer() then raise exception 'Reviewer access required' using errcode = '42501'; end if;
  select e.organizer_id into v_organizer_id
  from public.events e
  where e.id = p_event_id and e.organizer_id is not null and e.source_type = 'amherst_connect';
  if v_organizer_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || v_organizer_id::text, 0));
  end if;
  if v_organizer_id is null
     or not public.listing_apply_removal('event', p_event_id, 'Removed by a reviewer.') then
    raise exception 'Published organizer event not found' using errcode = 'P0002';
  end if;
end;
$$;

-- Organizer events a reviewer removed before this migration were archived by
-- the old remove_organizer_event (nothing else ever archived an Amherst
-- Connect event; Localist archiving is untouched). Turn them into 'removed' so
-- they show up in the organizer's list and the moderation list like any other
-- removal. No audit rows: the original removal already recorded one.
select set_config('amherst.listing_rpc', 'on', true);
update public.events
set status = 'removed',
    status_reason = coalesce(status_reason, 'Removed by a reviewer.'),
    status_changed_at = coalesce(status_changed_at, updated_at)
where source_type = 'amherst_connect'
  and organizer_id is not null
  and status = 'archived';
select set_config('amherst.listing_rpc', 'off', true);

-- Remove every live event and deal of one organizer in one go (a reviewer's
-- response to abuse). The organizer keeps its membership and its posting access
-- and can publish again; revoking is a separate action. Writes one
-- 'organizer_listings_removed' summary row after the per-listing rows. Returns
-- how many listings were removed.
create function public.reviewer_remove_organizer_listings(p_organizer_id uuid, p_reason text)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_reason text := public.listing_trim(coalesce(p_reason, ''));
  v_listing record;
  v_count integer := 0;
begin
  if not public.is_content_reviewer() then
    raise exception 'reviewer_required' using errcode = '42501';
  end if;
  if char_length(v_reason) not between 1 and 1000 then
    raise exception 'Enter a removal reason (up to 1,000 characters).'
      using errcode = '22023', hint = 'reason';
  end if;
  if not exists (select 1 from public.organizers o where o.id = p_organizer_id) then
    raise exception 'Organizer not found.' using errcode = 'P0002';
  end if;

  -- The organizer lock comes first, then events before deals in id order; the
  -- expiry job only try-locks the same key, so the two can never wait on each
  -- other.
  perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || p_organizer_id::text, 0));

  for v_listing in
    select 'event'::text as listing_type, e.id as listing_id, 1 as rank
    from public.events e
    where e.organizer_id = p_organizer_id and e.source_type = 'amherst_connect' and e.status = 'published'
    union all
    select 'deal', d.id, 2
    from public.deals d
    where d.organizer_id = p_organizer_id and d.status = 'published'
    order by 3, 2
  loop
    if public.listing_apply_removal(v_listing.listing_type, v_listing.listing_id, v_reason, true) then
      v_count := v_count + 1;
    end if;
  end loop;

  insert into public.audit_log (actor_profile_id, action, organizer_id, details)
  values (
    (select auth.uid()), 'organizer_listings_removed', p_organizer_id,
    jsonb_build_object('count', v_count, 'reason', v_reason)
  );

  return v_count;
end;
$$;

-- Every organizer event and deal for the moderation list. status is derived:
-- 'expired' for a published listing whose end has passed even before the
-- expiry job has run (an event: the latest end over its occurrences, or start
-- where there is no end; a deal: valid_until), 'hidden' for a live listing
-- students cannot see (its organizer's posting is revoked, or the kill switch
-- is off), else live / withdrawn / removed / expired. p_status filters on that
-- value. Deals report validFrom/validUntil
-- both as starts_at/ends_at and as valid_from/valid_until.
create function public.reviewer_list_listings(
  p_organizer_id uuid default null,
  p_status text default null,
  p_query text default null,
  p_limit integer default 200
)
returns table (
  listing_type text,
  listing_id uuid,
  organizer_id uuid,
  organizer_name text,
  title text,
  status text,
  starts_at timestamptz,
  ends_at timestamptz,
  valid_from timestamptz,
  valid_until timestamptz,
  published_at timestamptz,
  status_changed_at timestamptz,
  status_reason text,
  organizer_posting_revoked boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_enabled boolean := public.organizer_content_enabled();
  v_pattern text;
begin
  if not public.is_content_reviewer() then
    raise exception 'reviewer_required' using errcode = '42501';
  end if;
  if p_status is not null and p_status not in ('live', 'hidden', 'withdrawn', 'removed', 'expired') then
    raise exception 'Unknown listing status.' using errcode = '22023', hint = 'status';
  end if;
  if nullif(btrim(p_query), '') is not null then
    v_pattern := '%' || replace(replace(replace(
      left(btrim(p_query), 100), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  return query
  select r.*
  from (
    select
      'event'::text,
      e.id,
      e.organizer_id,
      org.name,
      e.title,
      case when e.status <> 'published' then e.status
           when (select max(coalesce(x.ends_at, x.starts_at))
                 from public.event_occurrences x where x.event_id = e.id) <= now() then 'expired'
           when org.posting_revoked_at is not null or not v_enabled then 'hidden'
           else 'live' end,
      oc.starts_at,
      oc.ends_at,
      null::timestamptz,
      null::timestamptz,
      coalesce(p.published_at, e.created_at),
      e.status_changed_at,
      e.status_reason,
      org.posting_revoked_at is not null
    from public.events e
    join public.organizers org on org.id = e.organizer_id
    left join lateral (
      select o.starts_at, o.ends_at
      from public.event_occurrences o
      where o.event_id = e.id
      order by o.starts_at, o.id
      limit 1
    ) oc on true
    left join public.organizer_publications p on p.event_id = e.id
    where e.source_type = 'amherst_connect'
      and e.status in ('published', 'withdrawn', 'removed', 'expired')
    union all
    select
      'deal'::text,
      d.id,
      d.organizer_id,
      org.name,
      d.title,
      case when d.status <> 'published' then d.status
           when d.valid_until <= now() then 'expired'
           when org.posting_revoked_at is not null or not v_enabled then 'hidden'
           else 'live' end,
      d.valid_from,
      d.valid_until,
      d.valid_from,
      d.valid_until,
      coalesce(p.published_at, d.created_at),
      d.status_changed_at,
      d.status_reason,
      org.posting_revoked_at is not null
    from public.deals d
    join public.organizers org on org.id = d.organizer_id
    left join public.organizer_publications p on p.deal_id = d.id
  ) as r(listing_type, listing_id, organizer_id, organizer_name, title, status, starts_at, ends_at,
         valid_from, valid_until, published_at, status_changed_at, status_reason, organizer_posting_revoked)
  where (p_organizer_id is null or r.organizer_id = p_organizer_id)
    and (p_status is null or r.status = p_status)
    and (v_pattern is null or r.title ilike v_pattern or r.organizer_name ilike v_pattern)
  order by r.published_at desc, r.listing_id
  limit least(greatest(coalesce(p_limit, 200), 1), 500);
end;
$$;

-- Sets an organizer's weekly cap. It applies immediately: the slots left this
-- week are the new cap minus what already counts, never below 0 (lowering the
-- cap below the current count does not remove any listing).
create function public.reviewer_set_weekly_cap(p_organizer_id uuid, p_weekly_cap integer)
returns table (organizer_id uuid, weekly_cap integer, remaining_this_week integer, updated_at timestamptz)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_uid uuid := (select auth.uid());
  v_previous integer;
  v_updated_at timestamptz;
begin
  if not public.is_content_reviewer() then
    raise exception 'reviewer_required' using errcode = '42501';
  end if;
  if p_weekly_cap is null or p_weekly_cap not between 0 and 50 then
    raise exception 'The weekly cap must be between 0 and 50.'
      using errcode = '22023', hint = 'weekly_cap';
  end if;
  if not exists (
    select 1 from public.organizers o where o.id = p_organizer_id and o.source_type = 'amherst_connect'
  ) then
    raise exception 'Organizer not found.' using errcode = 'P0002';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('organizer_publications:' || p_organizer_id::text, 0));

  select s.weekly_cap into v_previous
  from public.organizer_publishing_settings s
  where s.organizer_id = p_organizer_id;

  insert into public.organizer_publishing_settings (organizer_id, weekly_cap, updated_by)
  values (p_organizer_id, p_weekly_cap, v_uid)
  on conflict on constraint organizer_publishing_settings_pkey
  do update set weekly_cap = excluded.weekly_cap, updated_by = excluded.updated_by, updated_at = now()
  returning updated_at into v_updated_at;

  insert into public.audit_log (actor_profile_id, action, organizer_id, details)
  values (v_uid, 'weekly_cap_changed', p_organizer_id,
    jsonb_build_object('previous', v_previous, 'new', p_weekly_cap));

  return query select p_organizer_id, p_weekly_cap,
    public.organizer_remaining_this_week(p_organizer_id), v_updated_at;
end;
$$;

-- All app_config rows, with the name of whoever last changed each.
create function public.reviewer_list_app_config()
returns table (
  key text,
  value jsonb,
  description text,
  updated_at timestamptz,
  updated_by uuid,
  updated_by_name text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if not public.is_content_reviewer() then
    raise exception 'reviewer_required' using errcode = '42501';
  end if;
  return query
  select c.key, c.value, c.description, c.updated_at, c.updated_by, pr.display_name
  from public.app_config c
  left join public.profiles pr on pr.id = c.updated_by
  order by c.key;
end;
$$;

-- Changes one app_config value. Only these keys can be set:
--   organizer_content_enabled (true/false) - the kill switch,
--   localist_sync_enabled (true/false) - pauses the Localist sync,
--   default_weekly_cap (whole number 0..50) - cap for organizers with no setting.
-- Any reviewer may do this (there is no separate admin role yet).
create function public.reviewer_set_app_config(p_key text, p_value jsonb)
returns table (key text, value jsonb, updated_at timestamptz)
language plpgsql
volatile
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_uid uuid := (select auth.uid());
  v_previous jsonb;
  v_updated_at timestamptz;
begin
  if not public.is_content_reviewer() then
    raise exception 'reviewer_required' using errcode = '42501';
  end if;
  if p_key is null or p_key not in ('organizer_content_enabled', 'localist_sync_enabled', 'default_weekly_cap') then
    raise exception 'Unknown app_config key.' using errcode = '22023', hint = 'key';
  end if;
  if p_key = 'default_weekly_cap' then
    if p_value is null or jsonb_typeof(p_value) <> 'number'
       or (p_value #>> '{}')::numeric <> trunc((p_value #>> '{}')::numeric)
       or (p_value #>> '{}')::numeric not between 0 and 50 then
      raise exception 'default_weekly_cap must be a whole number from 0 to 50.'
        using errcode = '22023', hint = 'value';
    end if;
  elsif p_value is null or jsonb_typeof(p_value) <> 'boolean' then
    raise exception '% must be true or false.', p_key using errcode = '22023', hint = 'value';
  end if;

  select c.value into v_previous from public.app_config c where c.key = p_key for update;

  insert into public.app_config (key, value, description, updated_by)
  values (p_key, p_value, null, v_uid)
  on conflict on constraint app_config_pkey
  do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()
  returning updated_at into v_updated_at;

  insert into public.audit_log (actor_profile_id, action, details)
  values (v_uid, 'app_config_changed',
    jsonb_build_object('key', p_key, 'previous', v_previous, 'new', p_value));

  return query select p_key, p_value, v_updated_at;
end;
$$;

-- The audit trail of listing and moderation actions, newest first, with the
-- actor's name ('System' for the expiry job) and the listing's current title
-- (falling back to the title recorded when the row was written).
create function public.reviewer_list_listing_activity(
  p_organizer_id uuid default null,
  p_limit integer default 200
)
returns table (
  id uuid,
  created_at timestamptz,
  action text,
  actor_profile_id uuid,
  actor_name text,
  organizer_id uuid,
  organizer_name text,
  listing_type text,
  listing_id uuid,
  listing_title text,
  details jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if not public.is_content_reviewer() then
    raise exception 'reviewer_required' using errcode = '42501';
  end if;
  return query
  select
    a.id,
    a.created_at,
    a.action,
    a.actor_profile_id,
    case when a.actor_profile_id is null then 'System'
         else coalesce(pr.display_name, 'Unknown user') end,
    a.organizer_id,
    org.name,
    case when a.event_id is not null then 'event'
         when a.deal_id is not null then 'deal' end,
    coalesce(a.event_id, a.deal_id),
    coalesce(e.title, d.title, a.details ->> 'title'),
    a.details
  from public.audit_log a
  left join public.profiles pr on pr.id = a.actor_profile_id
  left join public.organizers org on org.id = a.organizer_id
  left join public.events e on e.id = a.event_id
  left join public.deals d on d.id = a.deal_id
  where a.action in (
      'listing_published', 'listing_updated', 'listing_withdrawn', 'listing_removed',
      'listing_expired', 'organizer_listings_removed', 'weekly_cap_changed', 'app_config_changed'
    )
    and (p_organizer_id is null or a.organizer_id = p_organizer_id)
  order by a.created_at desc, a.id
  limit least(greatest(coalesce(p_limit, 200), 1), 500);
end;
$$;

-- ── 13. Grants ──────────────────────────────────────────────────────────────

revoke all on function public.publish_organizer_deal(jsonb) from public, anon, authenticated;
revoke all on function public.update_organizer_deal(jsonb) from public, anon, authenticated;
revoke all on function public.deal_feed(text[], text, integer, integer) from public, anon, authenticated;
revoke all on function public.deal_details(uuid) from public, anon, authenticated;
revoke all on function public.reviewer_remove_listing(text, uuid, text) from public, anon, authenticated;
revoke all on function public.reviewer_remove_organizer_listings(uuid, text) from public, anon, authenticated;
revoke all on function public.reviewer_list_listings(uuid, text, text, integer) from public, anon, authenticated;
revoke all on function public.reviewer_set_weekly_cap(uuid, integer) from public, anon, authenticated;
revoke all on function public.reviewer_list_app_config() from public, anon, authenticated;
revoke all on function public.reviewer_set_app_config(text, jsonb) from public, anon, authenticated;
revoke all on function public.reviewer_list_listing_activity(uuid, integer) from public, anon, authenticated;

grant execute on function public.publish_organizer_deal(jsonb) to authenticated;
grant execute on function public.update_organizer_deal(jsonb) to authenticated;
grant execute on function public.deal_feed(text[], text, integer, integer) to authenticated;
grant execute on function public.deal_details(uuid) to authenticated;
grant execute on function public.reviewer_remove_listing(text, uuid, text) to authenticated;
grant execute on function public.reviewer_remove_organizer_listings(uuid, text) to authenticated;
grant execute on function public.reviewer_list_listings(uuid, text, text, integer) to authenticated;
grant execute on function public.reviewer_set_weekly_cap(uuid, integer) to authenticated;
grant execute on function public.reviewer_list_app_config() to authenticated;
grant execute on function public.reviewer_set_app_config(text, jsonb) to authenticated;
grant execute on function public.reviewer_list_listing_activity(uuid, integer) to authenticated;

commit;
