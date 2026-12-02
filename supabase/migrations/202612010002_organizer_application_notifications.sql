begin;

-- AC-122: Private queue for organizer-application alerts and
-- applicant decision emails.
--
-- SMTP delivery is a separate deployment concern.
-- These records allow a trusted worker to deliver notifications.

create table public.organizer_application_notifications (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null
    references public.organizer_applications(id) on delete cascade,
  recipient_profile_id uuid references public.profiles(id),
  notification_type text not null check (
    notification_type in (
      'reviewer_new_application',
      'applicant_approved',
      'applicant_rejected',
      'applicant_revoked'
    )
  ),
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (application_id, notification_type),
  constraint application_notification_recipient check (
    (notification_type = 'reviewer_new_application'
      and recipient_profile_id is null)
    or
    (notification_type <> 'reviewer_new_application'
      and recipient_profile_id is not null)
  )
);

create index organizer_application_notifications_pending_idx
  on public.organizer_application_notifications(created_at)
  where delivered_at is null;

alter table public.organizer_application_notifications
  enable row level security;

revoke all on public.organizer_application_notifications
  from public, anon, authenticated;

grant select, update
  on public.organizer_application_notifications to service_role;

-- Database-owned trigger; clients cannot insert notifications.
create function public.queue_organizer_application_notifications()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.status = 'pending' then
      insert into public.organizer_application_notifications (
        application_id, notification_type
      )
      values (new.id, 'reviewer_new_application')
      on conflict do nothing;
    end if;

  elsif tg_op = 'UPDATE' then
    if old.status is distinct from new.status
       and new.status in ('approved', 'rejected', 'revoked') then

      insert into public.organizer_application_notifications (
        application_id, recipient_profile_id, notification_type
      )
      values (
        new.id,
        new.applicant_profile_id,
        'applicant_' || new.status
      )
      on conflict do nothing;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.queue_organizer_application_notifications()
  from public, anon, authenticated;

create trigger organizer_application_new_alert
after insert on public.organizer_applications
for each row
execute function public.queue_organizer_application_notifications();

create trigger organizer_application_decision_alert
after update of status on public.organizer_applications
for each row
when (old.status is distinct from new.status)
execute function public.queue_organizer_application_notifications();

commit;
