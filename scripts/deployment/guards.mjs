import assert from 'node:assert/strict';

export const PROJECT = 'qcoqrutsrjfxcwhplrhi';
export const REPOSITORY = 'build-umass/amherstconnect';
export const ENVIRONMENT = 'amherst-connect-dev-migrations';

export function validateHistory(files, history) {
  assert.ok(Array.isArray(history) && history.length <= files.length, 'Hosted history is ahead of this commit or invalid');
  for (const [i, row] of history.entries()) {
    assert.equal(row.version, files[i].version, 'Migration history is not an ordered repository prefix');
    assert.equal(row.name, files[i].name, `Migration name mismatch: ${files[i].version}`);
  }
  return files.slice(history.length).map(m => m.file);
}

export function validateResult(result, pending, dryRun) {
  assert.equal(result.dryRun, dryRun, 'Unexpected CLI operation');
  assert.deepEqual(result.migrations, pending, 'CLI migrations differ from checked history');
  assert.deepEqual(result.seeds, [], 'Seed deployment is forbidden');
  assert.deepEqual(result.roles, [], 'Custom role deployment is forbidden');
}

export function validateEnvironment(environment) {
  const rule = environment.protection_rules?.find(r => r.type === 'required_reviewers');
  assert.ok(rule?.reviewers?.length > 0, 'Configure required environment reviewers before deployment');
}
