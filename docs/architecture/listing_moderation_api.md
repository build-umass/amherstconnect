# Listing moderation API (Task 2.3)

Reviewer-side contract for the reviewer portal (Task 5.3). Migration:
`202612020001_deals_moderation_expiry.sql`. Tests:
`supabase/tests/database/deals_moderation.test.sql`. The organizer side
(publishing, editing, withdrawing, deals, expiry rules) is in
`organizer_publishing_api.md`. The application, approval and revocation
operations are in `organizer_applications_api.md`.

This API lets a reviewer:

- remove one organizer event or deal, with a reason the organizer can read;
- remove all of an organizer's live listings in one call;
- list every organizer listing with a status that includes `hidden`;
- change an organizer's weekly cap;
- read and change the switches in `app_config`;
- read the audit trail of listing actions, with the actor's name.

It also describes the expiry job and the Localist sync switch, which reviewers
operate.

## Auth

Every reviewer function checks `is_content_reviewer()` inside the database and
fails with `42501` for anyone else. The portal's own role check is only a UI
guard. All of them are granted to `authenticated` (not `anon`).

**Any active reviewer can call every function here.** There is no admin role:
`content_reviewer_memberships.role` can only be `reviewer`. That includes
`reviewer_set_app_config`, so any reviewer can switch off organizer content
for everyone. The portal should confirm before it does.

Expected failures are Postgres errors (`error.code`, `error.message`,
`error.details`, `error.hint` in supabase-js), not `{ ok: false }` results.
The raise style is the same for every function:

| `code` | Meaning |
|---|---|
| `42501` | Not a reviewer (`reviewer_required`) |
| `P0002` | Not found |
| `22023` | A parameter is invalid; `hint` names it |
| `55000` | The listing is in the wrong state; `hint` is its status |

## Calling it (supabase-js)

```ts
// Remove one listing
const { data, error } = await supabase.rpc('reviewer_remove_listing', {
  p_listing_type: 'deal', // 'event' | 'deal'
  p_listing_id: listingId,
  p_reason: 'Misleading offer.',
});
if (error) {
  // error.code '42501' | 'P0002' | '22023' (error.hint 'listing_type' | 'reason')
  //            | '55000' (error.hint = the current status)
}
// data = [{ listing_type: 'deal', listing_id, status: 'removed' }]

// Moderation list: live and hidden listings of one organizer, matching "pizza"
const { data: listings } = await supabase.rpc('reviewer_list_listings', {
  p_organizer_id: organizerId, // optional
  p_status: 'live',            // optional: live | hidden | withdrawn | removed | expired
  p_query: 'pizza',            // optional
  p_limit: 200,                // optional, 1-500
});

// Turn the kill switch off
await supabase.rpc('reviewer_set_app_config', {
  p_key: 'organizer_content_enabled',
  p_value: false,
});
```

Functions that return `table (...)` come back from supabase-js as an array of
rows. `reviewer_remove_organizer_listings` returns a plain integer.

## Remove one listing: `reviewer_remove_listing`

```sql
reviewer_remove_listing(p_listing_type text, p_listing_id uuid, p_reason text)
returns table (listing_type text, listing_id uuid, status text)
```

| Parameter | Meaning |
|---|---|
| `p_listing_type` | `event` or `deal` |
| `p_listing_id` | `events.id` or `deals.id` |
| `p_reason` | Trimmed, 1 to 1,000 characters. The organizer reads it as `removalReason` in `list_my_organizer_listings` |

Returns one row `{ listing_type, listing_id, status: 'removed' }`.

Behaviour:

- Only an **organizer** listing can be removed: an `events` row with
  `source_type = 'amherst_connect'` and an organizer, or any deal. A Localist
  event, or an id that does not exist, is `P0002`.
- Only a `published` listing is removed. This includes a listing that is
  currently `hidden` (revoked organizer, kill switch off), because it is still
  `published`.
- **Idempotent.** A listing that is already `removed` returns the same row,
  changes nothing and writes no new audit row.
- Sets `status = 'removed'`, `status_reason` = the reason, `status_changed_at`
  = now and `status_changed_by` = the reviewer.
- Takes the organizer's publishing lock, so the removal is ordered against the
  organizer's own publish, edit and withdraw calls.
- **No slot comes back** (the ledger is untouched) and **posting access is never
  changed**: `organizer_memberships` and `organizers.posting_revoked_*` are not
  touched.
