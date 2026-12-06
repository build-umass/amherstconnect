# Organizer publishing API (Tasks 2.1 and 2.2)

Contract for the New listing form (Tasks 4.2 and 4.3), the organizer manage
screen and the reviewer portal (Task 5.3). Migrations:
`202611300001_organizer_publishing_foundation.sql` (2.1) and
`202612010001_organizer_listing_edits.sql` (2.2).
Client code: `apps/mobile/src/services/supabaseListingRepository.ts`,
`apps/mobile/src/services/listingForm.ts`, `apps/mobile/src/types/listing.ts`.
Builds on the applications and decisions in `organizer_applications_api.md`
and the membership model in `organizer_permissions.md`.

Listings are written only through SECURITY DEFINER functions that check
everything first, then write in one transaction: `publish_organizer_event`
(2.1), and `update_organizer_event` and `withdraw_organizer_listing` (2.2).
Organizers have no direct write path to `events` (see Direct writes below), so
the table API cannot bypass validation, the weekly cap, the kill switch or the
audit trail. `list_my_organizer_listings` (2.2) reads the organizer's own
listings for the manage screen.

All operations need a signed-in Supabase user unless noted.

## Lifecycle

| Status | Meaning | In 2.1 / 2.2 |
|---|---|---|
| Live (`published`) | Published, visible to students. Shown as `live` by `list_my_organizer_listings` | Implemented |
| Withdrawn (`withdrawn`) | Organizer took it down (`withdraw_organizer_listing`) | Implemented (2.2) |
| Removed (`removed`) | A reviewer removed it | Status value exists (2.2). Until 2.3, `remove_organizer_event` (AC-101) still writes `archived`, so nothing writes `removed` yet (see Known gaps) |
| Expired (`expired`) | Past its end | Status value exists (2.2); nothing sets it yet |

Publishing creates an `events` row with `status = 'published'`. Only a
withdrawal of a listing published this week that has not yet started gives the slot back; removal and expiry never do
(see the week and cap section).

`withdrawn`, `removed` and `expired` are real `events.status` values (2.2).
Every student read path allows an explicit list of statuses, so these three are
hidden from students without changing those policies. Listings of a revoked
organizer are hidden from students by `organizer_event_visibility` (AC-101).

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
`listingUrl`, `location`, `categoryIds`, `startsAt`, `endsAt`).

`update_organizer_event` and `withdraw_organizer_listing` use the same return
shape.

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

Codes used by the edit and withdraw functions (2.2). The authorization checks
(the same as publish checks 1-7, with the kill switch check left out for
withdrawing) come first. The messages are the SQL strings:

| `code` | When | `message` |
|---|---|---|
| `not_found` | No such event, not this organizer's, not organizer-owned (Localist events), no occurrence (edit only), or a deal (withdraw only, until 2.3) | `We couldn't find that listing.` |
| `not_editable` | Edit: status is not `published`, or the listing has ended. Withdraw: status is `removed`, `expired` or another non-live status | Edit: `This listing can't be edited because it is withdrawn.` (or `removed`, `expired`), `... because it is not live.` for any other status, or `This listing has ended, so it can't be edited.` Withdraw: `This listing can't be withdrawn because it is removed.` (or `expired`), `... because it is not live.` |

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

