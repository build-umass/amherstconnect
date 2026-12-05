import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT, REPOSITORY, ENVIRONMENT, digest, validateHistory, validatePreview, validateEnvironment, validateBackup, validatePostflight } from './deployment/guards.mjs';

const cwd = process.cwd();
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export function manifest(root = cwd) {
  const files = readdirSync(resolve(root, 'supabase/migrations')).sort();
  assert.ok(files.length, 'No migrations found');
  const versions = new Set();
  return files.map(file => {
    const match = file.match(/^(\d{12,14})_([a-z0-9_]+)\.sql$/);
    assert.ok(match, 'Unexpected file in migration directory');
    assert.ok(!versions.has(match[1]), 'Duplicate migration version'); versions.add(match[1]);
    const path = `supabase/migrations/${file}`, sql = readFileSync(resolve(root, path), 'utf8');
    assert.equal(sql, execFileSync('git', ['show', `HEAD:${path}`], { cwd: root, encoding: 'utf8' }), 'Migration differs from committed file');
    return { file, version: match[1], name: match[2], sha256: digest(sql), sql };
  });
}
export const manifestDigest = files => digest(JSON.stringify(files.map(({ file, sha256 }) => ({ file, sha256 }))));


export function assertCandidate(sha, hash, expectedSha, expectedHash, root = cwd) {
  assert.equal(sha, expectedSha, 'Checkout is not the reviewed SHA');
  assert.equal(hash, expectedHash, 'Migration files differ from verified candidate');
  let merged = false;
  try { execFileSync('git', ['merge-base', '--is-ancestor', sha, 'origin/dev'], { cwd: root, stdio: 'pipe' }); merged = true; } catch {}
  assert.ok(merged, 'Candidate is not merged into origin/dev');
}