- Audit: one `audit_log` row, action `listing_removed`, actor = the reviewer,
  `event_id` or `deal_id` set, `details` `{ listingType, title, reason }`.
- The organizer is not emailed. Removal emails are deferred until Task 1.3's
  email outbox exists.

Errors (checked in this order):

| SQLSTATE | `message` | `hint` | When |
|---|---|---|---|
| `42501` | `reviewer_required` | | Caller is not a reviewer |
| `22023` | `listing_type must be event or deal.` | `listing_type` | Missing or another value |
| `22023` | `Enter a removal reason (up to 1,000 characters).` | `reason` | Empty after trimming, or longer than 1,000 |
| `P0002` | `Listing not found.` | | No such organizer listing |
| `55000` | `Only a live listing can be removed.` | The current status, such as `withdrawn` or `expired` | Not `published` and not already `removed` |

## `remove_organizer_event` (compatibility)

```sql
remove_organizer_event(p_event_id uuid) returns void
```

The AC-101 operation the portal already calls (PR #66). Signature and error
codes are unchanged; what it writes changed in 2.3:

| | Before 2.3 | Now |
|---|---|---|
| Event status | `archived` | `removed` |
| Reason | none | `Removed by a reviewer.` |
| Audit row | generic `event_update` (written by a trigger) | `listing_removed`, with `details` `{ listingType: 'event', title, reason }` |
| Shown to the organizer | not listed | listed as `removed` with that reason |

| SQLSTATE | `message` | When |
|---|---|---|
| `42501` | `Reviewer access required` | Caller is not a reviewer (note: not `reviewer_required`) |
| `P0002` | `Published organizer event not found` | No such organizer event, or it is not `published` (already removed, withdrawn, expired and so on) |

Events a reviewer removed through the old version (which archived them) are
converted to `removed` by the 2.3 migration, so they appear in the lists. Unlike `reviewer_remove_listing`, calling it again on a removed event is
`P0002`, not a no-op. A portal check that looked for an `event_update` audit
row after removal must look for `listing_removed` instead. New portal code
should call `reviewer_remove_listing` so it can send a reason.

## Remove all of an organizer's listings: `reviewer_remove_organizer_listings`

```sql
reviewer_remove_organizer_listings(p_organizer_id uuid, p_reason text) returns integer
```

Removes every `published` event (organizer events only) and every `published`
deal of one organizer, each with the same effects as `reviewer_remove_listing`
(same reason on all, one `listing_removed` audit row each, with `details.bulk =
true`), then writes one summary row. Returns how many listings were removed.

- **Does not revoke posting.** The organizer keeps its membership and its
  posting access (`organizer_memberships` and `organizers.posting_revoked_*`
  are not touched) and can publish again, using its normal weekly cap. Revoking
  is a separate action (Task 1.3).
- Withdrawn, removed and expired listings are left as they are.
- No slot comes back.
- Summary audit row: action `organizer_listings_removed`, actor = the reviewer,
  `organizer_id` set, no `event_id` or `deal_id`, `details` `{ count, reason }`.
  It is written after the per-listing rows, and also when the count is 0.

| SQLSTATE | `message` | `hint` | When |
|---|---|---|---|
| `42501` | `reviewer_required` | | Caller is not a reviewer |
| `22023` | `Enter a removal reason (up to 1,000 characters).` | `reason` | Empty after trimming, or longer than 1,000 |
| `P0002` | `Organizer not found.` | | No such organizer |

## List listings: `reviewer_list_listings`

```sql
reviewer_list_listings(
  p_organizer_id uuid default null,
  p_status text default null,
  p_query text default null,
  p_limit integer default 200
) returns table (
  listing_type text, listing_id uuid, organizer_id uuid, organizer_name text,
  title text, status text,
  starts_at timestamptz, ends_at timestamptz,
  valid_from timestamptz, valid_until timestamptz,
  published_at timestamptz, status_changed_at timestamptz, status_reason text,
  organizer_posting_revoked boolean
)
```

Use this for the portal's Listings tab instead of reading `events` directly: it
includes deals, derives the status and does not depend on table policies.

Rows: all organizer events (`source_type = 'amherst_connect'`, status
`published`, `withdrawn`, `removed` or `expired`) and all deals. Localist
events are not included.

| Parameter | Meaning |
|---|---|
| `p_organizer_id` | Only this organizer's listings |
| `p_status` | Filter on the derived `status` below. Anything but the five values is `22023` with `hint` `status` |
| `p_query` | Case-insensitive match anywhere in the title or organizer name. Trimmed and cut to 100 characters; `%` and `_` match literally. Blank means no filter |
| `p_limit` | 1 to 500, default 200 (null gives 200) |

Order: `published_at` newest first, then `listing_id`.

| Column | Meaning |
|---|---|
| `listing_type` | `event` or `deal` |
| `listing_id` | `events.id` or `deals.id` |
| `organizer_id`, `organizer_name` | The organizer |
| `title` | |
| `status` | Derived, see below |
| `starts_at`, `ends_at` | Event: the earliest occurrence's start and end (`ends_at` can be null). Deal: `valid_from` and `valid_until` |
| `valid_from`, `valid_until` | Deals only; null for events |
| `published_at` | `organizer_publications.published_at`, or the row's `created_at` when there is no ledger row |
| `status_changed_at` | Null until the status changes |
| `status_reason` | The removal reason when `status` is `removed`; null otherwise |
| `organizer_posting_revoked` | `organizers.posting_revoked_at` is set |

### Derived `status`

| `status` | Meaning |
|---|---|
| `live` | `published` and students can see it |
| `hidden` | `published`, but students cannot see it because the organizer's posting is revoked **or** the kill switch (`organizer_content_enabled`) is off. It comes back by itself when the cause is lifted |
| `withdrawn` | The organizer took it down |
| `removed` | A reviewer took it down (`status_reason` has the reason) |
| `expired` | It ended. Either the expiry job closed it, or it is still `published` but its end has already passed, so the job has not run yet (an event: the latest `ends_at`, or `starts_at` where there is none, over its occurrences is at or before now; a deal: `valid_until` is at or before now). This takes precedence over `hidden` |

`hidden` is a view only; no row stores it, and neither does the pre-sweep
`expired`: the row stays `published` until the job runs, and the `status`
filter (`p_status => 'expired'`) matches both. A `hidden` listing can still be
removed. To tell why it is hidden, use `organizer_posting_revoked` and
`reviewer_list_app_config`.

| SQLSTATE | `message` | `hint` | When |
|---|---|---|---|
| `42501` | `reviewer_required` | | Caller is not a reviewer |
| `22023` | `Unknown listing status.` | `status` | `p_status` is not one of the five values |

## Weekly cap: `reviewer_set_weekly_cap`

```sql
reviewer_set_weekly_cap(p_organizer_id uuid, p_weekly_cap integer)
returns table (organizer_id uuid, weekly_cap integer, remaining_this_week integer, updated_at timestamptz)
```

Sets `organizer_publishing_settings.weekly_cap` for an app organizer (creating
the row if it has none) and returns the new state.

- **Immediate.** `remaining_this_week` is the new cap minus the slots already
  used this week (events and deals together), **never below 0**. Raising the cap
  gives room at once. Lowering it below the number already used does not remove
  any listing; the organizer just cannot post until next week.
- **0 pauses posting.** Publishing then returns `weekly_cap_reached` with
  `Posting is paused for this organizer.`
- The week starts Monday 00:00 `America/New_York`.
- Takes the organizer's publishing lock, so it is ordered against its publish
  calls.
- Audit: action `weekly_cap_changed`, actor = the reviewer, `details`
  `{ previous, new }`. `previous` is null when the organizer had no settings
  row (it was using `default_weekly_cap`).

| SQLSTATE | `message` | `hint` | When |
|---|---|---|---|
| `42501` | `reviewer_required` | | Caller is not a reviewer |
| `22023` | `The weekly cap must be between 0 and 50.` | `weekly_cap` | Null or outside 0 to 50 |
| `P0002` | `Organizer not found.` | | No such organizer, or it is not an app-created organizer (`amherst_connect`) |

## App config

`app_config` holds the switches. Everyone signed in can read the table; changes
go through `reviewer_set_app_config` only.

### `reviewer_list_app_config`

```sql
reviewer_list_app_config()
returns table (key text, value jsonb, description text, updated_at timestamptz,
               updated_by uuid, updated_by_name text)
```

Every row, ordered by `key`. `updated_by_name` is the last editor's display name
(null when the row was never edited through the portal). Only `42501` can be
raised.

### `reviewer_set_app_config`

```sql
reviewer_set_app_config(p_key text, p_value jsonb)
returns table (key text, value jsonb, updated_at timestamptz)
```

Only these keys can be set:

| `p_key` | `p_value` | Effect |
|---|---|---|
| `organizer_content_enabled` | JSON `true` or `false` | The kill switch. `false` blocks publishing and editing and hides every organizer event and deal from students. **Reviewers still see them**: the policies that hide organizer events and deals (`events_hide_when_organizer_content_disabled`, `deals_hide_when_organizer_content_disabled`) let `is_content_reviewer()` through, so moderation keeps working while the switch is off. Withdrawing stays allowed. Localist events are not affected |
| `localist_sync_enabled` | JSON `true` or `false` | `false` pauses the UMass (Localist) sync (see below) |
| `default_weekly_cap` | JSON whole number 0 to 50 | The cap for organizers with no settings row. Organizers that have a cap set by a reviewer or at approval are not affected |

A missing row or a value of the wrong type counts as enabled for the two
switches (and as 3 for the cap), so a bad edit cannot silently turn things off.

- Audit: action `app_config_changed`, actor = the reviewer, no organizer,
  `details` `{ key, previous, new }`.
- Returns the key, the stored value and the update time.

| SQLSTATE | `message` | `hint` | When |
|---|---|---|---|
| `42501` | `reviewer_required` | | Caller is not a reviewer |
| `22023` | `Unknown app_config key.` | `key` | `p_key` is not one of the three |
| `22023` | `default_weekly_cap must be a whole number from 0 to 50.` | `value` | Not a whole number in range (including null and strings) |
| `22023` | `organizer_content_enabled must be true or false.` or `localist_sync_enabled must be true or false.` | `value` | Not a JSON boolean (including null and strings) |

## Activity: `reviewer_list_listing_activity`

```sql
reviewer_list_listing_activity(p_organizer_id uuid default null, p_limit integer default 200)
returns table (
  id uuid, created_at timestamptz, action text,
  actor_profile_id uuid, actor_name text,
  organizer_id uuid, organizer_name text,
  listing_type text, listing_id uuid, listing_title text,
  details jsonb
)
```

The audit trail of listing and moderation actions with names filled in, so the
portal does not need to read `audit_log` or `profiles` itself. Newest first
(then `id`); `p_limit` is 1 to 500, default 200; `p_organizer_id` limits it to
one organizer. Only `42501` can be raised.

`action` is one of these (other audit rows, such as application decisions, are
not returned; Task 1.3 owns those reads):

| `action` | Written by | `details` |
|---|---|---|
| `listing_published` | `publish_organizer_event`, `publish_organizer_deal` | `{ listingType, requestKey, weekStart, title }` |
| `listing_updated` | `update_organizer_event`, `update_organizer_deal` | `{ listingType, title, changedFields }` |
| `listing_withdrawn` | `withdraw_organizer_listing` | `{ listingType, title, slotRestored }` |
| `listing_removed` | `reviewer_remove_listing`, `remove_organizer_event`, bulk removal | `{ listingType, title, reason }`, plus `bulk: true` from bulk removal |
| `listing_expired` | the expiry job | `{ listingType, title }` |
| `organizer_listings_removed` | `reviewer_remove_organizer_listings` | `{ count, reason }` |
| `weekly_cap_changed` | `reviewer_set_weekly_cap` | `{ previous, new }` |
| `app_config_changed` | `reviewer_set_app_config` | `{ key, previous, new }` |

Columns:

| Column | Meaning |
|---|---|
| `id` | `audit_log.id` |
| `created_at` | When it happened |
| `actor_profile_id` | Null for the expiry job |
| `actor_name` | The actor's `profiles.display_name`; `System` when there is no actor (expiry); `Unknown user` if the profile no longer exists |
| `organizer_id`, `organizer_name` | Null for `app_config_changed` |
| `listing_type` | `event` or `deal`; null for rows about no single listing (`organizer_listings_removed`, `weekly_cap_changed`, `app_config_changed`) |
| `listing_id` | `events.id` or `deals.id`; null as above. The listing may no longer exist |
| `listing_title` | The listing's current title, else `details.title` from when the row was written |
| `details` | As in the table above |

## Expiry job

Organizer listings expire on their own; this is what writes `expired` and the
`listing_expired` audit rows (actor `System`). Rules (also in
`organizer_publishing_api.md`): an event expires when its latest occurrence
`ends_at` (an occurrence with no end counts as ending when it starts) is at or
before now, so the latest of the occurrences decides; a deal at `valid_until`;
only `published` listings; Localist events are left alone; no slot comes back.

The job works one organizer at a time and takes that organizer's publishing lock
(the one publish, edit, withdraw and removal take) only if it is free. An
organizer who is mid-edit, mid-publish or being removed is skipped, and the next
run (5 minutes later) picks them up, so an edit that moves an end time later
is never overwritten. Once a listing has ended it can no longer be edited
(`update_organizer_event` and `update_organizer_deal` return `not_editable`, and
`list_my_organizer_listings` reports `canEdit` false), even in the minutes before
the job marks it expired; an organizer can still withdraw it. It requires `READ COMMITTED` (the default). A manual run
may therefore return a smaller count than the number of ended listings if
someone is busy at that moment; run it again.

| | |
|---|---|
| Function | `public.expire_organizer_listings(p_at timestamptz default now()) returns integer` (the number of listings expired) |
| Job | `pg_cron` job `expire-organizer-listings`, schedule `*/5 * * * *`, command `select public.expire_organizer_listings();` |
| Access | Executable by `service_role` and the database owner only. Not by `authenticated` or `anon`, so the portal cannot call it |

Check that the job exists:

```sql
select jobname, schedule, command, active
from cron.job
where jobname = 'expire-organizer-listings';
-- recent runs: select * from cron.job_run_details order by start_time desc limit 10;
```

Run it by hand (SQL console as the database owner, or a service-role client):

```sql
select public.expire_organizer_listings();                       -- as of now
select public.expire_organizer_listings('2026-12-31T05:00:00Z'); -- as of a given time
```

```ts
const { data: expired } = await serviceRoleClient.rpc('expire_organizer_listings');
```

Passing `p_at` expires everything that had ended by that time and records
`p_at` as `status_changed_at`; use it only for tests and backfills. Running it
twice is harmless. The migration reschedules the job by name, so applying it
again does not create a second job.

## Localist sync switch

`app_config.localist_sync_enabled = false` pauses the UMass (Localist) sync.
Set it with `reviewer_set_app_config`. It does not hide anything: Localist
events already imported stay visible. It only stops new imports.

- **Database guard.** While it is false, `begin_localist_sync()` and
  `import_event_record(...)` for Localist and Campus Pulse runs fail with
  `55000` and the message `localist_sync_disabled`. A run that is already in
  progress is refused at its next record. Both are service-role functions, so
  this is a backstop, not something the portal calls.
- **Hosted sync script.** `scripts/import-localist-hosted.mjs` (through
  `runHostedSyncUnlessDisabled` in `scripts/importer/hosted-localist.mjs`)
  reads the flag first. Only the value `false` skips: a missing row or a
  non-boolean value means enabled. When skipped it creates no sync run and exits
  successfully (exit code 0), after logging:

  ```
  Localist sync skipped: disabled by app_config (localist_sync_enabled = false).
  ```

  It also writes `localist-sync-result.json` with `status` `skipped`, `reason`
  `sync disabled by app_config` and that message, and no stale-sync warning is
  raised for it.

## What the portal should change (Task 5.3)

- [ ] Switch the Remove action from `remove_organizer_event` to
  `reviewer_remove_listing` with a required reason field (1 to 1,000
  characters), for events and deals. Show `error.hint` for `22023` and the
  current status for `55000`.
- [ ] Use `reviewer_remove_organizer_listings` for a "remove all listings"
  action, with a reason. Say clearly that it does not revoke posting.
- [ ] Build the Listings tab from `reviewer_list_listings` (with its filters)
  instead of reading `events` directly. It covers deals and the removed,
  withdrawn and expired listings.
- [ ] Show the derived `hidden` status, and why (`organizer_posting_revoked`,
  or the kill switch from `reviewer_list_app_config`).
- [ ] Use `reviewer_list_listing_activity` for the activity view and for
  actor and organizer names, instead of reading `audit_log`.
- [ ] Add the weekly cap control with `reviewer_set_weekly_cap` (0 to 50; show
  the returned `remaining_this_week`).
- [ ] Add the app config panel with `reviewer_list_app_config` and
  `reviewer_set_app_config` for the three keys, with a confirmation for
  `organizer_content_enabled` and `localist_sync_enabled`.
- [ ] If the portal tests look for an `event_update` audit row after a removal,
  look for `listing_removed` now, and expect status `removed`, not `archived`.
