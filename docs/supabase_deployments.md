# Hosted dev database deployments (AC-141)

Target: **amherst-connect-dev**, project reference `qcoqrutsrjfxcwhplrhi`.
Production is outside this workflow. The local reset/seed workflow is unchanged.

## One-time repository setup

A repository administrator must create **amherst-connect-dev-migrations** under
Settings → Environments **before** using the workflow:

- Add required deployment reviewers. Decide whether to prevent self-review;
  if enabled, someone other than the run initiator must approve. Disable admin
  bypass where available. Required reviewers must be supported by the repository
  plan/visibility. Do not replace the approval requirement with a boolean input.
- Select deployment branches and allow only the **dev branch**, not a tag or
  wildcard. The runner checks these protection rules and fails closed if absent.
- Add environment secrets `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_PASSWORD`.
  Use an organization-controlled Supabase identity with access limited to the dev
  project where supported. The database password grants DDL access; a mobile
  publishable key or service-role REST key cannot replace it. Keep both secrets
  out of repository/organization-wide secret scopes and logs.
- Add environment variables `SUPABASE_BACKUP_REFERENCE` (a private backup's
  non-secret identifier/checksum) and `SUPABASE_BACKUP_VERIFIED_AT` (UTC ISO-8601).
  Update these only after taking and verifying the backup. A pending deployment
  requires verification within 24 hours. Never put passwords or signed URLs here.
- Permit the workflow's read-only GitHub token to read Actions results and
  environment metadata. If environment inspection is denied, stop and establish
  supported read access; do not remove the guard.

Keep `dev` protected against direct/force pushes and require normal PR reviews
and CI. The deployment workflow does not change branch protection.

This PR configures none of those settings or credentials. Without them it cannot
deploy. GitHub environment approvals are the enforcement mechanism; YAML alone
cannot create required-reviewer protection.

## Trigger and approval

After merging into `dev`, changes to migrations or deployment code trigger
`.github/workflows/deploy-supabase-dev.yml`. There is no cron and no PR trigger.
The manual Actions button requires the workflow to be registered on the default
branch (`main`). If needed, make a separately reviewed **workflow-only** PR to
`main`; do not merge `dev` into `main`. Select **dev** when manually dispatching.
The dev-push trigger works without that default-branch registration.

1. The credential-free preparation job checks approval configuration, installs
   the pinned CLI, tests the guards, and runs local database verification.
2. Its summary identifies the exact commit and SHA-256 migration manifest. The
   manifest is checked before and after verification. No artifact supplies code
   to the deployment job.
3. Review the merged SQL, backup/restore evidence, lock/rewrite risks, compatibility
   and expected data transformations. Approve the environment job only when ready.
   The live pending list is checked **after** approval because hosted credentials
   are unavailable beforehand; approval authorizes only a checked history suffix.
4. The deployment job checks out the same SHA, rechecks protections, requires both
   existing `Verify` jobs for that dev SHA to be green, and checks ancestry against
   `origin/dev`. Installation in this job uses `npm ci --ignore-scripts`; the
   pinned CLI ships a platform binary and needs no install hook. If CI is still
   running, rerun after it passes.
