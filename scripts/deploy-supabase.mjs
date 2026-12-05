import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT, REPOSITORY, ENVIRONMENT, validateHistory, validateResult, validateEnvironment } from './deployment/guards.mjs';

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
    return { file, version: match[1], name: match[2] };
  });
}
export function assertCandidate(sha, expectedSha, root = cwd) {
  assert.equal(sha, expectedSha, 'Checkout is not the approved SHA');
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
  validateEnvironment(await github(`environments/${ENVIRONMENT}`));
}
export async function requireVerifiedCommit(sha) {
  const runs = await github(`actions/workflows/verify.yml/runs?head_sha=${sha}&event=push&per_page=100`);
  const run = runs.workflow_runs?.find(r => r.head_sha === sha && r.head_branch === 'dev' && r.event === 'push');
  assert.ok(run && run.status === 'completed' && run.conclusion === 'success', 'Verify workflow for this dev SHA must pass before deployment; rerun after CI completes');
  const jobs = await github(`actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  for (const name of ['verify', 'verify-supabase']) assert.ok(jobs.jobs?.some(j => j.name === name && j.conclusion === 'success'), `Required CI job has not passed: ${name}`);
}
const historyQuery = 'select version,name from supabase_migrations.schema_migrations order by version';
export const checksQuery = `
select 'RLS disabled' as problem,c.relname as object_name
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and c.relkind='r' and not c.relrowsecurity
union all
select 'Constraint not validated',c.conname
from pg_constraint c join pg_namespace n on n.oid=c.connamespace
where n.nspname='public' and not c.convalidated`;

export async function deploy({ files, query, cli, report = console.log }) {
  const pending = validateHistory(files, await query(historyQuery));
  if (pending.length) {
    report(`Pending migrations (${pending.length}):\n${pending.join('\n')}`);
    validateResult(await cli('preview'), pending, true);
    assert.deepEqual(validateHistory(files, await query(historyQuery)), pending, 'Hosted history changed during preflight');
    // Never retry a write or repair migration history automatically.
    validateResult(await cli('apply'), pending, false);
  } else report('No pending migrations; no write command executed.');
  assert.deepEqual(validateHistory(files, await query(historyQuery)), [], 'Deployment incomplete: migrations remain pending');
  assert.deepEqual(await query(checksQuery), [], 'Post-deployment RLS or constraint checks failed');
  report(`Verified ${files.length} migration records, public-table RLS and constraints.`);
  return pending;
}
// Surface only machine error identifiers, never raw output, connection strings
// or SQL. These fields distinguish authentication/network/config failures safely.
export function cliFailureDetails(error) {
  const details = [];
  if (Number.isInteger(error.status)) details.push(`exit ${error.status}`);
  const outputs = [error.stdout, error.stderr].filter(Boolean).map(value => String(value));
  const codes = [error.code];
  for (const output of outputs) for (const candidate of [output, ...output.split('\n')]) {
    try { codes.push(JSON.parse(candidate)?.error?.code); } catch {}
  }
  const secrets = ['SUPABASE_DB_PASSWORD', 'SUPABASE_ACCESS_TOKEN', 'GH_TOKEN']
    .map(key => process.env[key]).filter(Boolean);
  const safe = value => !secrets.some(secret => value.includes(secret));
  const code = codes.find(value => typeof value === 'string' && /^(Db[A-Za-z0-9]+Error|ENOENT|EACCES|ETIMEDOUT|ENOBUFS)$/.test(value) && safe(value));
  if (code) details.push(code);
  const state = outputs.join('\n').match(/\bSQLSTATE[\s:=(]*([0-9A-Z]{5})\b/)?.[1];
  if (state && safe(state)) details.push(`SQLSTATE ${state}`);
  return details.length ? ` (${details.join(', ')})` : '';
}

// Fixed dev session pooler: explicit URL avoids linked/direct IPv6 discovery.
// Keep the password in the child environment, never in the URL or argv.
export const DEV_POOLER_URL = `postgresql://postgres.${PROJECT}@aws-0-us-east-1.pooler.supabase.com:5432/postgres?sslmode=require`;
export function supabaseCli(phase, run = execFileSync) {
  assert.ok(['preview', 'apply'].includes(phase), 'Unknown CLI phase');
  assert.ok(process.env.SUPABASE_DB_PASSWORD, 'Missing protected database password');
  const bin = resolve('node_modules/.bin/supabase');
  const args = ['db', 'push', '--db-url', DEV_POOLER_URL, '--skip-vault', '--output-format', 'json', ...(phase === 'preview' ? ['--dry-run'] : ['--yes'])];
  let output;
  try { output = run(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000, env: { ...process.env, PGPASSWORD: process.env.SUPABASE_DB_PASSWORD } }); }
  catch (error) { throw new Error(`Supabase CLI ${phase} failed${cliFailureDetails(error)}; inspect hosted history before retrying. Raw output omitted to protect credentials.`); }
  if (phase === 'preview' || phase === 'apply') {
    try { return JSON.parse(output); }
    catch { throw new Error('CLI did not provide a valid JSON result; output omitted to protect credentials.'); }
  }
}
async function main() {
  const mode = process.argv[2];
  assert.ok(['candidate', 'apply'].includes(mode), 'Use candidate or apply');
  await gate();
  const files = manifest(), sha = git('rev-parse', 'HEAD');
  if (mode === 'candidate') {
    const summary = `## Supabase dev deployment awaiting approval\n\nCommit: \`${sha}\`\n\nReview the merged migrations and backup before approval. Wait for both Verify jobs to pass.\n\n${files.map(f => `- ${f.file}`).join('\n')}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
    console.log(summary); return;
  }
  assertCandidate(sha, process.env.EXPECTED_DEV_SHA);
  await requireVerifiedCommit(sha);
  assert.ok(process.env.SUPABASE_ACCESS_TOKEN, 'Missing protected Supabase access token');
  const query = sql => jsonRequest(`https://api.supabase.com/v1/projects/${PROJECT}/database/query`, { method: 'POST', headers: { Authorization: `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query: sql, read_only: true }) });
  const project = await jsonRequest(`https://api.supabase.com/v1/projects/${PROJECT}`, { headers: { Authorization: `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}` } });
  assert.equal(project.id, PROJECT, 'Unexpected Supabase project'); assert.equal(project.name, 'amherst-connect-dev', 'Unexpected Supabase project name');
  const pin = JSON.parse(readFileSync('package.json', 'utf8')).devDependencies.supabase;
  assert.match(pin, /^\d+\.\d+\.\d+$/, 'Pin an exact Supabase CLI version');
  const installed = execFileSync(resolve('node_modules/.bin/supabase'), ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  assert.equal(installed, pin, 'Installed CLI differs from repository pin');
  const pending = await deploy({ files, query, cli: supabaseCli });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## Deployment result\n\nCommit: \`${sha}\`\n\nApplied: ${pending.length}. History: ${files.length}/${files.length}. Public-table RLS and constraint checks passed.\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => {
  // Do not print API response bodies or child-process errors containing credentials.
  const message = String(error.message).split('\n')[0];
  console.error(`Deployment stopped: ${message}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\n## Deployment stopped\n\n' + message + '\n\nNo automatic recovery was attempted. Inspect migration history before retrying.\n');
  console.error('Inspect migration history before retrying. Do not reset, seed or repair automatically. See docs/supabase_deployments.md.');
  process.exitCode = 1;
});
