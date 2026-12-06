begin;

create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;
select no_plan();

-- Reviewer revocation, visibility, audit, and notification queue.

insert into auth.users (id, email) values
  ('62000000-0000-4000-8000-00000000000a', 'revocation-applicant@example.test'),
  ('62000000-0000-4000-8000-00000000000b', 'revocation-student@example.test'),
  ('62000000-0000-4000-8000-00000000000c', 'revocation-reviewer@example.test');

insert into public.profiles (id, display_name, role)
select id, 'Revocation test', 'student'
from auth.users
where id::text like '62000000-%';

insert into public.content_reviewer_memberships (profile_id)
values ('62000000-0000-4000-8000-00000000000c');

create function pg_temp.as_user(p_id text)
returns void language sql as $$
  select set_config('request.jwt.claim.sub', p_id, true);
$$;

create function pg_temp.publish_event(p_organizer_id uuid, p_title text)
returns jsonb language sql as $$
  select public.publish_organizer_event(jsonb_build_object(
    'organizerId', p_organizer_id,
    'requestKey', gen_random_uuid(),
    'title', p_title,
    'description', 'Revocation test event.',
    'listingUrl', null,
    'location', jsonb_build_object('venueId', 'c0000000-0000-4000-8000-000000000006', 'streetAddress', null),
    'categoryIds', jsonb_build_array('d0000000-0000-4000-8000-000000000005'),
    'startsAt', to_char((now() + interval '3 days') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'endsAt', null,
    'timezone', 'America/New_York'
  ));
$$;

create temp table revocation_fixture (
  application_id uuid,
  organizer_id uuid
);

grant select, insert, update on revocation_fixture to authenticated;

-- Applicant submits application.
set local role authenticated;
select pg_temp.as_user('62000000-0000-4000-8000-00000000000a');

insert into revocation_fixture (application_id)
select id from public.submit_organizer_application(
  'Revocation Test Organizer',
  'local_business',
  'Test Owner',
  'Owner',
  'https://example.test/revocation',
  null,
  'Testing organizer revocation.',
  true,
  true,
  'weekly',
  true
);

reset role;

reset role;

select is(
  (select count(*) from public.organizer_application_notifications
   where application_id = (select application_id from revocation_fixture)
     and notification_type = 'reviewer_new_application'),
  1::bigint,
  'submission queues one reviewer alert'
);

-- Reviewer approves.
set local role authenticated;
select pg_temp.as_user('62000000-0000-4000-8000-00000000000c');

update revocation_fixture f
set organizer_id = a.organizer_id
from public.approve_organizer_application(
  (select application_id from revocation_fixture)
) a;

reset role;

select is(
  (select count(*) from public.organizer_application_notifications
   where application_id = (select application_id from revocation_fixture)
     and notification_type = 'applicant_approved'),
  1::bigint,
  'approval queues one applicant decision notification'
);

-- Applicant has posting access before revocation.
select pg_temp.as_user('62000000-0000-4000-8000-00000000000a');

select ok(
  public.can_manage_organizer((select organizer_id from revocation_fixture)),
  'approved applicant can manage organizer'
);

select is(
  pg_temp.publish_event(
    (select organizer_id from revocation_fixture), 'Event before revocation'
  ) ->> 'ok',
  'true',
  'approved organizer can publish an event'
);

-- Ordinary users cannot revoke organizers.
select pg_temp.as_user('62000000-0000-4000-8000-00000000000b');

select throws_ok(
  $$select * from public.revoke_organizer(
      (select organizer_id from revocation_fixture),
      'Not authorized'
    )$$,
  '42501', null,
  'non-reviewer cannot revoke an organizer'
);

-- Reviewer must supply a reason.
select pg_temp.as_user('62000000-0000-4000-8000-00000000000c');

select throws_ok(
  $$select * from public.revoke_organizer(
      (select organizer_id from revocation_fixture),
      '   '
    )$$,
  '22023', null,
  'blank revocation reason is rejected'
);

select throws_ok(
  $$select * from public.revoke_organizer(
      (select organizer_id from revocation_fixture),
      repeat('x', 1001)
    )$$,
  '22023', null,
  'revocation reason longer than 1000 characters is rejected'
);

select results_eq(
  $$select status, revocation_reason
    from public.revoke_organizer(
      (select organizer_id from revocation_fixture),
      '  Repeated violations of event guidelines.  '
    )$$,
  $$values (
    'revoked'::text,
    'Repeated violations of event guidelines.'::text
  )$$,
  'reviewer revokes organizer with trimmed reason'
);

select throws_ok(
  $$select * from public.revoke_organizer(
      (select organizer_id from revocation_fixture),
      'Second attempt'
    )$$,
  '55000', null,
  'organizer cannot be revoked twice'
);

reset role;

select results_eq(
  $$select status, revocation_reason
    from public.organizer_applications
    where id = (select application_id from revocation_fixture)$$,
  $$values (
    'revoked'::text,
    'Repeated violations of event guidelines.'::text
  )$$,
  'application records revocation status and reason'
);

select ok(exists(
  select 1 from public.audit_log
  where action = 'organizer_revoked'
    and organizer_id = (select organizer_id from revocation_fixture)
    and actor_profile_id = '62000000-0000-4000-8000-00000000000c'
), 'organizer revocation is audited with reviewer identity');

select ok(exists(
  select 1 from public.audit_log
  where action = 'application_revoked'
    and organizer_application_id =
      (select application_id from revocation_fixture)
), 'application revocation transition is audited');

reset role;

select is(
  (select count(*) from public.organizer_application_notifications
   where application_id = (select application_id from revocation_fixture)
     and notification_type = 'applicant_revoked'
     and recipient_profile_id =
       '62000000-0000-4000-8000-00000000000a'),
  1::bigint,
  'revocation queues an applicant notification'
);

-- Applicant can see reason but cannot post.
set local role authenticated;
select pg_temp.as_user('62000000-0000-4000-8000-00000000000a');

select results_eq(
  $$select status, revocation_reason
    from public.my_organizer_applications
    where id = (select application_id from revocation_fixture)$$,
  $$values (
    'revoked'::text,
    'Repeated violations of event guidelines.'::text
  )$$,
  'applicant can read their own revocation reason'
);

select ok(
  not public.can_manage_organizer(
    (select organizer_id from revocation_fixture)
  ),
  'revoked applicant loses organizer management permission'
);

select results_eq(
  $$select can_post, posting_revocation_reason
    from public.my_organizer_access()
    where organizer_id = (select organizer_id from revocation_fixture)$$,
  $$values (
    false,
    'Repeated violations of event guidelines.'::text
  )$$,
  'mobile access model reports revoked posting permission and reason'
);

select is(
  pg_temp.publish_event(
    (select organizer_id from revocation_fixture), 'Event after revocation'
  ) ->> 'code',
  'posting_revoked',
  'revoked organizer cannot publish another event'
);

select * from finish();

rollback;
