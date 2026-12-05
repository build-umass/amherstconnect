import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { deploy, manifest, manifestDigest, assertCandidate, requireVerifiedCommit } from '../../scripts/deploy-supabase.mjs';
import { digest, sqlTokens, validateHistory, validatePreview, validateEnvironment, validateBackup, validatePostflight } from '../../scripts/deployment/guards.mjs';

const files = [1, 2, 3].map(i => ({ file: `2026120${i}0001_test_${i}.sql`, version: `2026120${i}0001`, name: `test_${i}`, sql: `begin; create table test_${i}(id uuid); commit;` }));
const rows = files.map(f => ({ version: f.version, name: f.name, statements: [f.sql] }));
const goodChecks = { rls: [{ enabled: true }], invalid_constraints: [], permissions: [{ ok: true }] };
function fixture({ applied = 1, preview, failApply = false, driftDuringPreview = false, loseId = false, checks = goodChecks } = {}) {
  let history = structuredClone(rows.slice(0, applied));
  const calls = [], queries = [];
  const query = async sql => {
    queries.push(sql);
    if (sql.includes('select version,name,statements')) return structuredClone(history);
    if (sql.includes("select 'auth.users'")) return [{ name: 'auth.users', ids: loseId && calls.includes('apply') ? [] : ['existing-user'] }];
    return [{ checks }];
  };
  const cli = async phase => {
    calls.push(phase);
    if (phase === 'preview') {
      const result = preview ?? { dryRun: true, migrations: files.slice(applied).map(f => f.file), seeds: [], roles: [] };
      if (driftDuringPreview) history[0].name = 'changed';
      return result;
    }
    if (phase === 'apply') {
      if (failApply) { history.push(rows[applied]); throw new Error('Partial apply failed'); }
      history = structuredClone(rows);
      return { dryRun: false, migrations: files.slice(applied).map(f => f.file), seeds: [], roles: [] };
    }
  };
  const options = { files, query, cli, backupReference: 'AC141-encrypted-backup-checksum', backupVerifiedAt: new Date().toISOString(), report() {} };
  return { options, calls, queries, history: () => history };
}

