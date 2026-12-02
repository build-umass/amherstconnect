begin;

-- AC-122: Reviewer-only access to new application alerts.
-- No direct client access to the private delivery queue.

create function public.reviewer_list_application_alerts(
  p_limit integer default 50
)
returns table (
  notification_id uuid,
  application_id uuid,
  organizer_name text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_content_reviewer() then
    raise exception 'Reviewer access required.'
      using errcode = '42501';
  end if;

  return query
    select n.id, n.application_id, a.organizer_name, n.created_at
    from public.organizer_application_notifications n
    join public.organizer_applications a
      on a.id = n.application_id
    where n.notification_type = 'reviewer_new_application'
      and a.status = 'pending'
    order by n.created_at desc, n.id desc
    limit least(greatest(coalesce(p_limit, 50), 1), 100);
end;
$$;

revoke all on function public.reviewer_list_application_alerts(integer)
  from public, anon, authenticated;

grant execute on function public.reviewer_list_application_alerts(integer)
  to authenticated;

commit;
