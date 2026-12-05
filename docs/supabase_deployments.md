# Deploying hosted dev database changes (AC-141)

The workflow targets only **amherst-connect-dev** (`qcoqrutsrjfxcwhplrhi`).
It never resets/seeds hosted dev or deploys to production.

## Setup

A repository administrator must create the GitHub environment
**amherst-connect-dev-migrations** with:

- **Required reviewers** for manual approval. The workflow fails closed if this
  protection is absent. Prevent self-review/administrator bypass if desired and
  supported; required-reviewer availability depends on the GitHub plan/visibility.
- Deployment branches limited to **dev**. Keep dev protected against force pushes
  and require normal PR review/CI. The runner also enforces the dev ref and ancestry.
- Environment secrets **SUPABASE_ACCESS_TOKEN** and **SUPABASE_DB_PASSWORD** from
  an organization-controlled identity with dev-only access where supported.
  Neither a mobile publishable key nor a service-role REST key replaces DDL access.

The built-in GitHub token needs only `contents: read` and `actions: read` to check
approval configuration and CI. No backup variables or additional tokens are needed.
This PR does not configure environments, secrets or repository settings.

## Deploy

1. Add a new migration in a feature PR. Never edit an applied migration. Run
   `npm run verify` and `npm run supabase:verify`; merge the reviewed PR into dev.
2. Migration/deployment-code changes on dev trigger the workflow. The preparation
   job displays the exact commit awaiting approval without hosted credentials.
3. **Before approval:** wait for both existing Verify jobs to pass, review the SQL
   and expected data changes, and confirm a verified backup is available. For
   destructive or data-changing migrations, rehearse on an isolated restored copy.
   Keep encrypted backups outside Git and test decryption/restoration. Include
   Auth data, private schemas, roles/grants and migration history, not just public
   schema definitions. See [Supabase's backup procedure](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore).
4. Approve the protected deployment job. It checks out that exact SHA, confirms it
   belongs to dev and passed CI, and uses the repository-pinned CLI. Dependencies
   are installed with lifecycle hooks disabled before database secrets are passed.
5. The runner validates that hosted migration versions/names form an ordered
   prefix of the committed files. Both preview and apply use the fixed dev IPv4
   session pooler, check the CLI dry-run list, recheck history, then push only that
   suffix with `--skip-vault`. Seeds, custom roles and config pushes are excluded.
6. Postflight requires matching complete history, RLS on all public tables and
   validated public constraints. The summary reports the commit and applied count.
   No-op runs do not push. Runs are serialized and never automatically cancelled.
7. Check `supabase migration list --linked --project-ref qcoqrutsrjfxcwhplrhi`
   against the deployed checkout, then sign into the app and verify hosted Home,
   Details and Map. Structural checks do not replace this app smoke test.

The optional manual Actions button requires workflow registration on default
`main`; use a separate workflow-only PR if needed, never merge dev into main.
Select **dev** when dispatching. Dev-push activation needs no main registration.
There is no scheduled trigger. Do not approve before Verify is green; an early
approval fails safely and the run can be retried after CI passes.

History checks compare versions/names, not SQL contents or arbitrary schema drift.
Investigate suspected manual schema changes separately before deployment. Avoid
concurrent manual DDL/imports during schema changes. Backup review is a human
approval responsibility, not a self-reported timestamp checked by the runner.

## Database connection

Preview and apply use `--db-url` with the verified dev session pooler
`aws-0-us-east-1.pooler.supabase.com:5432`, user
`postgres.qcoqrutsrjfxcwhplrhi`, database `postgres`, and `sslmode=require`.
The existing protected `SUPABASE_DB_PASSWORD` is passed unchanged as `PGPASSWORD`
to the CLI process; the URL contains no password. No new secret is required.

This avoids the pinned CLI's linked-project discovery, which can try the direct
IPv6 database endpoint and fail with `DbConfigIpv6Error` before authentication.
A successful `supabase link` does not guarantee usable pooler discovery. The
session port is 5432, not the transaction pooler's 6543. If the dev project's
pooler endpoint changes, review and update the fixed URL before deploying.

## Failure and recovery

CLI failures include only the exit status, recognized machine error code and
SQLSTATE when present. Raw stdout/stderr, SQL and connection strings stay hidden.
For example, `28P01` identifies rejected database authentication; `DbConfigIpv6Error`
identifies connection configuration. Do not infer either from a generic preview
failure. Logs from older runs that discarded these fields cannot establish the
underlying cause on their own.

- **Preflight fails:** no migrations have been pushed. Correct the specific
  approval, credential, CI or history issue; do not bypass it with history repair.
- **Apply fails:** earlier migrations may have committed. Inspect remote history
  and the failed SQL before retrying. Do not assume every migration is atomic.
  Prepare a reviewed forward correction where necessary. No automatic retries,
  resets, seeds or migration-history repairs are performed.
- **Postflight fails:** changes may be applied. Stop further deployment and inspect
  the recorded history and failed checks. Do not report success or roll back blindly.
- **Restore is necessary:** obtain separate TL approval. Restore the backup into
  an isolated database first and validate Auth, data, history and permissions.
  Plan how to preserve writes since the backup before touching hosted dev.
  Reverting an app commit does not reverse its database migrations.

## AC-141 acceptance remaining after merge/setup

Record a successful approved Action applying a deliberately reviewed test
migration merged into dev, confirm local/remote history matches, and verify Home
with an actual hosted Supabase session. A no-op run proves configuration only;
it does not satisfy the issue's test-migration acceptance check. Do not add or
apply a test migration without approval.
