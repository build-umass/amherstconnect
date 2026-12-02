begin;

-- AC-122: Record the reason on the application itself so its
-- original applicant can read it without accessing private organizer data.
alter table public.organizer_applications
  add column revocation_reason text;

grant select (revocation_reason)
  on public.organizer_applications to authenticated;

-- Preserve the existing applicant-safe columns and append the new reason.
create or replace view public.my_organizer_applications
with (security_invoker = true) as
select
  a.id,
  a.organizer_name,
  a.organizer_kind,
  a.contact_name,
  a.contact_role,
  a.affiliation_url,
  a.amherst_street_address,
  a.about,
  a.plans_events,
  a.plans_deals,
  a.estimated_posting_frequency,
  a.organizer_terms_accepted_at,
  a.status,
  a.approved_organizer_id,
  a.decided_at,
  a.rejection_reason,
  a.created_at,
  a.updated_at,
  a.revocation_reason
from public.organizer_applications a
where a.applicant_profile_id = (select auth.uid());

revoke all on public.my_organizer_applications from public, anon;
grant select on public.my_organizer_applications to authenticated;

-- Only reviewers may revoke approved organizers.
-- The organizer update and application transition are atomic.
create function public.revoke_organizer(
  p_organizer_id uuid,
  p_reason text
)
returns table (
  organizer_id uuid,
  status text,
  revocation_reason text,
  revoked_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reviewer uuid := (select auth.uid());
  v_reason text := btrim(coalesce(p_reason, ''));
  v_organizer public.organizers%rowtype;
  v_now timestamptz := now();
begin
  if not public.is_content_reviewer() then
    raise exception 'Reviewer access required.'
      using errcode = '42501';
  end if;

  if length(v_reason) not between 1 and 1000 then
    raise exception 'Enter a revocation reason (up to 1,000 characters).'
      using errcode = '22023', hint = 'reason';
  end if;

  select * into v_organizer
  from public.organizers o
  where o.id = p_organizer_id
  for update;

  if not found then
    raise exception 'Organizer not found.'
      using errcode = 'P0002';
  end if;

  if v_organizer.approved_at is null then
    raise exception 'Only approved organizers can be revoked.'
      using errcode = '55000';
  end if;

  if v_organizer.posting_revoked_at is not null then
    raise exception 'Organizer has already been revoked.'
      using errcode = '55000';
  end if;

  update public.organizers o
  set posting_revoked_at = v_now,
      posting_revoked_by = v_reviewer,
      posting_revocation_reason = v_reason
  where o.id = p_organizer_id;

  update public.organizer_applications a
  set status = 'revoked',
      revocation_reason = v_reason
  where a.approved_organizer_id = p_organizer_id
    and a.status = 'approved';

  -- Existing database triggers audit both the organizer revocation
  -- and the application status transition.

  return query
    select p_organizer_id, 'revoked'::text, v_reason, v_now;
end;
$$;

revoke all on function public.revoke_organizer(uuid, text)
  from public, anon, authenticated;

grant execute on function public.revoke_organizer(uuid, text)
  to authenticated;

commit;
