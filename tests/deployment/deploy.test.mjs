import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { deploy, manifest, assertCandidate, requireVerifiedCommit, gate, supabaseCli, cliFailureDetails, DEV_POOLER_URL } from '../../scripts/deploy-supabase.mjs';
import { validateHistory, validateResult, validateEnvironment } from '../../scripts/deployment/guards.mjs';

const files = [1, 2, 3].map(i => ({ file: `2026120${i}0001_test_${i}.sql`, version: `2026120${i}0001`, name: `test_${i}` }));
const rows = files.map(({ version, name }) => ({ version, name }));
function fixture({ applied = 1, preview, failApply = false, driftDuringPreview = false, checks = [] } = {}) {
  let history = structuredClone(rows.slice(0, applied));
  const calls = [], queries = [];
  const query = async sql => {
    queries.push(sql);
    return sql.includes('select version,name') ? structuredClone(history) : checks;
  };
  const cli = async phase => {
    calls.push(phase);
    if (phase === 'preview') {
      if (driftDuringPreview) history[0].name = 'changed';
      return preview ?? { dryRun: true, migrations: files.slice(applied).map(f => f.file), seeds: [], roles: [] };
    }
    if (phase === 'apply') {
      if (failApply) { history.push(rows[applied]); throw new Error('Partial apply failed'); }
      history = structuredClone(rows);
      return { dryRun: false, migrations: files.slice(applied).map(f => f.file), seeds: [], roles: [] };
    }
  };
  return { options: { files, query, cli, report() {} }, calls, queries, history: () => history };
}

test('history rejects remote-only versions, gaps, reordering and wrong names', () => {
  assert.deepEqual(validateHistory(files, rows.slice(0, 1)), files.slice(1).map(f => f.file));
  for (const history of [[rows[1]], [rows[0], rows[2]], [...rows, rows[0]], [{ ...rows[0], name: 'other' }]]) assert.throws(() => validateHistory(files, history));
});
test('CLI preview/result rejects unexpected migrations, operation modes, seeds and roles', () => {
  const good = { dryRun: true, migrations: files.map(f => f.file), seeds: [], roles: [] };
  validateResult(good, good.migrations, true);
  for (const bad of [{ ...good, dryRun: false }, { ...good, migrations: [...good.migrations].reverse() }, { ...good, migrations: good.migrations.slice(1) }, { ...good, migrations: [...good.migrations, 'unmerged.sql'] }, { ...good, seeds: ['seed.sql'] }, { ...good, roles: ['roles.sql'] }]) assert.throws(() => validateResult(bad, good.migrations, true));
});
test('environment fails closed without required reviewers', () => {
  validateEnvironment({ protection_rules: [{ type: 'required_reviewers', reviewers: [{ id: 1 }] }] });
  for (const environment of [{}, { protection_rules: [] }, { protection_rules: [{ type: 'required_reviewers', reviewers: [] }] }]) assert.throws(() => validateEnvironment(environment));
});
test('deployment checks history before/after apply and verifies postflight', async () => {
  const f = fixture();
  assert.deepEqual(await deploy(f.options), files.slice(1).map(f => f.file));
  assert.deepEqual(f.calls, ['preview', 'apply']);
  assert.equal(f.queries.filter(q => q.includes('select version,name')).length, 3);
});
test('no-update runs verify state without linking or pushing', async () => {
  const f = fixture({ applied: 3 });assert.deepEqual(await deploy(f.options), []);assert.deepEqual(f.calls, []);
});
test('changed history or an unexpected pending list cannot reach apply', async () => {
  for (const f of [fixture({ driftDuringPreview: true }), fixture({ preview: { dryRun: true, migrations: ['unmerged.sql'], seeds: [], roles: [] } })]) {
    await assert.rejects(deploy(f.options));assert.ok(!f.calls.includes('apply'));
  }
});
test('partial failure is never retried, repaired or marked successful', async () => {
  const f = fixture({ failApply: true });await assert.rejects(deploy(f.options), /Partial apply failed/);
  assert.deepEqual(f.calls, ['preview', 'apply']);assert.equal(f.history().length, 2);
});
test('postflight fails when public RLS or constraint checks report a problem', async () => {
  for (const problem of ['RLS disabled', 'Constraint not validated']) await assert.rejects(deploy(fixture({ checks: [{ problem, object_name: 'example' }] }).options), /Post-deployment/);
});
const workflow = YAML.parse(readFileSync(new URL('../../.github/workflows/deploy-supabase-dev.yml', import.meta.url), 'utf8'));
test('workflow deploys dev only, requires environment approval and serializes runs', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.push.branches, ['dev']);assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
  const { prepare, deploy } = workflow.jobs;
  assert.match(prepare.if, /refs\/heads\/dev/);
  assert.equal(deploy.environment, 'amherst-connect-dev-migrations');assert.equal(deploy.needs, 'prepare');
  assert.equal(prepare.outputs.sha, '${{ steps.candidate.outputs.sha }}');
  assert.equal(deploy.steps[0].with.ref, '${{ needs.prepare.outputs.sha }}');
  assert.equal(deploy.steps[0].with['persist-credentials'], false);
  assert.equal(deploy.steps.at(-1).env.EXPECTED_DEV_SHA, '${{ needs.prepare.outputs.sha }}');
  assert.ok(deploy.steps.some(s => s.run === 'npm ci --ignore-scripts'));
  assert.ok(prepare.steps.every(s => !JSON.stringify(s).includes('secrets.')));
  assert.ok(deploy.steps.slice(0, -1).every(s => !JSON.stringify(s).includes('secrets.')));
  for (const job of [prepare, deploy]) for (const step of job.steps) if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
});
test('gate rejects feature refs, PR events and other repositories before any API call', async t => {
  const fields = ['GITHUB_REPOSITORY', 'GITHUB_REF', 'GITHUB_EVENT_NAME'];
  const before = Object.fromEntries(fields.map(k => [k, process.env[k]]));
  t.after(() => { for (const k of fields) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; });
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Must not call API'); });
  for (const [repo, ref, event] of [['other/repo','refs/heads/dev','push'],['build-umass/amherstconnect','refs/heads/feature/test','push'],['build-umass/amherstconnect','refs/heads/dev','pull_request']]) {
    [process.env.GITHUB_REPOSITORY,process.env.GITHUB_REF,process.env.GITHUB_EVENT_NAME] = [repo,ref,event];
    await assert.rejects(gate(), /Unexpected repository|Deploy only|Unexpected workflow/);
  }
});

