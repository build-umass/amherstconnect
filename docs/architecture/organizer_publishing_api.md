# Organizer publishing API (Tasks 2.1, 2.2 and 2.3)

Contract for the New listing form (Tasks 4.2 and 4.3), the organizer manage
screen, the Deals tab (Task 4.3) and the reviewer portal (Task 5.3). Migrations:
`202611300001_organizer_publishing_foundation.sql` (2.1),
`202612010001_organizer_listing_edits.sql` (2.2) and
`202612020001_deals_moderation_expiry.sql` (2.3).
Client code: `apps/mobile/src/services/supabaseListingRepository.ts`,
`apps/mobile/src/services/supabaseDealRepository.ts`,
`apps/mobile/src/services/listingForm.ts`, `apps/mobile/src/types/listing.ts`.
Builds on the applications and decisions in `organizer_applications_api.md`
and the membership model in `organizer_permissions.md`. The reviewer side
(removal, weekly cap, app config, activity) is in `listing_moderation_api.md`.

Listings (events and deals) are written only through SECURITY DEFINER functions
that check everything first, then write in one transaction:
`publish_organizer_event` (2.1), `update_organizer_event` and
`withdraw_organizer_listing` (2.2), and `publish_organizer_deal` and
`update_organizer_deal` (2.3; `withdraw_organizer_listing` now covers deals).
Organizers have no direct write path to `events` or `deals` (see Direct writes
below), so the table API cannot bypass validation, the weekly cap, the kill
switch or the audit trail. `list_my_organizer_listings` reads the organizer's
own events and deals for the manage screen. Students read live deals through
`deal_feed` and `deal_details` (see Student deal reads).

All operations need a signed-in Supabase user unless noted.

## Lifecycle

Events and deals share the same four statuses (`events.status`,
`deals.status`).

| Status | Meaning | Set by | State |
|---|---|---|---|
| Live (`published`) | Published, visible to students (see Kill switch and visibility for when it is hidden). Shown as `live` by `list_my_organizer_listings` | `publish_organizer_event`, `publish_organizer_deal` | Implemented |
| Withdrawn (`withdrawn`) | Organizer took it down | The organizer, with `withdraw_organizer_listing` | Implemented |
| Removed (`removed`) | A reviewer took it down, with a reason the organizer can read (`removalReason`) | A reviewer: `reviewer_remove_listing`, `reviewer_remove_organizer_listings`, `remove_organizer_event` | Implemented |
| Expired (`expired`) | The listing has ended | The system: the `expire_organizer_listings` job (see Expiry) | Implemented |

Publishing creates an `events` row (or a `deals` row) with
`status = 'published'`. Only a withdrawal of a listing published this week that has
not yet started gives the slot back; removal and expiry never do (see the week
and cap section).

Only a `published` listing can change status. A withdrawn listing stays
withdrawn if its time runs out, and a removed listing cannot be withdrawn.

