import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const PROJECT = 'qcoqrutsrjfxcwhplrhi';
export const REPOSITORY = 'build-umass/amherstconnect';
export const ENVIRONMENT = 'amherst-connect-dev-migrations';
export const digest = value => createHash('sha256').update(value).digest('hex');

// Ignore separators/comments outside quoted SQL. Preserve quoted strings and
// function bodies exactly: changing deployed function SQL must fail the check.
export function sqlTokens(sql) {
  const tokens = [];
  for (let i = 0; i < sql.length;) {
    if (/\s/.test(sql[i]) || sql[i] === ';') { i++; continue; }
    if (sql.startsWith('--', i)) { const end = sql.indexOf('\n', i); i = end < 0 ? sql.length : end + 1; continue; }
    if (sql.startsWith('/*', i)) {
      let depth = 1; i += 2;
      while (depth && i < sql.length) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
      assert.equal(depth, 0, 'Unterminated SQL comment'); continue;
    }
    const dollar = sql.slice(i).match(/^\$(?:[a-zA-Z_][\w]*)?\$/)?.[0];
    if (dollar) {
      const end = sql.indexOf(dollar, i + dollar.length);
      assert.ok(end >= 0, 'Unterminated SQL function body');
      tokens.push(sql.slice(i, end + dollar.length)); i = end + dollar.length; continue;
    }
    if (sql[i] === "'" || sql[i] === '"') {
      const start = i, quote = sql[i++]; let closed = false;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; }
          i++; closed = true; break;
        }
        if (sql[i] === '\\' && quote === "'") i += 2; else i++;
      }
      assert.ok(closed, 'Unterminated quoted SQL'); tokens.push(sql.slice(start, i)); continue;
    }
    const word = sql.slice(i).match(/^[\w]+/)?.[0];
    if (word) { tokens.push(word); i += word.length; } else tokens.push(sql[i++]);
  }
  return tokens;
}

export function validateHistory(manifest, history) {
  assert.ok(Array.isArray(history), 'Invalid migration history');
  assert.ok(history.length <= manifest.length, 'Hosted history is ahead of this commit');
  for (const [i, row] of history.entries()) {
    const file = manifest[i];
    assert.equal(row.version, file.version, 'Migration history is not a contiguous repository prefix');
    assert.equal(row.name, file.name, `Migration name mismatch: ${file.version}`);
    assert.ok(Array.isArray(row.statements) && row.statements.length, `Missing stored SQL: ${file.version}`);
    assert.deepEqual(sqlTokens(row.statements.join(';\n')), sqlTokens(file.sql), `Deployed migration SQL changed: ${file.version}`);
  }
  return manifest.slice(history.length).map(m => m.file);
}

export function validatePreview(preview, pending) {
  assert.equal(preview.dryRun, true, 'Expected a CLI dry run');
  assert.deepEqual(preview.migrations, pending, 'CLI pending migrations differ from checked history');
  assert.deepEqual(preview.seeds, [], 'Seed deployment is forbidden');
  assert.deepEqual(preview.roles, [], 'Role deployment is forbidden');
}

export function validateEnvironment(environment, policies) {
  const reviewers = environment.protection_rules?.find(r => r.type === 'required_reviewers');
  assert.ok(reviewers?.reviewers?.length > 0, 'Configure required reviewers before deployment');
  assert.equal(environment.deployment_branch_policy?.custom_branch_policies, true, 'Use selected deployment branches');
  assert.deepEqual(policies.branch_policies?.map(p => [p.name, p.type ?? 'branch']), [['dev', 'branch']], 'Only dev may deploy');
}

export function validateBackup(reference, verifiedAt, now = Date.now()) {
  assert.match(reference ?? '', /^[a-zA-Z0-9][a-zA-Z0-9 ._:/-]{7,199}$/, 'Provide a non-secret verified backup reference');
  const age = now - Date.parse(verifiedAt);
  assert.ok(Number.isFinite(age) && age >= 0 && age <= 24 * 3600_000, 'Backup verification must be within the last 24 hours');
}

export function validatePostflight(before, after, checks) {
  for (const [table, ids] of Object.entries(before)) {
    const current = new Set(after[table]);
    assert.ok(ids.every(id => current.has(id)), `Existing identities disappeared: ${table}`);
  }
  assert.ok(checks.rls.every(row => row.enabled), 'A public table has RLS disabled');
  assert.equal(checks.invalid_constraints.length, 0, 'Unvalidated public constraints remain');
  assert.ok(checks.permissions.every(row => row.ok), 'RPC or private-data permissions differ from expectations');
}