test('real Git ancestry rejects an unmerged feature commit and edited migration files', t => {
  const root = mkdtempSync(join(tmpdir(), 'ac141-ancestry-'));t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init');mkdirSync(join(root, 'supabase/migrations'), { recursive: true });
  const path = join(root, 'supabase/migrations/202612010001_first.sql');
  writeFileSync(path, 'select 1;');git('add', '.');git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  writeFileSync(join(root, 'supabase/migrations/202612020001_second.sql'), 'select 2;');
  git('add', '.');git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'unmerged');
  const sha = git('rev-parse', 'HEAD');
  assert.throws(() => assertCandidate(sha, sha, root), /not merged/);
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');assertCandidate(sha, sha, root);
  assert.throws(() => assertCandidate(sha, '0'.repeat(40), root));
  writeFileSync(path, 'select 999;');assert.throws(() => manifest(root), /differs from committed/);
});
test('CI gate requires both successful jobs on the exact dev push SHA', async t => {
  const old = process.env.GH_TOKEN;process.env.GH_TOKEN = 'local-test-token';
  t.after(() => { if (old === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = old; });
  let state = 'success', jobs = [{ name: 'verify', conclusion: 'success' }, { name: 'verify-supabase', conclusion: 'success' }];
  t.mock.method(globalThis, 'fetch', async url => ({ ok: true, json: async () => String(url).includes('/jobs?') ? { jobs } : { workflow_runs: [{ id: 1, head_sha: 'exact', head_branch: 'dev', event: 'push', status: 'completed', conclusion: state }] } }));
  await requireVerifiedCommit('exact');
  await assert.rejects(requireVerifiedCommit('other'));
  state = 'failure';await assert.rejects(requireVerifiedCommit('exact'));
  state = 'success';jobs = jobs.slice(0, 1);await assert.rejects(requireVerifiedCommit('exact'), /verify-supabase/);
});
test('an unexpected apply receipt cannot be reported as a successful deployment', async () => {
  const f = fixture(), original = f.options.cli;
  await assert.rejects(deploy({ ...f.options, cli: async phase => { const result = await original(phase);return phase === 'apply' ? { ...result, migrations: ['unexpected.sql'] } : result; } }), /CLI migrations differ/);
});


test('push commands explicitly request JSON and parse the complete pending/no-op response', t => {
  const previous = process.env.SUPABASE_DB_PASSWORD;process.env.SUPABASE_DB_PASSWORD = 'local-test-only';
  t.after(() => { if (previous === undefined) delete process.env.SUPABASE_DB_PASSWORD; else process.env.SUPABASE_DB_PASSWORD = previous; });
  for (const phase of ['preview', 'apply']) for (const migrations of [[], ['209912310001_cli_output_probe.sql']]) {
    const response = { upToDate: !migrations.length, dryRun: phase === 'preview', migrations, seeds: [], roles: [] };
    const output = JSON.stringify(response, null, 2) + '\n';
    const result = supabaseCli(phase, (_bin, args) => {
      assert.deepEqual(args.slice(0, 2), ['db', 'push']);
      assert.equal(args[args.indexOf('--output-format') + 1], 'json');
      assert.equal(args[args.indexOf('--db-url') + 1], DEV_POOLER_URL);
      assert.ok(!args.includes('--linked'));assert.ok(!args.includes('--project-ref'));
      assert.ok(args.includes('--skip-vault'));
      assert.equal(args.includes('--dry-run'), phase === 'preview');
      return output;
    });
    assert.deepEqual(result, response);
  }
});
test('CLI rejects text/malformed JSON without leaking captured output', t => {
  const previous = process.env.SUPABASE_DB_PASSWORD;process.env.SUPABASE_DB_PASSWORD = 'local-test-only';
  t.after(() => { if (previous === undefined) delete process.env.SUPABASE_DB_PASSWORD; else process.env.SUPABASE_DB_PASSWORD = previous; });
  for (const output of ['Remote database is up to date.\n', 'malformed-private-output {']) {
    assert.throws(() => supabaseCli('preview', () => output), error => {
      assert.match(error.message, /valid JSON result/);
      assert.ok(!error.message.includes(output.trim()));return true;
    });
  }
});


test('CLI failures retain safe codes and SQLSTATE without exposing output or credentials', t => {
  const keys = ['SUPABASE_DB_PASSWORD','SUPABASE_ACCESS_TOKEN','GH_TOKEN'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const key of keys) if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; });
  process.env.SUPABASE_DB_PASSWORD = 'private-password-value';
  process.env.SUPABASE_ACCESS_TOKEN = 'private-token-value';process.env.GH_TOKEN = 'private-github-value';
  const failure = { status: 1, stdout: JSON.stringify({ _tag:'Error', error:{ code:'DbConnectError', message:'Authentication failed (SQLSTATE 28P01) postgresql://postgres:private-password-value@db.example/postgres' } }), stderr:'private-token-value private-github-value sensitive SQL' };
  assert.equal(cliFailureDetails(failure), ' (exit 1, DbConnectError, SQLSTATE 28P01)');
  assert.throws(() => supabaseCli('preview', () => { throw failure; }), error => {
    assert.match(error.message, /preview failed \(exit 1, DbConnectError, SQLSTATE 28P01\)/);
    for (const key of keys) assert.ok(!error.message.includes(process.env[key]));
    assert.ok(!error.message.includes('postgresql://'));assert.ok(!error.message.includes('sensitive SQL'));return true;
  });
  assert.equal(cliFailureDetails({ status:1, stderr:JSON.stringify({error:{code:'DbConfigIpv6Error',message:'private-password-value'}}) }), ' (exit 1, DbConfigIpv6Error)');
  assert.equal(cliFailureDetails({ code:'ENOBUFS', stderr:'large private output' }), ' (ENOBUFS)');
  assert.equal(cliFailureDetails({status:1,stdout:JSON.stringify({error:{code:'not-an-allowed-identifier'}})}), ' (exit 1)');
});


