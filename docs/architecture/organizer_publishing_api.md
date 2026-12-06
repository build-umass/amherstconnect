# Organizer publishing API (Task 2.1)

Contract for the New listing form (Tasks 4.2 and 4.3) and the reviewer portal
(Task 5.3). Migration: `202611300001_organizer_publishing_foundation.sql`.
Client code: `apps/mobile/src/services/supabaseListingRepository.ts`,
`apps/mobile/src/services/listingForm.ts`, `apps/mobile/src/types/listing.ts`.
Builds on the applications and decisions in `organizer_applications_api.md`
and the membership model in `organizer_permissions.md`.

Published listings are written only through `publish_organizer_event`, a
SECURITY DEFINER function that checks everything first, then writes the event,
its categories, its occurrence, the ledger row and the audit row in one
transaction. The AC-101 policy `organizer_event_update` is narrowed in this
migration to `status = 'draft'`, so organizers can no longer update a published
event directly through the table API (no bypass of the validation or the kill
switch). Drafts still use the legacy AC-101 insert and update path until Task
2.2 replaces it.

All operations need a signed-in Supabase user unless noted.

## Lifecycle

| Status | Meaning | In 2.1 |
|---|---|---|
| Live (`published`) | Published, visible to students | Implemented |
| Withdrawn | Organizer took it down | Draft 2.2 |
| Removed | Reviewer archived it (`remove_organizer_event`) | Existing AC-101 operation |
| Expired | Past its end | Draft |

Publishing creates an `events` row with `status = 'published'`. Only a
withdrawal in the same week gives the slot back; removal and expiry never do
(see the week and cap section).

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
| `categoryIds` (all) | `event_categories` rows, duplicates removed. The table has no ordering column, so only `categoryIds[0]` (the primary category) is distinguished; the other categories carry no order |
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

### Return shape

| Result | Fields |
|---|---|
| Success | `{ "ok": true, "listingId": uuid, "remainingThisWeek": int }`. `listingId` is `events.id` |
| Failure | `{ "ok": false, "code": text, "message": text }`, plus `"fieldErrors": { field: text }` for `validation` when there are field errors |

`fieldErrors` keys are input field names (`title`, `description`,
`listingUrl`, `location`, `categoryIds`, `startsAt`, `endsAt`).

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
`search_listing_venues` and `organizer_publishing_context` return a Postgres
error, which the repository turns into `ListingQueryError`.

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
| `startsAt` | Required. Must carry `Z` or an offset between -15:59 and +15:59 (anything else is the `Choose a start date and time.` field error, never an exception). Must be later than now minus 5 minutes (`That start time has passed. Choose a time in the future.`). Must be less than 400 days out (`Choose a start within the next year.`) | Required. Must be later than now, no grace period | **Server-only extra**: 400-day limit. Client is stricter on the past (see Known gaps) |
| `endsAt` | Optional. Must be a valid time after `startsAt` (`The end must be after the start.`). At most 30 days after start (`Keep the event to 30 days or fewer.`) | Both or neither (`Choose both an end date and time, or leave both empty.`). After start | **Server-only extra**: 30-day limit |
| `timezone` | Must be `America/New_York`. Only reported when there are no field errors: `Only America/New_York is supported.`, no `fieldErrors` | Always sent as `America/New_York` | Server-only |

Deal fields (`validFrom`, `validUntil`, `terms`, `eligibilityNote`) are in the
draft section below, not yet implemented.

## Idempotency

- `requestKey` is a UUID the client makes once per submission and reuses on
  every retry. It is unique per organizer (`organizer_publications`, unique
  `(organizer_id, request_key)`).
- A replay with a key already used by this organizer returns
  `{ ok: true, listingId, remainingThisWeek }`, where `listingId` is the
  original event and `remainingThisWeek` is current. The body is not compared,
  so a replay with different content still returns the original listing.
- Replays still need an authorized caller and an enabled kill switch.
- Failed attempts don't use up the key. Every failure is returned before any
  write, so the same key can be sent again after the user fixes the form.
- Publishing takes a per-organizer advisory lock, so two publishes for the same
  organizer don't interleave around the cap check.
- Checks 4-7 run after that lock, so a publish that waited on it sees a
  revocation or kill-switch change that committed in the meantime. They take
  `FOR SHARE` locks on the kill-switch row, the organizer row and the
  membership row, in that order, so a revocation or kill-switch change that
  starts after the checks waits until the publish commits. A revocation that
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

## Seeded demo organizer

Local seed data only:

| Item | Value |
|---|---|
| Organizer | `b0000000-0000-4000-8000-000000000099`, "Sample Bookshop", cap 3 |
| Manager | `seed.organizer@example.test` / `password123` |
| Reviewer | `seed.reviewer@example.test` / `password123` |

## Draft — 2.2 / 2.3, not yet implemented

> **Draft — 2.2 / 2.3, not yet implemented.** Nothing in this section exists in
> the database or the app yet. It records the agreed shape for Tasks 2.2 and 2.3.

- **`update_organizer_event(p_input jsonb)`**: input is `PublishEventInput`
  minus `requestKey`, plus `listingId`. Same validation as publishing. Uses no
  slot. Only allowed while the status is `published`. Returns
  `{ ok: true, listingId, remainingThisWeek }`.
- **`withdraw_organizer_listing(p_input jsonb)`**: input is
  `{ organizerId, listingType: 'event' | 'deal', listingId }`. Returns
  `{ ok: true, listingId, remainingThisWeek }`. The slot comes back only if the
  listing was published this week (`released_at` is set). Idempotent:
  withdrawing an already-withdrawn listing returns ok with no change.
- **`publish_organizer_deal` / `update_organizer_deal`**: input is
  `PublishDealInput`. Rules:
  - `validFrom` ≥ start of today in New York;
  - `validUntil` > now and > `validFrom`;
  - validity ≤ 366 days;
  - `terms` 1..1000 characters;
  - `eligibilityNote` ≤ 300 characters.
- **`list_my_organizer_listings(p_organizer_id)`**: the organizer's own listings
  (event and deal), with status, for the manage screen.
- **New error codes**: `not_found` (no such listing, not this organizer's, or
  not organizer-owned, such as Localist events) and `not_editable` (withdrawn,
  removed or expired). The TypeScript `ListingErrorCode` union needs both in
  Task 2.2.
- **Lifecycle statuses**: `published` (Live), `withdrawn`, `removed`,
  `expired`. Revoked organizers' listings are hidden from students.
- **Kill switch**: when `app_config.organizer_content_enabled` is false, all
  organizer content is hidden from students, not only publishing blocked.

## Known gaps until 2.2 and 2.3

- The kill switch only blocks publishing for now. Hiding existing organizer
  listings from students arrives with the lifecycle work.
- `publishDeal` calls `publish_organizer_deal`, which arrives in 2.3. Until
  then the call fails and the app shows `unknown`.
- `ListingErrorCode` gains `not_found` and `not_editable` in 2.2.
- Server-only limits (address length, category count, 400-day start window,
  30-day duration, venue existence) come back as `fieldErrors` after a round
  trip. The form can add matching client checks later if wanted.
- The server allows a start up to 5 minutes in the past, to absorb phone clock
  skew. The form is stricter, so users never see the difference.