async function jsonRequest(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(45_000) });
  assert.ok(response.ok, `API request failed (HTTP ${response.status}); response omitted`);
  try { return await response.json(); } catch { throw new Error('API returned invalid JSON; response omitted'); }
}
function github(path) {
  assert.ok(process.env.GH_TOKEN, 'Missing GitHub read token');
  return jsonRequest(`https://api.github.com/repos/${REPOSITORY}/${path}`, { headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
}
export async function gate() {
  assert.equal(process.env.GITHUB_REPOSITORY, REPOSITORY, 'Unexpected repository');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/dev', 'Deploy only from dev');
  assert.ok(['push', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME), 'Unexpected workflow event');
  validateEnvironment(await github(`environments/${ENVIRONMENT}`), await github(`environments/${ENVIRONMENT}/deployment-branch-policies`));
}
export async function requireVerifiedCommit(sha) {
  const runs = await github(`actions/workflows/verify.yml/runs?head_sha=${sha}&event=push&per_page=100`);
  const run = runs.workflow_runs?.find(r => r.head_sha === sha && r.head_branch === 'dev' && r.event === 'push');
  assert.ok(run && run.status === 'completed' && run.conclusion === 'success', 'Verify workflow for this dev SHA must pass before deployment; rerun after CI completes');
  const jobs = await github(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  for (const name of ['verify', 'verify-supabase']) assert.ok(jobs.jobs?.some(j => j.name === name && j.conclusion === 'success'), `Required CI job has not passed: ${name}`);
}
const historyQuery = 'select version,name,statements from supabase_migrations.schema_migrations order by version';
const identityTables = ['auth.users', 'public.profiles', 'public.events', 'public.event_occurrences', 'public.organizers'];
async function identities(query) {
  const rows = await query(identityTables.map(table => `select '${table}' as name,coalesce(json_agg(id::text order by id),'[]') as ids from ${table}`).join(' union all '));
  return Object.fromEntries(rows.map(r => [r.name, r.ids]));
}
export const checksQuery = `select jsonb_build_object(
 'rls',(select coalesce(jsonb_agg(jsonb_build_object('table',c.relname,'enabled',c.relrowsecurity)),'[]') from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r'),
 'invalid_constraints',(select coalesce(jsonb_agg(conname),'[]') from pg_constraint c join pg_namespace n on n.oid=c.connamespace where n.nspname='public' and not convalidated),
 'permissions',jsonb_build_array(
  jsonb_build_object('check','feed', 'ok',has_function_privilege('authenticated','public.event_feed_filtered(timestamptz,timestamptz,text[],text,uuid[],boolean,timestamptz,uuid,integer)','EXECUTE') and not has_function_privilege('anon','public.event_feed_filtered(timestamptz,timestamptz,text[],text,uuid[],boolean,timestamptz,uuid,integer)','EXECUTE')),
  jsonb_build_object('check','map','ok',has_function_privilege('authenticated','public.map_occurrences_in_bounds(double precision,double precision,double precision,double precision,timestamptz,timestamptz,integer)','EXECUTE') and not has_function_privilege('anon','public.map_occurrences_in_bounds(double precision,double precision,double precision,double precision,timestamptz,timestamptz,integer)','EXECUTE')),
  jsonb_build_object('check','private application email','ok',not has_column_privilege('authenticated','public.organizer_applications','contact_email','SELECT')),
  jsonb_build_object('check','reviewer assignment','ok',not has_table_privilege('authenticated','public.content_reviewer_memberships','INSERT')),
  jsonb_build_object('check','audit append','ok',not has_table_privilege('authenticated','public.audit_log','INSERT')),
  jsonb_build_object('check','archive','ok',not has_schema_privilege('authenticated','private_r04_archive','USAGE'))
 )) as checks`;

// Dependencies are injected by tests; the CLI entry point always uses the fixed
// hosted dev project and real history checks, never user-supplied SQL/targets.
export async function deploy({ files, query, cli, backupReference, backupVerifiedAt, report = console.log }) {
  const pending = validateHistory(files, await query(historyQuery));
  const before = await identities(query);
  if (pending.length) {
    validateBackup(backupReference, backupVerifiedAt);
    report(`Pending migrations (${pending.length}):\n${pending.join('\n')}`);
    await cli('link');
    validatePreview(await cli('preview'), pending);
    // A separate writer may have changed history during connection setup.
    assert.deepEqual(validateHistory(files, await query(historyQuery)), pending, 'Hosted history changed during preflight');
    const applied = await cli('apply'); // Never retry a write or repair migration history automatically.
    assert.ok(applied && applied.dryRun === false, 'CLI did not confirm an apply');
    assert.deepEqual(applied.migrations, pending, 'Applied migrations differ from approved pending list');
    assert.deepEqual(applied.seeds, [], 'Unexpected seed application');
    assert.deepEqual(applied.roles, [], 'Unexpected role application');
  } else report('No pending migrations; no write command executed.');
  assert.deepEqual(validateHistory(files, await query(historyQuery)), [], 'Deployment incomplete: migrations remain pending');
  validatePostflight(before, await identities(query), (await query(checksQuery))[0].checks);
  report(`Verified ${files.length} migration records, preserved identities, public RLS and permissions.`);
  return pending;
}
function supabaseCli(phase) {
  assert.ok(process.env.SUPABASE_DB_PASSWORD, 'Missing protected database password');
  const bin = resolve('node_modules/.bin/supabase');
  const args = phase === 'link' ? ['link', '--project-ref', PROJECT, '--yes']
    : ['db', 'push', '--linked', '--project-ref', PROJECT, '--skip-vault', ...(phase === 'preview' ? ['--dry-run'] : ['--yes'])];
  let output;
  try { output = execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000 }); }
  catch { throw new Error(`Supabase CLI ${phase} failed; inspect hosted history before retrying. Output omitted to protect credentials.`); }
  if (phase === 'preview' || phase === 'apply') {
    const result = output.split('\n').find(l => l.startsWith('{') && l.includes('"migrations"'));
    assert.ok(result, 'CLI did not provide a structured result'); return JSON.parse(result);
  }
}
async function main() {
  const mode = process.argv[2];
  if (mode === 'gate') { await gate(); console.log('Required reviewers and dev-only environment policy verified.'); return; }
  const files = manifest(), sha = git('rev-parse', 'HEAD'), hash = manifestDigest(files);
  if (mode === 'manifest') {
    if (process.env.EXPECTED_MIGRATION_DIGEST) assert.equal(hash, process.env.EXPECTED_MIGRATION_DIGEST, 'Migration candidate changed during verification');
    const summary = `## Supabase dev migration candidate\n\nCommit: \`${sha}\`\n\nMigration manifest SHA-256: \`${hash}\`\n\n${files.map(f => `- ${f.file}`).join('\n')}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\ndigest=${hash}\n`);
    console.log(summary); return;
  }
  assert.equal(mode, 'apply', 'Use manifest, gate or apply');
  await gate();
  assertCandidate(sha, hash, process.env.EXPECTED_DEV_SHA, process.env.EXPECTED_MIGRATION_DIGEST);
  await requireVerifiedCommit(sha);
  assert.ok(process.env.SUPABASE_ACCESS_TOKEN, 'Missing protected Supabase access token');
  const query = sql => jsonRequest(`https://api.supabase.com/v1/projects/${PROJECT}/database/query`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: sql, read_only: true }) });
  const project = await jsonRequest(`https://api.supabase.com/v1/projects/${PROJECT}`, { headers: { Authorization: `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}` } });
  assert.equal(project.id, PROJECT, 'Unexpected Supabase project'); assert.equal(project.name, 'amherst-connect-dev', 'Unexpected Supabase project name');
  const pin = JSON.parse(readFileSync('package.json', 'utf8')).devDependencies.supabase;
  assert.match(pin, /^\d+\.\d+\.\d+$/, 'Pin an exact Supabase CLI version');
  const installed = execFileSync(resolve('node_modules/.bin/supabase'), ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  assert.equal(installed, pin, 'Installed CLI differs from repository pin');
  const pending = await deploy({ files, query, cli: supabaseCli, backupReference: process.env.BACKUP_REFERENCE, backupVerifiedAt: process.env.BACKUP_VERIFIED_AT });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## Deployment result\n\nCommit: \`${sha}\`\n\nApplied: ${pending.length}. History: ${files.length}/${files.length}. Identity/RLS/permission checks passed.\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => {
  // Assertion diagnostics may contain historical SQL. Never print those objects,
  // API response bodies, credentials or child-process errors in Actions logs.
  const message = String(error.message).split('\n')[0];
  console.error(`Deployment stopped: ${message}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\n## Deployment stopped\n\n' + message + '\n\nNo automatic recovery was attempted. Inspect migration history before retrying.\n');
  console.error('Inspect migration history before retrying. Do not reset, seed or repair automatically. See docs/supabase_deployments.md.');
  process.exitCode = 1;
});