5. The runner confirms the dev project's identity, compares hosted migration
   versions/names/**stored SQL** against the committed files, and accepts only an
   ordered prefix. Formatting outside quoted SQL may differ; changed function
   bodies, missing versions, remote-only migrations and edited applied SQL stop it.
6. It links locally for IPv4 pooler access, validates the CLI dry-run list, checks
   history again, and pushes only that suffix with `--skip-vault`. Seeds, roles,
   config pushes, resets and history repairs are excluded. No-op runs never push.
7. Postflight requires complete matching history, preserved existing Auth/profile/
   event/occurrence/organizer UUIDs, RLS on every public table, validated public
   constraints, expected feed/Map grants, and restricted private-data privileges.
   It reports applied counts and the commit in the run summary. These checks do
   not replace device testing, positive reviewer testing or content-level review.

Deployments are serialized and running jobs are not cancelled by newer commits.
If another approved commit has already advanced hosted history beyond this SHA,
this run stops. An unexpected CLI/history change also stops before the push.
Concurrent application writes/imports should be avoided during schema changes;
this workflow does not automatically enable/disable other jobs or lock out users.

## Backup and rehearsal before approval

Use a quiet window. Keep backups outside Git, encrypt them, keep the encryption
key separately (for example Keychain), record checksums, and test decryption.
Using the repository-pinned CLI and private existing credentials:

```sh
# Repository root. These are BACKUP commands, not deployment commands.
npx --no-install supabase db dump --linked --project-ref qcoqrutsrjfxcwhplrhi --role-only --file "$BACKUP_DIR/roles.sql"
npx --no-install supabase db dump --linked --project-ref qcoqrutsrjfxcwhplrhi --file "$BACKUP_DIR/schema.sql"
npx --no-install supabase db dump --linked --project-ref qcoqrutsrjfxcwhplrhi --data-only --use-copy --file "$BACKUP_DIR/data.sql"
npx --no-install supabase db dump --linked --project-ref qcoqrutsrjfxcwhplrhi --schema supabase_migrations --file "$BACKUP_DIR/history-schema.sql"
npx --no-install supabase db dump --linked --project-ref qcoqrutsrjfxcwhplrhi --schema supabase_migrations --data-only --use-copy --file "$BACKUP_DIR/history-data.sql"
```

Create `$BACKUP_DIR` privately outside the repository first (`umask 077` on
macOS/Linux; restrict directory permissions on Windows). PowerShell uses
`$env:BACKUP_DIR` for an environment variable. Do not print connection strings.

Confirm Auth data is included and explicitly preserve any custom Auth/Storage
schema changes, roles/ACLs, private archive schemas and migration history. A
public-schema-only dump is insufficient. Prefer a single consistent full custom
`pg_dump` archive for the database snapshot, plus role metadata; connect using
private environment variables and the CLI's authorized `postgres` role. The
AC-141 rollout used that approach. Separate exports require a quiet window to
avoid inconsistent snapshots. Database backups do not include Storage file
contents or all Auth/project settings; preserve those separately if recovery
needs them. Do not assume Free-tier backups or PITR are available.

Restore into an isolated local Supabase/Postgres instance, never hosted dev.
Match PostgreSQL/extensions, required platform roles and database ownership.
Managed event-trigger restoration may require temporary **local-only** admin
privileges; restore normal privileges immediately afterward. Verify table data,
Auth records, migration history and original ownership/grants. Apply pending
migrations to that copy and run database tests/lint, importer tests and read-only
feed/Details/Map checks. Record intentional renames separately from data loss.
The workflow requires recent backup evidence but does not create or independently
restore a backup: the reviewer must inspect the evidence before approval.

## Failure and recovery

- **Preflight fails:** nothing has been pushed. Fix the specific missing approval,
  backup, credential, CI or history condition. Never bypass a mismatch with
  `migration repair`, `--include-all`, reset or manual history edits.
- **Apply fails:** earlier migrations may already be committed. The runner does
  not retry the write. Inspect the recorded history and failed migration first.
  Verify whether its transaction rolled back; not every historical SQL file has
  explicit transaction boundaries. Prepare a reviewed forward correction or
  retry only after proving the recorded prefix and remaining SQL are safe.
- **Postflight fails:** changes may be applied. Stop further deployments and
  dependent writes; inspect history, missing identities and reported permission
  failures. Do not automatically roll back or mark success.
- **Restore required:** obtain separate TL approval. Restore the verified backup
  into another isolated database first, validate Auth/data/history/permissions,
  and prepare an explicit recovery/cutover plan. Restoring over hosted dev can
  lose writes since the snapshot; it is never an automatic workflow action.

An older app commit does not reverse a database migration. Avoid destructive
renames without compatibility views/RPCs and test Localist imports. Update the
postflight checks deliberately if an approved future migration intentionally
changes these interfaces.

## Verification commands

```sh
npm run test:supabase-deploy
npm run verify
npm run supabase:verify
node scripts/deploy-supabase.mjs manifest
```

`manifest` is offline. `gate` only reads GitHub environment settings. `apply` is
reserved for the protected Actions job; do not run it locally to test this PR.

References: [Supabase backups](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore),
[Supabase deployment](https://supabase.com/docs/guides/deployment/managing-environments),
[GitHub deployment approvals](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments).