test('preview and apply use the fixed dev session pooler and pass the exact password only through PGPASSWORD', t => {
  const keys = ['SUPABASE_DB_PASSWORD', 'PGPASSWORD'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => { for (const key of keys) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; });
  // Deliberately include URI/shell metacharacters to catch interpolation or encoding.
  process.env.SUPABASE_DB_PASSWORD = 'local-only @:/#%!? test';process.env.PGPASSWORD = 'wrong ambient value';
  const url = new URL(DEV_POOLER_URL);
  assert.equal(url.hostname, 'aws-0-us-east-1.pooler.supabase.com');assert.equal(url.port, '5432');
  assert.equal(url.username, 'postgres.qcoqrutsrjfxcwhplrhi');assert.equal(url.password, '');
  assert.equal(url.pathname, '/postgres');assert.equal(url.search, '?sslmode=require');
  for (const phase of ['preview', 'apply']) supabaseCli(phase, (_bin, args, options) => {
    assert.deepEqual(args, ['db', 'push', '--db-url', DEV_POOLER_URL, '--skip-vault', '--output-format', 'json', phase === 'preview' ? '--dry-run' : '--yes']);
    assert.equal(options.env.PGPASSWORD, process.env.SUPABASE_DB_PASSWORD);
    assert.ok(!JSON.stringify(args).includes(process.env.SUPABASE_DB_PASSWORD));
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    return JSON.stringify({dryRun: phase === 'preview', migrations: [], seeds: [], roles: []});
  });
  assert.throws(() => supabaseCli('link'), /Unknown CLI phase/);
  delete process.env.SUPABASE_DB_PASSWORD;
  assert.throws(() => supabaseCli('preview'), /Missing protected database password/);
});