Deal fields (`validFrom`, `validUntil`, `terms`, `eligibilityNote`) are in the
draft section below, not yet implemented.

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
    listingType: 'event', // 'event' | 'deal'; deals arrive in 2.3
    listingId: '<events.id>',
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
| 5 | `not_found` | `listingType` is `deal` (until 2.3) | `We couldn't find that listing.` |
| 6 | `not_found` | No such event, not this organizer's, or not organizer-owned | `We couldn't find that listing.` |
| 7 | (idempotent) | Already `withdrawn` | Success, nothing written |
| 8 | `not_editable` | Status is `removed`, `expired` or another non-live status | See the codes table above |

- **The kill switch does not block withdrawing.** Organizers can always take a
  listing down while it is on.
- **Revoked organizers cannot withdraw.** A revoked organizer gets
  `posting_revoked`, even for a listing that is already withdrawn.
- **Idempotent.** Withdrawing an already-withdrawn listing returns `ok` with
  the current `remainingThisWeek` and writes nothing.
- **Effects** of a first withdrawal: `events.status = 'withdrawn'`,
  `status_changed_at` and `status_changed_by` set, `status_reason` cleared.
- **Slot.** The slot comes back only if the listing was published this week
  and has not yet started: its `organizer_publications` row has
  `counts_toward_cap` set and `week_start` equal to the current week, and the
  earliest `event_occurrences.starts_at` of the event is later than now. Then
  `counts_toward_cap` becomes false and `released_at` is set. A listing from an
  earlier week, or one that has already started, can still be withdrawn but
  gives nothing back (`slotRestored` is false). Removal and expiry never give a
  slot back.
- **Audit**: one `audit_log` row with action `listing_withdrawn` and `details`
  `{ listingType: 'event', title, slotRestored }`, where `slotRestored` is true
  only when a slot was released.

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

Only the organizer's own events with `source_type = 'amherst_connect'` and
status `published`, `withdrawn`, `removed` or `expired` are listed (drafts and
other statuses are left out). Order: live first, then start time newest first
(nulls last), then `id`.

Item shape (one object per listing):

| Key | Type | Meaning |
|---|---|---|
| `listingType` | `'event'` | Always `event` until 2.3 |
| `listingId` | uuid | `events.id` |
| `status` | `'live' \| 'withdrawn' \| 'removed' \| 'expired'` | `events.status` `published` is shown as `live`; the others are shown as they are |
| `title` | text | `events.title` |
| `description` | text | `events.description` |
| `listingUrl` | text or null | `events.source_url` |
| `categoryIds` | uuid[] | Primary category first, then the rest in stored order |
| `startsAt` | timestamptz | Start of the earliest occurrence |
| `endsAt` | timestamptz or null | End of the earliest occurrence |
| `location` | object | `{ venueId, venueName, streetAddress }`. `venueName` comes from the venue; `streetAddress` is `event_occurrences.location_name` |
| `publishedAt` | timestamptz | `organizer_publications.published_at`, or `events.created_at` when there is no ledger row |
| `updatedAt` | timestamptz | `events.updated_at` |
| `statusChangedAt` | timestamptz or null | `events.status_changed_at`; null until the status changes |
| `removalReason` | text or null | `events.status_reason`, only when `status` is `removed`; otherwise null |
| `canEdit` | boolean | Status is `published`, the listing has not ended (latest `coalesce(ends_at, starts_at)` is in the future), the caller can manage the organizer, and the kill switch is on |
| `canWithdraw` | boolean | Status is `published` and the caller can manage the organizer. The kill switch does not matter |
| `saveCount` | int | Number of `bookmarks` rows for this event |

`canEdit` and `canWithdraw` are for showing buttons only. The edit and withdraw
functions check everything again. While the kill switch is off, `canEdit` is
false and `canWithdraw` can still be true.

## Repository methods (2.2)

`supabaseListingRepository.ts` (and the fixture repository in
`listingRepository.ts`) adds three methods to `ListingRepository`:

- `updateEvent(input: UpdateEventInput): Promise<PublishResult>`. Calls
  `update_organizer_event` with `{ p_input: input }`. `UpdateEventInput` is
  `PublishEventInput` minus `requestKey`, plus `listingId`.
- `withdrawListing(input: WithdrawListingInput): Promise<PublishResult>`.
  Calls `withdraw_organizer_listing` with `{ p_input: input }`. Withdrawing
  twice is fine; a listing published this week that has not yet started gives
  its slot back.
- `listMyListings(organizerId: string): Promise<OrganizerListing[]>`. Calls
  `list_my_organizer_listings` with `{ p_organizer_id: organizerId }`.
  A database error throws `ListingQueryError` with the message
  `Could not load your listings: <message>`. A non-array response throws
  `Could not load your listings: unexpected response`. Malformed rows are
  skipped, not fatal.

`updateEvent` and `withdrawListing` never throw. Their results go through the
same mapping as `publishEvent`: a fetch failure is `network`, any other
failure is `unknown`, and `ok: false` results keep their `code`, `message` and
`fieldErrors`.

## Idempotency

- `requestKey` is a UUID the client makes once per submission and reuses on
  every retry. It is unique per organizer (`organizer_publications`, unique
  `(organizer_id, request_key)`).
- A replay with a key already used by this organizer returns
  `{ ok: true, listingId, remainingThisWeek }`, where `listingId` is the
  original event and `remainingThisWeek` is current. The body is not compared,
  so a replay with different content still returns the original listing.
- **Replay after withdraw.** The replay does not check the listing's status.
  If the listing was withdrawn after it was published, a retry with the same
  `requestKey` still returns `ok: true` with that `listingId`. It does not
  publish again and does not give a slot back.
- A key used for a deal (`listing_type` other than `event`) returns
  `validation` with `requestKey was already used for a different listing`. A
  key whose event row no longer exists returns `validation` with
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
- Editing uses no slot. Withdrawing gives a slot back only for a listing
  published this week that has not yet started (see Withdraw a listing).

## Seeded demo organizer

Local seed data only:

| Item | Value |
|---|---|
| Organizer | `b0000000-0000-4000-8000-000000000099`, "Sample Bookshop", cap 3 |
| Manager | `seed.organizer@example.test` / `password123` |
| Reviewer | `seed.reviewer@example.test` / `password123` |

## Draft — 2.3, not yet implemented

> **Draft — 2.3, not yet implemented.** Nothing in this section exists in
> the database or the app yet. It records the agreed shape for Task 2.3.

- **`publish_organizer_deal` / `update_organizer_deal`**: input is
  `PublishDealInput`. Rules:
  - `validFrom` ≥ start of today in New York;
  - `validUntil` > now and > `validFrom`;
  - validity ≤ 366 days;
  - `terms` 1..1000 characters;
  - `eligibilityNote` ≤ 300 characters.
- `withdraw_organizer_listing` returns `not_found` for deals until 2.3 replaces
  it with deal support (see Withdraw a listing).
- **Kill switch**: when `app_config.organizer_content_enabled` is false, all
  organizer content is hidden from students, not only publishing and editing
  blocked. Not implemented yet (see Known gaps).

## Known gaps until 2.3

- The kill switch blocks publishing and editing, but not withdrawing. It does
  not yet hide existing organizer listings from students. That is still a
  draft (see the Draft section).
- `publishDeal` calls `publish_organizer_deal`, which arrives in 2.3. Until
  then the call fails and the app shows `unknown`.
- `remove_organizer_event` still sets `events.status = 'archived'`, not
  `removed`. Nothing writes `removed` yet, so reviewer-removed listings are not
  returned by `list_my_organizer_listings`, and `removalReason` is always null.
- Server-only limits (address length, category count, 400-day start window,
  30-day duration, venue existence) come back as `fieldErrors` after a round
  trip. The form can add matching client checks later if wanted.
- The server allows a start up to 5 minutes in the past, to absorb phone clock
  skew. The form is stricter, so users never see the difference.