`withdrawn`, `removed` and `expired` are real status values. Every student read
path allows an explicit list of statuses (events) or only `published` (deals),
so these three are hidden from students. Events that a reviewer removed
through `remove_organizer_event` before 2.3 were `archived`; the 2.3 migration
converts them to `removed` (reason `Removed by a reviewer.`, `status_changed_at`
set to the event's last update), so they show up in `list_my_organizer_listings`
and the reviewer list like any other removal. Localist events that were archived
are not touched.

## Direct writes are closed (2.2)

Since 2.2 the `authenticated` role has no direct INSERT or UPDATE on `events`:

- column INSERT grants revoked: `organizer_id, title, description,
  primary_category_id, registration_type, registration_url, is_free`;
- column UPDATE grants revoked: `title, description, primary_category_id,
  registration_type, registration_url, is_free`;
- policies `organizer_event_insert` and `organizer_event_update` dropped.

`organizer_event_read` stays, so members can still read their own events.
Task 2.1 had already narrowed `organizer_event_update` to drafts. There is no
direct write path left for drafts or published listings, so every write goes
through the RPCs in this document.

`public.deals` (2.3) never had one: `authenticated` has SELECT only and no
INSERT, UPDATE or DELETE, `anon` has nothing, and the SELECT policies let
students see only live deals (see Student deal reads). Members read their own
deals through `list_my_organizer_listings`, and reviewers through
`reviewer_list_listings`.

## Calling it (supabase-js)

```ts
const { data, error } = await supabase.rpc('publish_organizer_event', {
  p_input: {
    organizerId: 'b0000000-0000-4000-8000-000000000099',
    requestKey: crypto.randomUUID(), // make once per submission, reuse on every retry
    title: 'Poetry night',
    description: 'Open mic. Bring one poem, or just come to listen.',
    listingUrl: 'https://samplebookshop.example/poetry',
    location: { venueId: null, streetAddress: '3 Main St' },
    categoryIds: ['d0000000-0000-4000-8000-000000000002'], // Arts & Culture
    startsAt: '2026-12-05T23:00:00.000Z', // 6:00 PM New York
    endsAt: null,
    timezone: 'America/New_York',
  },
});
// data is a jsonb object, not an array:
//   { ok: true, listingId, remainingThisWeek }
//   { ok: false, code, message, fieldErrors? }
```

Expected failures come back in `data` with `ok: false`. `error` is set only
for unexpected database errors, which the app shows as `unknown`.

`createSupabaseListingRepository(rpc)` in `supabaseListingRepository.ts` wraps
this call and turns the result into a `PublishResult`. It is not yet wired
into the screens; `listings.ts` still returns the fixture repository.

### Read helpers

```ts
const { data: categories } = await supabase.rpc('listing_categories');
// [{ id, name, slug }] for the eight listing-selectable categories, by name

const { data: venues } = await supabase.rpc('search_listing_venues', {
  p_query: 'bookshop', p_limit: 10,
});
// [{ id, name, address_line_1 }]. Blank query gives []. Query is trimmed and
// cut to 100 characters. Limit 1-25, default 10. Matches name or first address
// line anywhere in the text; LIKE wildcards are matched literally.

const { data: context } = await supabase.rpc('organizer_publishing_context', {
  p_organizer_id: organizerId,
});
// { organizerId, organizerName, weeklyCap, remainingThisWeek, blockedCode }
```

- `blockedCode` is `null` when the organizer can post. Otherwise it is one of
  `organizer_content_disabled`, `posting_revoked`, `not_member`,
  `weekly_cap_reached`. When blocked, `remainingThisWeek` is 0.
- A user with no current membership of that organizer gets a Postgres error
  with `code` `42501` and `message` `not_member`. It is not an `ok: false`
  result. The repository turns it into a `ListingQueryError`.
- A signed-out client (the `anon` role) cannot reach the function at all:
  `anon` has no EXECUTE, so PostgREST returns a permission error (`42501`)
  before any function code runs. For `publish_organizer_event` the TypeScript
  repository maps that error to `unknown`, not `not_member`. The function's own
  `auth.uid() is null` branch is only reachable by an authenticated role whose
  token has no `sub` claim, which supabase-js does not produce.

**For the 4.2 screen swap.** When `blockedCode` is set,
`remainingThisWeek` is 0 even though the real reason is not the cap (revoked,
kill switch, not a member). The merged `NewListingScreen` ignores `blockedCode`
and would tell a revoked organizer, or everyone during the kill switch,
"You've used all your listings for this week." When wiring the screen to the
context, if `blockedCode` is non-null show `publishErrorMessage(blockedCode,
context)` and disable posting, instead of the remaining-count text.

## `PublishEventInput` → columns

| Input field | Column |
|---|---|
| `organizerId` | `events.organizer_id`, `organizer_publications.organizer_id` |
| `requestKey` | `organizer_publications.request_key` (not stored on `events`) |
| `title` | `events.title` (trimmed) |
| `description` | `events.description` (trimmed) |
| `listingUrl` | `events.source_url` (null when blank). Event Details shows it as the official link |
| `location.venueId` | `event_occurrences.venue_id`, `location_name` null. Map uses the venue's coordinates |
| `location.streetAddress` | `event_occurrences.location_name` (trimmed), `venue_id` null. No coordinates, so the listing stays off the Map until an admin sets `event_occurrences.coordinates` |
| `categoryIds[0]` | `events.primary_category_id` |
| `categoryIds` (all) | `event_categories` rows, duplicates removed. Categories are kept in the order given: each row's `created_at` is stamped one microsecond after the previous one, and `list_my_organizer_listings` orders by it. `categoryIds[0]` is the primary category |
| `startsAt` | `event_occurrences.starts_at` |
| `endsAt` | `event_occurrences.ends_at` (null allowed) |
| `timezone` | Must be `America/New_York`. Not stored; `events.timezone` is always set to it |

Set by the server, not the client: `events.status = 'published'`,
`visibility = 'public'`, `registration_type = 'none'`, `is_free = false`,
`source_type = 'amherst_connect'`, `created_by` and `updated_by` = the caller;
`event_occurrences.status = 'scheduled'`, `location_type = 'physical'`;
`organizer_publications.listing_type = 'event'`, `week_start`,
`published_by`, `counts_toward_cap = true`; one `audit_log` row with
action `listing_published` and the request key, week start and title in
`details`.

Editing (`update_organizer_event`) writes the same columns; see the edit
section below.

### Return shape

| Result | Fields |
|---|---|
| Success | `{ "ok": true, "listingId": uuid, "remainingThisWeek": int }`. `listingId` is `events.id` |
| Failure | `{ "ok": false, "code": text, "message": text }`, plus `"fieldErrors": { field: text }` for `validation` when there are field errors |

`fieldErrors` keys are input field names (`title`, `description`,
`listingUrl`, `location`, `categoryIds`, `startsAt`, `endsAt`; for deals
`categoryId`, `validFrom`, `validUntil`, `terms`, `eligibilityNote`).

`update_organizer_event`, `publish_organizer_deal`, `update_organizer_deal` and
`withdraw_organizer_listing` use the same return shape. For a deal,
`listingId` is `deals.id`.

## Error codes

Checks run in this order. The first failure is returned and nothing is
written.

| # | `code` | When | `message` (shown by the app) | UI |
|---|---|---|---|---|
| 1 | `validation` | Input is not a JSON object | `Send the listing as a JSON object.` | Generic |
| 2 | `validation` | `organizerId` or `requestKey` is not a UUID | `organizerId and requestKey must be UUIDs` | Generic |
| 3 | `not_member` | Authenticated role with no user id (`auth.uid()` is null). Not reachable from a signed-out supabase-js client, which gets a PostgREST `42501` permission error (mapped to `unknown`) because `anon` has no EXECUTE | `Sign in to post.` | Sign-in prompt |
| 4 | `organizer_content_disabled` | Kill switch off (`app_config.organizer_content_enabled` = false) | `Posting is temporarily unavailable.` | "Posting is paused for everyone right now." |
| 5 | `not_member` | No current membership of this organizer | `You are not a member of this organizer.` | "Your account isn't a member of this organizer..." |
| 6 | `posting_revoked` | `organizers.posting_revoked_at` is set | `Posting access for this organizer has been revoked.` | Revoked message with support email |
| 7 | `not_member` | Organizer not approved, not active, or not an app-created organizer | `This organizer is not approved to post.` | "Your account isn't a member..." |
| 8 | (replay) | Same `requestKey` already used by this organizer | Not an error. See idempotency | Success |
| 9 | `validation` | Any field fails (see table below) | `Some fields need changes.` plus `fieldErrors` | Message above the form, errors on fields |
| 10 | `weekly_cap_reached` | Cap used up this week | `This organizer has used all its listings for this week.`, or `Posting is paused for this organizer.` when the cap is 0 | "You've used all your listings for this week..." or "Posting is paused..." |

Check 8 runs after the authorization checks, so a revoked user still gets
their error, and it runs before field validation and the cap, so a replay
always returns the original listing.

The app adds two codes of its own, for failures that never reach the
database: `network` (`status` 0 or a network-like error, shown as "Couldn't
reach Amherst Connect...", retry with the same key) and `unknown` (any other
database error or unexpected response, shown as "Something went wrong...",
retry with the same key). Only `network` and `unknown` are retryable.

Read helpers raise errors instead of returning codes: `listing_categories`,
`search_listing_venues`, `organizer_publishing_context` and
`list_my_organizer_listings` return a Postgres error, which the repository
turns into `ListingQueryError`.

Codes used by the edit and withdraw functions (2.2, deals in 2.3). The
authorization checks (the same as publish checks 1-7, with the kill switch
check left out for withdrawing) come first. The messages are the SQL strings:

| `code` | When | `message` |
|---|---|---|
| `not_found` | No such event or deal, not this organizer's, not organizer-owned (Localist events), or no occurrence (event edit only) | `We couldn't find that listing.` |
| `not_editable` | Edit: status is not `published`, or the listing has ended (an event's latest `coalesce(ends_at, starts_at)`, a deal's `valid_until`, is at or before now). Withdraw: status is `removed`, `expired` or another non-live status | Edit: `This listing can't be edited because it is withdrawn.` (or `removed`, `expired`), `... because it is not live.` for any other status, or `This listing has ended, so it can't be edited.` Withdraw: `This listing can't be withdrawn because it is removed.` (or `expired`), `... because it is not live.` |

Publishing, editing and withdrawing raise a Postgres error `25001`
(`publish_organizer_deal requires READ COMMITTED isolation`, and the same for
the other functions) when called inside a stricter transaction. The per-organizer
lock only orders the cap check under READ COMMITTED, which is what PostgREST
uses, so supabase-js calls never hit it.

The `TypeScript` `ListingErrorCode` union includes both `not_found` and
`not_editable`.

## Validation: server vs client

Text is trimmed before checking. Lengths count characters. The server trims
with `listing_trim`, which strips the same characters as JavaScript `trim()`
(including NBSP, U+2000-U+200A, U+3000 and U+FEFF), so the two agree on blank
fields.

| Field | Server rule and message | Client rule (`listingForm.ts`) | Notes |
|---|---|---|---|
| `title` | Required, ≤ 120. `Add a title.` / `Keep the title to 120 characters or fewer.` | Same | Match |
| `description` | Required, ≤ 1,000. `Add a description.` / `Keep the description to 1,000 characters or fewer.` | Same | Match |
| `listingUrl` | Optional. Must be `https://`, no whitespace or userinfo, dotted host, port 1-65535, ≤ 2048. `Use a full link that starts with https://` | Same message. Host check uses `URL()`, then the app sends `new URL(link).href` | The server accepts ASCII hosts only: letters, digits, `.`, `_`, `~` and `-`. Clients must send the normalized `URL.href` (the app does). International domains therefore arrive as punycode: `https://例え.jp` is sent as `https://xn--r8jz45g.jp/`, a host is lowercased and a bare host gains a trailing slash. The 2048 limit applies to the normalized link, and the app shows the same `listingUrl` error if normalizing pushes it over. A raw non-ASCII host (`https://münchen.de`, `https://例え.jp`) is rejected by the server, as are look-alike, invisible, bidi and fullwidth characters (U+2044, U+00AD, U+202E, `＜`). The server also rejects: an empty port (`https://example.com:/x`), port 0 or more than 5 port digits (`:0`, `:000443`), an empty host (`https:///example.com/`), empty userinfo (`https://@example.com/`), an empty host label (`https://example..com/`), any whitespace including U+0085, and any other host character, so `https://evil.com"x.com/` and `https://a!b.com/` fail. A percent-escaped host such as `https://exa%2Ecom/` is decoded by `URL()` to `exa.com` and sent in that form, but a raw escape sent straight to the server fails. A link the client accepts but the server rejects comes back as the `listingUrl` field error. Blank is stored as null on both |
| `location` | Exactly one of venue or address. `Add a venue or address.`. Both set: `Choose a venue from the list or type an address.` | Same message. The client never sends both | Server-only: venue must exist, `venueId` not found gives the "Choose a venue" message |
| `location.streetAddress` | Server-only: ≤ 300. `Keep the address to 300 characters or fewer.` | None | **Server-only extra** |
| `categoryIds` | At least one. `Choose at least one category.` Unknown or not listing-selectable: `Choose from the listed categories.` | Same message for empty | **Server-only extras**: max 8 distinct (`Choose from the listed categories.`), max 50 array items |
| `startsAt` | Required. Must carry `Z` or an offset between -15:59 and +15:59 (anything else is the `Choose a start date and time.` field error, never an exception). Must be later than now minus 5 minutes (`That start time has passed. Choose a time in the future.`). Must be less than 400 days out (`Choose a start within the next year.`). Editing has the extra rules in the edit section | Required. Must be later than now, no grace period | **Server-only extra**: 400-day limit. Client is stricter on the past (see Known gaps) |
| `endsAt` | Optional. Must be a valid time after `startsAt` (`The end must be after the start.`). At most 30 days after start (`Keep the event to 30 days or fewer.`) | Both or neither (`Choose both an end date and time, or leave both empty.`). After start | **Server-only extra**: 30-day limit |
| `timezone` | Must be `America/New_York`. Only reported when there are no field errors: `Only America/New_York is supported.`, no `fieldErrors` | Always sent as `America/New_York` | Server-only |

Deal fields are in the next section.

## Validation: deals (2.3)

A deal uses one shared helper, `listing_validate_deal`, for publishing and
editing. Title, description, link and location follow the event rules exactly
(same messages, same limits, same server-only rejections for `listingUrl`;
`location.streetAddress` is also limited to 300 characters). A deal has no
`timezone` input: one in the request is ignored, and deals are always
`America/New_York`. `fieldErrors` keys are the input names below; the client
form maps `categoryId` onto its category picker (`categoryIds`).

| Field | Server rule and message | Client rule (`listingForm.ts`) | Notes |
|---|---|---|---|
| `title`, `description`, `listingUrl`, `location` | As for events | Same as for events | Match |
| `categoryId` | One listing-selectable category UUID. `Choose a category.` when missing or blank; `Choose from the listed categories.` when not a UUID, unknown or not selectable | At least one picked; a deal keeps the first. `Choose a category.` | Client sends `categoryId` = first picked category |
| `validFrom` | Required timestamp (`Z` or an offset). `Choose a start date.` when missing or unparseable. Not before the start of today in New York minus 5 minutes: `The deal can't start before today.` Less than 400 days out: `Choose a start within the next year.` | Date required (`Choose a start date.`), not before today in New York (`The deal can't start before today.`). Time optional, default 00:00 | **Server-only extra**: 400-day limit and the 5-minute grace |
| `validUntil` | Required (`Choose an end date.`). After `validFrom` (`The end must be after the start.`). In the future (`That end time has passed. Choose a time in the future.`). At most 366 days after `validFrom` (`Keep the deal to one year or less.`) | Date required (`Choose an end date.`), time optional, default 23:59. After the start. In the future (same message) | **Server-only extra**: 366-day limit. The after-start and 366-day checks need a valid `validFrom` |
| `terms` | Required, ≤ 1,000. `Add the deal terms.` / `Keep the terms to 1,000 characters or fewer.` | Required (`Add the deal terms.`) | **Server-only extra**: 1,000-character limit |
| `eligibilityNote` | Optional; null or blank is stored as null. ≤ 300: `Keep the eligibility note to 300 characters or fewer.` A non-string value gets the same message | Optional; blank becomes null | **Server-only extra**: 300-character limit |

Times are compared as instants. Only the checks that need a valid value run:
for example, an unparseable `validFrom` gives only `Choose a start date.`.

**Editing a deal in the form (for 4.3).** Pass the stored start through the same
option as for events: `prepareListing(draft, ids, now, { currentStartsAt })`,
where `currentStartsAt` is the deal's stored `validFrom` (ISO) and, for an event,
its `startsAt`. For a deal:

- A `validFrom` equal to it (as an instant) is accepted, even when it is before
  today, so a running deal can be edited without touching its start. The
  `validUntil` rules are unchanged (it must still be in the future).
- If the stored start is already at or before now and the form's `validFrom`
  differs, the field error is `This deal has started, so its start date can't
  change.` (the server's text).
- Otherwise the normal start rule applies. Without the option nothing changes.

### `PublishDealInput` → columns

| Input field | Column |
|---|---|
| `organizerId` | `deals.organizer_id`, `organizer_publications.organizer_id` |
| `requestKey` | `organizer_publications.request_key` (not stored on `deals`) |
| `title`, `description` | `deals.title`, `deals.description` (trimmed) |
| `listingUrl` | `deals.listing_url` (null when blank) |
| `location.venueId` | `deals.venue_id`, `street_address` null |
| `location.streetAddress` | `deals.street_address` (trimmed), `venue_id` null |
| `categoryId` | `deals.category_id` |
| `validFrom`, `validUntil` | `deals.valid_from`, `deals.valid_until` |
| `terms` | `deals.terms` (trimmed) |
| `eligibilityNote` | `deals.eligibility_note` (null when blank) |

Set by the server: `deals.status = 'published'`, `timezone` default
`America/New_York`, `created_by` and `updated_by` = the caller;
`organizer_publications.listing_type = 'deal'`, `deal_id`, `week_start`,
`published_by`, `counts_toward_cap = true`; one `audit_log` row with action
`listing_published`, `deal_id` set and `details`
`{ listingType: 'deal', requestKey, weekStart, title }`.

## Publish a deal (2.3)

```ts
const { data } = await supabase.rpc('publish_organizer_deal', {
  p_input: {
    organizerId: 'b0000000-0000-4000-8000-000000000099',
    requestKey: crypto.randomUUID(),
    title: '10% off for students',
    description: 'Show your student ID at the till.',
    listingUrl: null,
    location: { venueId: null, streetAddress: '3 Main St' },
    categoryId: 'd0000000-0000-4000-8000-000000000002',
    validFrom: '2026-12-05T05:00:00.000Z', // midnight New York
    validUntil: '2026-12-31T04:59:00.000Z',
    terms: 'One use per student. Not valid with other offers.',
    eligibilityNote: 'UMass students with a valid ID',
  },
});
// { ok: true, listingId, remainingThisWeek } or { ok: false, code, message, fieldErrors? }
```

Same flow, result shape and error codes as `publish_organizer_event`, in this
order (first failure returned, nothing written):

| # | `code` | When | `message` |
|---|---|---|---|
| 1 | `validation` | Input is not a JSON object | `Send the listing as a JSON object.` |
| 2 | `validation` | `organizerId` or `requestKey` is not a UUID | `organizerId and requestKey must be UUIDs` |
| 3-7 | `not_member` / `organizer_content_disabled` / `posting_revoked` | Same authorization as publish checks 3-7, kill switch included | As in the error code table |
| 8 | (replay) | `requestKey` already used by this organizer for a deal | Success with the original `listingId` |
| 8 | `validation` | `requestKey` already used for an event | `requestKey was already used for a different listing` |
| 8 | `validation` | `requestKey` used for a deal that no longer exists | `requestKey was already used for a listing that no longer exists` |
| 9 | `validation` | Any field fails (see the deal table) | `Some fields need changes.` plus `fieldErrors` |
| 10 | `weekly_cap_reached` | Cap used up this week | As in the error code table |

A deal takes one slot of the organizer's weekly cap, **shared with events**: a
cap of 3 allows any mix of three events and deals a week. Withdrawing a deal
published this week gives its slot back; removal and expiry never do.

## Update a deal (2.3)

```ts
const { data } = await supabase.rpc('update_organizer_deal', {
  p_input: {
    organizerId: 'b0000000-0000-4000-8000-000000000099',
    listingId: '<deals.id returned by publish>',
    title: '10% off for students',
    description: 'Show your student ID at the till.',
    listingUrl: null,
    location: { venueId: null, streetAddress: '3 Main St' },
    categoryId: 'd0000000-0000-4000-8000-000000000002',
    validFrom: '2026-12-05T05:00:00.000Z',
    validUntil: '2027-01-15T04:59:00.000Z',
    terms: 'One use per student. Not valid with other offers.',
    eligibilityNote: null,
  },
});
```

Input is `PublishDealInput` minus `requestKey`, plus `listingId` (`UpdateDealInput`
in `listing.ts`). A `requestKey` sent by mistake is ignored. Check order (first
failure returned, nothing written):

| # | `code` | When | `message` |
|---|---|---|---|
| 1 | `validation` | Input is not a JSON object | `Send the listing as a JSON object.` |
| 2 | `validation` | `organizerId` or `listingId` is not a UUID | `organizerId and listingId must be UUIDs` |
| 3-7 | `not_member` / `organizer_content_disabled` / `posting_revoked` | Same authorization as publish checks 3-7, kill switch included | As in the error code table |
| 8 | `not_found` | No such deal, or not this organizer's | `We couldn't find that listing.` |
| 9 | `not_editable` | Status is not `published` | See the codes table above |
| 10 | `not_editable` | The deal has ended: stored `valid_until` is at or before now | `This listing has ended, so it can't be edited.` |
| 11 | `validation` | Any field fails | `Some fields need changes.` plus `fieldErrors` |
| 12 | (no-op) | Nothing differs from the stored deal | Success, nothing written |

Edit rules mirror events:

- **Live only**, and everything is editable while live: `title`,
  `description`, `listingUrl`, `location`, `categoryId`, `validFrom`,
  `validUntil`, `terms`, `eligibilityNote`.
- **Ended deals are not editable.** A `published` deal whose `valid_until` is
  at or before now (the test the expiry job uses) returns `not_editable`
  even if the job has not marked it expired yet. Withdrawing it is still
  allowed until the job runs.
- **Only own rows are locked.** The row lock is taken only on a deal of this
  organizer, so another organizer's deal is never locked (it returns
  `not_found`). Withdraw does the same for events and deals.
- **Before the start** (stored `valid_from` is in the future), the rules are
  the same as publishing. Sending back the stored `validFrom` unchanged is
  always accepted by the "not before today" check.
- **Once the deal is active** (stored `valid_from` is at or before now),
  `validFrom` is locked:
  - `validFrom` must equal the stored value, otherwise field error
    `This deal has started, so its start date can't change.`;
  - the "not before today" and 400-day checks are skipped;
  - `validUntil` must still be in the future
    (`That end time has passed. Choose a time in the future.`), after the start
    and within 366 days of it, so an active deal can be extended or shortened
    but not moved into the past.
- **No slot is used** and `remainingThisWeek` is the current value.
- **No-op update writes nothing**, not even an audit row, and still returns
  `{ ok: true, ... }`.
- **Audit**: a change writes one `audit_log` row with action `listing_updated`,
  `deal_id` set and `details` `{ listingType: 'deal', title, changedFields }`.
  `changedFields` names, in this order: `title`, `description`, `listingUrl`,
  `location`, `categoryId`, `validFrom`, `validUntil`, `terms`,
  `eligibilityNote`. Only the changed ones appear.

## Update an event (2.2)

```ts
const { data } = await supabase.rpc('update_organizer_event', {
  p_input: {
    organizerId: 'b0000000-0000-4000-8000-000000000099',
    listingId: '<events.id returned by publish>',
    title: 'Poetry night',
    description: 'Open mic. Bring one poem, or just come to listen.',
    listingUrl: null,
    location: { venueId: null, streetAddress: '3 Main St' },
    categoryIds: ['d0000000-0000-4000-8000-000000000002'],
    startsAt: '2026-12-05T23:00:00.000Z',
    endsAt: null,
    timezone: 'America/New_York',
  },
});
// { ok: true, listingId, remainingThisWeek } or { ok: false, code, message, fieldErrors? }
```

Input is `PublishEventInput` minus `requestKey`, plus `listingId` (the
`events.id` of the listing). A `requestKey` sent by mistake is ignored.
Every other field follows the publishing rules and column mapping above.

Check order (first failure returned, nothing written):

| # | `code` | When | `message` |
|---|---|---|---|
| 1 | `validation` | Input is not a JSON object | `Send the listing as a JSON object.` |
| 2 | `validation` | `organizerId` or `listingId` is not a UUID | `organizerId and listingId must be UUIDs` |
| 3-7 | `not_member` / `organizer_content_disabled` / `posting_revoked` | Same authorization as publish checks 3-7, kill switch included | As in the error code table |
| 8 | `not_found` | No such event, not this organizer's, or not organizer-owned | `We couldn't find that listing.` |
| 9 | `not_editable` | Status is not `published` | See the codes table above |
| 10 | `not_found` | Event has no occurrence (should not happen) | `We couldn't find that listing.` |
| 11 | `not_editable` | The listing has ended: the latest `coalesce(ends_at, starts_at)` over its occurrences is at or before now | `This listing has ended, so it can't be edited.` |
| 12 | `validation` | `timezone` is not `America/New_York` (no field errors) | `Only America/New_York is supported.` |
| 13 | `validation` | Any field fails (see edit rules) | `Some fields need changes.` plus `fieldErrors` |
| 14 | (no-op) | Nothing differs from the stored listing | Success, nothing written |

Edit rules:

- **Live only.** Only status `published` can be edited. Once a listing is
  withdrawn, removed or expired it cannot be edited again.
- **Ended listings are not editable.** A `published` event whose latest
  occurrence has ended (`coalesce(ends_at, starts_at) <= now()`, the test the
  expiry job uses) returns `not_editable` with `This listing has ended, so it
  can't be edited.` Withdrawing it is still allowed until the job marks it
  expired. A started event that is still running stays editable under the
  rules below.
- **Everything is editable while live**: `title`, `description`, `listingUrl`,
  `location`, `categoryIds` and `startsAt` / `endsAt`. Changing only the
  order of `categoryIds` counts as a change, because the first category is the
  primary one.
- **Before the start**, the field rules are the same as publishing, including
  the 5-minute grace on `startsAt` and the 400-day and 30-day limits. Sending
  back the stored start unchanged is always accepted.
- **Once the event has started** (its stored `starts_at` is at or before now),
  the start time is locked:
  - `startsAt` must equal the stored start, otherwise field error
    `This event has started, so its start time can't change.`;
  - the 400-day and past-start checks are skipped;
  - `endsAt` is required and must still be in the future. A missing or null
    `endsAt` gives field error `An event that has started needs an end time in
    the future.` (otherwise dropping the end would make the event count as
    ended on the spot), and a past one gives `The end must be in the future.`.
    The other `endsAt` rules still apply (`The end must be after the start.`,
    `Keep the event to 30 days or fewer.`).
- **Changing the location clears the pin.** When `location` is in the changed
  fields, `event_occurrences.coordinates` is set to null so a geocoded old
  address does not keep its pin (readers use `coalesce(o.coordinates,
  v.coordinates)`). A chosen venue then shows the venue's point, and a street
  address stays off the Map until an admin sets coordinates again. An edit
  that leaves the location alone keeps the coordinates.
- **Only own rows are locked.** The row lock (`for no key update`) is taken
  only on an event of this organizer with `source_type = 'amherst_connect'`, so
  another organizer's or a Localist event is never locked; it returns
  `not_found`. Withdraw does the same.
- **No slot is used.** `organizer_publications` is not changed and
  `remainingThisWeek` is the current value.
- **No-op update writes nothing**: when every field matches the stored
  listing, the row, the occurrence and the audit trail are untouched, and the
  call still returns `{ ok: true, ... }`.
- **Audit**: a change writes one `audit_log` row with action `listing_updated`
  and `details` `{ listingType: 'event', title, changedFields }`. `changedFields`
  is a list of these names, in this order: `title`, `description`,
  `listingUrl`, `location` (venue or address), `categoryIds`, `startsAt`,
  `endsAt`. Only the changed ones appear.

## Withdraw a listing (2.2)

```ts
const { data } = await supabase.rpc('withdraw_organizer_listing', {
  p_input: {
    organizerId: 'b0000000-0000-4000-8000-000000000099',
    listingType: 'event', // 'event' | 'deal'
    listingId: '<events.id, or deals.id for a deal>',
  },
});
// { ok: true, listingId, remainingThisWeek } or { ok: false, code, message }
```

Check order (first failure returned, nothing written):

| # | `code` | When | `message` |
|---|---|---|---|
| 1 | `validation` | Input is not a JSON object | `Send the listing as a JSON object.` |
| 2 | `validation` | `organizerId` or `listingId` is not a UUID | `organizerId and listingId must be UUIDs` |
| 3 | `validation` | `listingType` is missing or not `event` or `deal` | `listingType must be event or deal` |
| 4 | `not_member` / `posting_revoked` | Same authorization as publish checks 3-7, **without** the kill switch | As in the error code table |
| 5 | `not_found` | No such event or deal of that type, not this organizer's, or (events) not organizer-owned | `We couldn't find that listing.` |
| 6 | (idempotent) | Already `withdrawn` | Success, nothing written |
| 7 | `not_editable` | Status is `removed`, `expired` or another non-live status | See the codes table above |

- **The kill switch does not block withdrawing.** Organizers can always take a
  listing down while it is on.
- **Revoked organizers cannot withdraw.** A revoked organizer gets
  `posting_revoked`, even for a listing that is already withdrawn.
- **Idempotent.** Withdrawing an already-withdrawn listing returns `ok` with
  the current `remainingThisWeek` and writes nothing.
- **Effects** of a first withdrawal: `events.status` (or `deals.status`) =
  `'withdrawn'`, `status_changed_at` and `status_changed_by` set,
  `status_reason` cleared.
- **Slot.** The slot comes back only if the listing was published this week
  and has not yet started: its `organizer_publications` row (found by
  `event_id` or `deal_id`) has `counts_toward_cap` set and `week_start` equal
  to the current week, and the listing's start is later than now (an event: the
  earliest `event_occurrences.starts_at`; a deal: `valid_from`). Then
  `counts_toward_cap` becomes false and `released_at` is set. A listing from an
  earlier week, or one that has already started, can still be withdrawn but
  gives nothing back (`slotRestored` is false). Removal and expiry never give a
  slot back.
- **Audit**: one `audit_log` row with action `listing_withdrawn`, `event_id` or
  `deal_id` set, and `details` `{ listingType, title, slotRestored }` (`event`
  or `deal`), where `slotRestored` is true only when a slot was released.

## My listings (2.2)

```ts
const { data } = await supabase.rpc('list_my_organizer_listings', {
  p_organizer_id: 'b0000000-0000-4000-8000-000000000099',
});
// jsonb array of items (not { ok }). Up to 200 items.
```

Any current member can read the list, including members of an organizer whose
posting was revoked (they see their listings but cannot change them). A
signed-out caller, or a user with no current membership, gets a Postgres error
raised by the function with `code` `42501` and `message` `not_member`. It is
not returned as data.

The organizer's own events (`source_type = 'amherst_connect'`, status
`published`, `withdrawn`, `removed` or `expired`; drafts and other statuses are
left out) and all of its deals are listed together. Order: live first, then
start newest first (an event's `startsAt`, a deal's `validFrom`; nulls last),
then `id`. At most 200 items in all.

Item shape (one object per listing):

| Key | Type | Meaning |
|---|---|---|
| `listingType` | `'event' \| 'deal'` | |
| `listingId` | uuid | `events.id` or `deals.id` |
| `status` | `'live' \| 'withdrawn' \| 'removed' \| 'expired'` | `events.status` `published` is shown as `live`; the others are shown as they are |
| `title` | text | `events.title` |
| `description` | text | `events.description` |
| `listingUrl` | text or null | `events.source_url`, or `deals.listing_url` |
| `categoryIds` | uuid[] | Primary category first, then the rest in stored order. A deal: `[categoryId]` |
| `startsAt` | timestamptz | Start of the earliest occurrence. A deal: `validFrom` |
| `endsAt` | timestamptz or null | End of the earliest occurrence. A deal: `validUntil` |
| `location` | object | `{ venueId, venueName, streetAddress }`. `venueName` comes from the venue; `streetAddress` is `event_occurrences.location_name` (a deal: `deals.street_address`) |
| `publishedAt` | timestamptz | `organizer_publications.published_at`, or the row's `created_at` when there is no ledger row |
| `updatedAt` | timestamptz | `events.updated_at` or `deals.updated_at` |
| `statusChangedAt` | timestamptz or null | `status_changed_at`; null until the status changes |
| `removalReason` | text or null | `status_reason`, only when `status` is `removed`; otherwise null |
| `canEdit` | boolean | Status is `published`, the listing has not ended (an event's latest `coalesce(ends_at, starts_at)`, a deal's `valid_until`, is in the future), the caller can manage the organizer, and the kill switch is on |
| `canWithdraw` | boolean | Status is `published` and the caller can manage the organizer. The kill switch does not matter |
| `saveCount` | int | Number of `bookmarks` rows for this event. A deal: always 0 (deals cannot be saved yet) |

Deal items (`listingType: 'deal'`) have these extra keys:

| Key | Type | Meaning |
|---|---|---|
| `categoryId` | uuid | `deals.category_id` |
| `validFrom` | timestamptz | `deals.valid_from` (same as `startsAt`) |
| `validUntil` | timestamptz | `deals.valid_until` (same as `endsAt`) |
| `terms` | text | `deals.terms` |
| `eligibilityNote` | text or null | `deals.eligibility_note` |

A listing hidden from students (revoked organizer, kill switch off) still shows
as `live` here; `hidden` is a reviewer view (`reviewer_list_listings`).

`canEdit` and `canWithdraw` are for showing buttons only. The edit and withdraw
functions check everything again. While the kill switch is off, `canEdit` is
false and `canWithdraw` can still be true.

## Repository methods (2.2, 2.3)

`supabaseListingRepository.ts` (and the fixture repository in
`listingRepository.ts`) has these methods on `ListingRepository`:

- `publishDeal(input: PublishDealInput): Promise<PublishResult>`. Calls
  `publish_organizer_deal` with `{ p_input: input }`.
- `updateEvent(input: UpdateEventInput): Promise<PublishResult>`. Calls
  `update_organizer_event` with `{ p_input: input }`. `UpdateEventInput` is
  `PublishEventInput` minus `requestKey`, plus `listingId`.
- `updateDeal(input: UpdateDealInput): Promise<PublishResult>` (2.3). Calls
  `update_organizer_deal` with `{ p_input: input }`. `UpdateDealInput` is
  `PublishDealInput` minus `requestKey`, plus `listingId`.
- `withdrawListing(input: WithdrawListingInput): Promise<PublishResult>`.
  Calls `withdraw_organizer_listing` with `{ p_input: input }`; `listingType` is
  `event` or `deal`. Withdrawing twice is fine; a listing published this week
  that has not yet started gives its slot back.
- `listMyListings(organizerId: string): Promise<OrganizerListing[]>`. Calls
  `list_my_organizer_listings` with `{ p_organizer_id: organizerId }`.
  A database error throws `ListingQueryError` with the message
  `Could not load your listings: <message>`. A non-array response throws
  `Could not load your listings: unexpected response`. Malformed rows are
  skipped, not fatal. Deal items keep `validFrom`, `validUntil`, `terms`,
  `eligibilityNote` and `categoryId` (optional fields on `OrganizerListing`).

`publishDeal`, `updateEvent`, `updateDeal` and `withdrawListing` never throw. Their results go through the
same mapping as `publishEvent`: a fetch failure is `network`, any other
failure is `unknown`, and `ok: false` results keep their `code`, `message` and
`fieldErrors`.

## Idempotency

- `requestKey` is a UUID the client makes once per submission and reuses on
  every retry. It is unique per organizer (`organizer_publications`, unique
  `(organizer_id, request_key)`).
- A replay with a key already used by this organizer returns
  `{ ok: true, listingId, remainingThisWeek }`, where `listingId` is the
  original event (or deal) and `remainingThisWeek` is current. The body is not compared,
  so a replay with different content still returns the original listing.
- **Replay after withdraw.** The replay does not check the listing's status.
  If the listing was withdrawn after it was published, a retry with the same
  `requestKey` still returns `ok: true` with that `listingId`. It does not
  publish again and does not give a slot back.
- A key used for the other kind of listing returns `validation` with
  `requestKey was already used for a different listing`: a deal key sent to
  `publish_organizer_event`, or an event key sent to `publish_organizer_deal`.
  A key whose event or deal row no longer exists returns `validation` with
  `requestKey was already used for a listing that no longer exists`.
- Replays still need an authorized caller and an enabled kill switch.
- Failed attempts don't use up the key. Every failure is returned before any
  write, so the same key can be sent again after the user fixes the form.
- Publishing, editing and withdrawing take a per-organizer advisory lock, so
  two of these calls for the same organizer don't interleave around the cap
  check.
- The authorization checks (signed in, kill switch, membership, posting
  access, approved organizer) run after that lock, so a call that waited on it
  sees a revocation or kill-switch change that committed in the meantime. They
  take `FOR SHARE` locks on the kill-switch row, the organizer row and the
  membership row, in that order, so a revocation or kill-switch change that
  starts after the checks waits until the call commits. A revocation that
  also removes listings in the same transaction should take the organizer's
  advisory lock (`hashtextextended('organizer_publications:' || id, 0)`)
  before updating those rows, so it can't deadlock with a publish.

## Week boundary and cap

- The week starts Monday 00:00 `America/New_York`, computed by
  `publication_week_start()`. It is set on each ledger row at publish time.
- `remainingThisWeek` = cap − the number of ledger rows with this week's
  `week_start` and `counts_toward_cap`, floored at 0. Earlier weeks don't count.
- The cap comes from `organizer_publishing_settings.weekly_cap` (set on
  approval, 0-50). If an organizer has no settings row, it uses
  `app_config.default_weekly_cap` (default 3, clamped to 0-50).
- A cap of 0 pauses posting. The app shows "Posting is paused for your
  organization."
- Events and deals share one cap: both write ledger rows to
  `organizer_publications` (`listing_type` `event` or `deal`).
- Editing uses no slot. Withdrawing gives a slot back only for a listing
  published this week that has not yet started (see Withdraw a listing). Removal and expiry never do.
- A reviewer can change an organizer's cap at any time
  (`reviewer_set_weekly_cap`, see `listing_moderation_api.md`); it applies at
  once.

## Expiry (2.3)

Listings expire on their own:

- **Events** (organizer events only, never Localist) expire when they end: the
  latest over all occurrences of `ends_at`, or of `starts_at` for an occurrence
  with no end (`max(coalesce(ends_at, starts_at))`, the same rule as
  `expire_past_events`). So an event whose earlier occurrence has an end time
  and whose later occurrence has none lasts until that later start. Once that
  time is at or before now the event becomes `expired`.
- **Deals** expire at `valid_until`.

`expire_organizer_listings(p_at timestamptz default now())` does the work. It
sets `status = 'expired'`, `status_changed_at` = `p_at`, `status_changed_by`
null, and writes one `audit_log` row per listing (action `listing_expired`, no
actor, `details` `{ listingType, title }`). Only `published` listings are
touched, so a withdrawn or removed listing never turns `expired`. **Expiry never
gives a slot back**: the ledger is left alone.

It works one organizer at a time and takes the organizer's publishing lock (the
one publish, edit, withdraw and removal use) only if it is free. An organizer
who is in the middle of an edit, publish, withdrawal or removal is skipped for
that run and picked up by the next one (5 minutes later), so an edit that
extends an event's end time is never overwritten by a stale expiry. Once the
lock is held the due listings are looked up again, so edits that already
committed are respected. It requires `READ COMMITTED` (the default; `pg_cron`
uses it).

A `pg_cron` job named `expire-organizer-listings` runs it every 5 minutes
(`*/5 * * * *`). A listing's status flips on the next run, so a just-ended
listing can stay `published` (shown as `live` in the manage list) for up to
about five minutes. A deal is already hidden from students from `valid_until`
by the read policy (see Student deal reads). The function is executable by
`service_role` only; running it by hand is described in
`listing_moderation_api.md`.

## Kill switch and visibility (2.3)

With `app_config.organizer_content_enabled = false`:

- **Blocks publishing and editing**: `publish_organizer_event`,
  `update_organizer_event`, `publish_organizer_deal` and `update_organizer_deal`
  return `organizer_content_disabled`. `canEdit` is false in
  `list_my_organizer_listings`.
- **Every organizer event and deal is hidden from students.** A restrictive policy
  on `events` (`events_hide_when_organizer_content_disabled`, organizer events
  only) and one on `deals` (`deals_hide_when_organizer_content_disabled`) apply
  to every student read. Both let reviewers (`is_content_reviewer()`) through,
  so a reviewer can still read organizer events and deals directly while the
  switch is off. Localist events stay visible. The listings keep their
  status (`published`), and come back when the switch is turned on.
- **Withdrawing is still allowed**, so organizers can always take a listing
  down.

A revoked organizer is read-only: publish, edit and withdraw return
`posting_revoked`, and its events **and deals** are hidden from students
(`organizer_event_visibility` for events, `deals_hide_revoked_organizers` for
deals). Saved-event reminders also skip hidden events: an event of a revoked
organizer, or an organizer event while the switch is off, produces no
reminder, is not claimed by `claim_saved_event_deliveries` (so its delivery
attempts are not used up while it is hidden, and it is sent once the event is
visible again only if the reminder was already queued and the occurrence has
not started by then), and a reminder already claimed is no longer sent.

Reviewers see these listings as `hidden` in `reviewer_list_listings` (or
`expired`, once their end has passed).

## Student deal reads (2.3)

For the Deals tab (Task 4.3). Both functions are SECURITY INVOKER and granted
to `authenticated`; row-level security on `deals` decides what a student can
see:

- `deals_student_read`: `status = 'published'` and `valid_until > now()`;
- `deals_hide_revoked_organizers`: the organizer's posting is not revoked;
- `deals_hide_when_organizer_content_disabled`: the kill switch is on.

```ts
const { data: deals } = await supabase.rpc('deal_feed', {
  p_category_slugs: ['food-drink'], // optional; null or [] means all
  p_search: 'pizza',                // optional
  p_limit: 50,                      // 1-100, default 50
  p_offset: 0,
});
const { data: one } = await supabase.rpc('deal_details', { p_deal_id: id });
// one is an array: [] when the deal is not visible
```

Columns of each row (the same for both functions):

| Column | Type | Notes |
|---|---|---|
| `deal_id` | uuid | `deals.id` |
| `title`, `description`, `terms` | text | |
| `eligibility_note` | text or null | |
| `listing_url` | text or null | |
| `valid_from`, `valid_until` | timestamptz | |
| `is_active` | boolean | `valid_from <= now()`. A deal that starts later is listed with `false` |
| `category_id`, `category_name`, `category_slug` | uuid, text, text | |
| `organizer_id`, `organizer_name` | uuid, text | |
| `venue_id`, `venue_name`, `address_line_1` | uuid, text, text | Null for a typed address |
| `street_address` | text or null | Null for a venue deal |
| `latitude`, `longitude` | double precision or null | The venue's point; null for a typed address or a venue without coordinates |

`deal_feed` filters: `p_category_slugs` keeps deals in any of those categories
(blank slugs are dropped; an empty list or null means all); `p_search` matches
the title, description or organizer name anywhere in the text, trimmed and cut
to 100 characters, with `%` and `_` matched literally. Order: active deals
first (`valid_from <= now()`), then `valid_until` soonest, then `deal_id`.
`p_limit` is clamped to 1-100 (null gives 50); a negative or null `p_offset` is
0. `deal_details` returns zero rows for a deal that does not exist or that the
student cannot see.

TypeScript: `createSupabaseDealRepository(rpc)` in `supabaseDealRepository.ts`
returns

- `listDeals(filters?: { categorySlugs?: string[]; search?: string; limit?: number; offset?: number }): Promise<DealListing[]>`
  (calls `deal_feed`; the limit is clamped to 1-100, default 50);
- `getDealById(id: string): Promise<DealListing | null>` (calls `deal_details`;
  an id that is not a UUID returns `null` without calling the database).

`DealListing` (in `listing.ts`) is the camelCase of the columns above
(`dealId`, `eligibilityNote`, `listingUrl`, `validFrom`, `validUntil`,
`isActive`, `categoryId`, `categoryName`, `categorySlug`, `organizerId`,
`organizerName`, `venueId`, `venueName`, `addressLine1`, `streetAddress`,
`latitude`, `longitude`). A database error throws `DealQueryError` with
`Could not load deals: <message>` or `Could not load the deal: <message>`, and
a non-array response throws the same prefix with `unexpected response`.
Malformed rows are skipped. The Deals screen (`useDeals`) still returns mock
data until Task 4.3 swaps it.

## Seeded demo organizer

Local seed data only:

| Item | Value |
|---|---|
| Organizer | `b0000000-0000-4000-8000-000000000099`, "Sample Bookshop", cap 3 |
| Manager | `seed.organizer@example.test` / `password123` |
| Reviewer | `seed.reviewer@example.test` / `password123` |

## Known gaps

- Removal emails are not sent. A reviewer removal only writes the audit row
  and the organizer sees the reason in `list_my_organizer_listings`. Email
  waits for Task 1.3's `email_outbox`.
- Deals cannot be saved by students yet, so a deal's `saveCount` is always 0.
- The Deals screen still uses the mock data. Task 4.3 swaps it for
  `createSupabaseDealRepository`.
- Server-only limits (address length, category count, 400-day start window,
  30-day event duration, 366-day deal validity, 1,000-character terms,
  300-character eligibility note, venue existence) come back as `fieldErrors`
  after a round trip. The form can add matching client checks later if wanted.
- The server allows a start up to 5 minutes in the past, to absorb phone clock
  skew. The form is stricter, so users never see the difference.
