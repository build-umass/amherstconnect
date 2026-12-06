# BUILD reviewer portal

All four tabs use live Supabase reads. Applications retains its existing queue,
private details, approval and required-reason rejection workflow. Approval grants
publishing access and initializes the shared event/deal cap through the backend.

## Management

- **Organizers:** approved organizers, private contact, cap, event/deal history and
  audit history. Review and confirm a cap change (whole numbers 0–50). Zero pauses
  new posts. Revocation requires a reason and confirmation, hides the organizer's
  listings and blocks posting. The saved reason, timestamp and reviewer are shown.
- **Listings:** server-side title/organizer search, organizer and status filters
  (`live`, `hidden`, `withdrawn`, `removed`, `expired`). Individual event/deal
  removal and bulk removal require a reason and confirmation. Bulk removal
  preserves organizer access, the cap and already-used publication slots.
- **Audit Log:** the full reviewer-authorized timeline, including application
  decisions and revocations as well as listing/configuration activity. Listing
  activity includes names when the backend supplies them; otherwise profile and
  subject IDs are shown. There are no direct audit writes from the portal.
- **Configuration:** inside Organizers, preserving the four-tab layout. Review
  and confirm changes to the organizer-content switch, UMass-sync switch and
  fallback weekly cap. Disabling organizer content hides organizer listings and
  blocks publishing/editing; Localist content is unaffected. Disabling UMass
  sync stops new imports, not existing-event visibility. Enabling it does not
  dispatch an import or enable scheduling. The fallback cap affects only
  organizers without an explicit cap, not stored approval/reviewer-set caps.

The portal uses the backend's status semantics, not an arbitrary status editor.
Only live/hidden listings offer removal; there is no restore or content-edit API.
Imported Localist events are excluded and cannot be moderated through these
operations. IDs, bookmarks and shared links are preserved when visibility changes.
Each read is limited to the latest 500 rows, with a visible limit notice. Filters
are sent to the server before that limit. Organizer detail reads share one fresh
reviewer check and filter listings/activity by organizer before limiting results.

All management mutations use the deployed reviewer RPCs described in
`docs/architecture/listing_moderation_api.md` and the `revoke_organizer` operation
in `supabase/migrations/202612060001_organizer_revocation.sql`. No migration is added here.
Private contacts remain protected by reviewer RLS. The browser uses only the
public client key; database functions independently enforce reviewer permissions.
Session changes invalidate pending responses. Failed actions never claim success;
refresh the saved state before retrying an uncertain request.

## Run locally

Use Node 24. From `apps/reviewer-portal`:

```sh
npm ci
cp .env.example .env.local
npm run dev
```

Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` to your local
Supabase API and public client key. Sign in with an existing local email/password
account with active `content_reviewer_memberships`. Apply committed migrations and
seed data only to an isolated local stack. Hosted rollout requires separate approval.

## Verification

From the repository root:

```sh
npm --prefix apps/reviewer-portal ci
npm --prefix apps/reviewer-portal test
npm --prefix apps/reviewer-portal run build
npm run verify
npm run supabase:verify
```

Set the two public `VITE_` values above for a configured build. CI runs portal
unit tests/build and the real local integrations as part of Supabase verification.
To run only the integrations against an already-running disposable local stack:

```sh
npm run test:reviewer-portal:local
```

The loopback-only integrations create disposable local accounts, sign in and use
real REST/RPC calls. They cover application approval/rejection, reviewer and
nonreviewer access, cap initialization/changes, event/deal publishing and removal,
bulk removal without revocation, revocation with a reason, student visibility,
configuration, full audit reads and Localist protection. Configuration is restored
on exit; stop/reset only the isolated stack you created. They never use hosted
credentials, send emails or dispatch imports/push notifications.

## Cloudflare Pages

Use `apps/reviewer-portal` as the root, `npm run build` as the build command,
and `dist` as output. Set Node to 24 and provide only the Supabase URL and public
client key. Privileged credentials are never part of the portal build.