test('history must be an ordered prefix with unchanged names and deployed SQL', () => {
  assert.deepEqual(validateHistory(files, rows.slice(0, 1)), files.slice(1).map(f => f.file));
  for (const history of [[rows[1]], [rows[0], rows[2]], [...rows, rows[0]], [{ ...rows[0], name: 'other' }], [{ ...rows[0], statements: ['drop table test_1;'] }], [{ ...rows[0], statements: [] }]]) {
    assert.throws(() => validateHistory(files, history));
  }
});
test('SQL comparison ignores outer formatting/comments but preserves strings and function bodies', () => {
  assert.deepEqual(sqlTokens("-- leading\nbegin; /* nested /* c */ c */ select 'semi; -- literal';commit;"), sqlTokens("begin;select 'semi; -- literal';commit"));
  assert.notDeepEqual(sqlTokens("select 'first'"), sqlTokens("select 'second'"));
  assert.notDeepEqual(sqlTokens('do $$begin perform 1; end$$;'), sqlTokens('do $$begin perform 2; end$$;'));
  assert.throws(() => sqlTokens('/* open'));
  assert.throws(() => sqlTokens('do $$open'));
});
test('preview rejects additional, missing, reordered migrations, seeds and custom roles', () => {
  const good = { dryRun: true, migrations: files.map(f => f.file), seeds: [], roles: [] };
  validatePreview(good, good.migrations);
  for (const bad of [{ ...good, dryRun: false }, { ...good, migrations: [...good.migrations].reverse() }, { ...good, migrations: good.migrations.slice(1) }, { ...good, migrations: [...good.migrations, 'unmerged.sql'] }, { ...good, seeds: ['seed.sql'] }, { ...good, roles: ['roles.sql'] }]) assert.throws(() => validatePreview(bad, good.migrations));
});
test('environment fails closed without reviewers or with non-dev deployment branches', () => {
  const environment = { protection_rules: [{ type: 'required_reviewers', reviewers: [{ id: 1 }] }], deployment_branch_policy: { custom_branch_policies: true } };
  const policies = { branch_policies: [{ name: 'dev', type: 'branch' }] };
  validateEnvironment(environment, policies);
  assert.throws(() => validateEnvironment({ ...environment, protection_rules: [] }, policies));
  assert.throws(() => validateEnvironment({ ...environment, deployment_branch_policy: null }, policies));
  assert.throws(() => validateEnvironment(environment, { branch_policies: [{ name: '*', type: 'branch' }] }));
  assert.throws(() => validateEnvironment(environment, { branch_policies: [{ name: 'dev', type: 'tag' }] }));
});
test('pending writes require a recent verified backup, never a credential URL', () => {
  const now = Date.now();
  validateBackup('backup-20261205-sha256', new Date(now).toISOString(), now);
  for (const [reference, date] of [['', new Date(now).toISOString()], ['https://user:secret@host/backup', new Date(now).toISOString()], ['backup-valid', 'not-a-date'], ['backup-valid', new Date(now - 25 * 3600_000).toISOString()], ['backup-valid', new Date(now + 1000).toISOString()]]) assert.throws(() => validateBackup(reference, date, now));
});
test('successful deployment checks history before and after apply and verifies preservation', async () => {
  const f = fixture();
  assert.deepEqual(await deploy(f.options), files.slice(1).map(f => f.file));
  assert.deepEqual(f.calls, ['link', 'preview', 'apply']);
  assert.equal(f.queries.filter(q => q.includes('select version,name,statements')).length, 3);
});
test('no-update deployment verifies state without linking or running a write command', async () => {
  const f = fixture({ applied: 3 });
  assert.deepEqual(await deploy({ ...f.options, backupReference: '', backupVerifiedAt: '' }), []);
  assert.deepEqual(f.calls, []);
});
test('bad history or expired backup cannot reach CLI writes', async () => {
  const f = fixture();
  await assert.rejects(deploy({ ...f.options, backupVerifiedAt: '2020-01-01T00:00:00Z' }));
  assert.deepEqual(f.calls, []);
});
test('changed history during preflight and unexpected CLI migration never reach apply', async () => {
  for (const f of [fixture({ driftDuringPreview: true }), fixture({ preview: { dryRun: true, migrations: ['unmerged.sql'], seeds: [], roles: [] } })]) {
    await assert.rejects(deploy(f.options));assert.ok(!f.calls.includes('apply'));
  }
});
test('partial failure is never retried, repaired or marked successful', async () => {
  const f = fixture({ failApply: true });
  await assert.rejects(deploy(f.options), /Partial apply failed/);
  assert.deepEqual(f.calls, ['link', 'preview', 'apply']);
  assert.equal(f.history().length, 2);
});
test('postflight rejects identity loss, disabled RLS and unsafe permissions', async () => {
  for (const f of [fixture({ loseId: true }), fixture({ checks: { ...goodChecks, rls: [{ enabled: false }] } }), fixture({ checks: { ...goodChecks, permissions: [{ ok: false }] } }), fixture({ checks: { ...goodChecks, invalid_constraints: ['bad_fk'] } })]) await assert.rejects(deploy(f.options));
  // Concurrent new accounts do not cause false failures.
  validatePostflight({ users: ['old'] }, { users: ['old', 'new'] }, goodChecks);
});
test('candidate manifest binds the real repository SQL files', () => {
  const list = manifest();assert.ok(list.length >= 23);
  const sealed = list.map(({ file, sha256 }) => ({ file, sha256 }));
  assert.equal(manifestDigest(list), digest(JSON.stringify(sealed)));
  assert.notEqual(manifestDigest(list), manifestDigest([{ ...list[0], sha256: 'altered' }, ...list.slice(1)]));
});
const workflow = YAML.parse(readFileSync(new URL('../../.github/workflows/deploy-supabase-dev.yml', import.meta.url), 'utf8'));
test('workflow has no PR/cron trigger, no production target and serializes dev deployments', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.push.branches, ['dev']);assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
  assert.equal(workflow.jobs.deploy.environment, 'amherst-connect-dev-migrations');
});
test('credentialed job receives only the immutable verified commit and sealed migration digest', () => {
  const { prepare, deploy } = workflow.jobs;
  assert.match(prepare.if, /refs\/heads\/dev/);
  assert.equal(prepare.outputs.sha, '${{ steps.seal.outputs.sha }}');
  assert.equal(deploy.needs, 'prepare');
  assert.ok(deploy.steps.some(step => step.run === 'npm ci --ignore-scripts'));
  assert.equal(deploy.steps[0].with.ref, '${{ needs.prepare.outputs.sha }}');
  assert.equal(deploy.steps[0].with['persist-credentials'], false);
  const run = deploy.steps.at(-1);
  assert.equal(run.env.EXPECTED_DEV_SHA, '${{ needs.prepare.outputs.sha }}');
  assert.equal(run.env.EXPECTED_MIGRATION_DIGEST, '${{ needs.prepare.outputs.digest }}');
  assert.equal(run.run, 'node scripts/deploy-supabase.mjs apply');
  assert.ok(deploy.steps.slice(0, -1).every(s => !JSON.stringify(s).includes('secrets.')));
  assert.ok(prepare.steps.every(s => !JSON.stringify(s).includes('secrets.')));
  const seal = prepare.steps.findIndex(s => s.id === 'seal');
  assert.ok(prepare.steps.findIndex(s => s.run === 'npm run supabase:verify') < seal);
  assert.equal(prepare.steps[seal].env.EXPECTED_MIGRATION_DIGEST, '${{ steps.candidate.outputs.digest }}');
  for (const job of [prepare, deploy]) for (const step of job.steps) if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
});
test('runner fixes the dev target, checks ancestry/CI, reads SQL history read-only, and forbids deployment extras', () => {
  const code = readFileSync(new URL('../../scripts/deploy-supabase.mjs', import.meta.url), 'utf8');
  assert.match(code, /merge-base', '--is-ancestor', sha, 'origin\/dev'/);
  assert.match(code, /await requireVerifiedCommit\(sha\)/);
  assert.match(code, /read_only: true/);assert.match(code, /assert.equal\(project.id, PROJECT/);
  assert.match(code, /'--skip-vault'/);
  assert.doesNotMatch(code, /--include-seed|--include-roles|migration repair|db reset|config push/);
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
  const sha = git('rev-parse', 'HEAD'), hash = manifestDigest(manifest(root));
  assert.throws(() => assertCandidate(sha, hash, sha, hash, root), /not merged/);
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');assertCandidate(sha, hash, sha, hash, root);
  assert.throws(() => assertCandidate(sha, hash, '0'.repeat(40), hash, root));
  assert.throws(() => assertCandidate(sha, hash, sha, 'altered', root));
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
  await assert.rejects(deploy({ ...f.options, cli: async phase => { const result = await original(phase);return phase === 'apply' ? { ...result, migrations: ['unexpected.sql'] } : result; } }), /Applied migrations differ/);
});
