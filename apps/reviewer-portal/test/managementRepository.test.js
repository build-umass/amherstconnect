import test from 'node:test';
import assert from 'node:assert/strict';
import { createManagementRepository } from '../src/managementRepository.js';
const settle = () => new Promise(resolve => setImmediate(resolve));
function fixture({ allowed = true, rows = {}, responses = {}, onRead = async () => {} } = {}) {
  const calls = [];
  const client = {
    async rpc(name, args) {
      calls.push([name, args]); await onRead(name);
      if (name === 'is_content_reviewer') return { data: allowed };
      return responses[name] ?? { data: [] };
    },
    from(table) {
      calls.push(['from', table]);
      let filter = null, limit = Infinity;
      const query = {};
      for (const method of ['select', 'eq', 'not', 'order', 'limit', 'maybeSingle']) query[method] = (...args) => {
        calls.push([method, ...args]);
        if (method === 'eq') filter = args;
        if (method === 'limit') limit = args[0];
        return query;
      };
      query.then = (resolve, reject) => (async () => {
        await onRead(table);
        return { data: (rows[table] ?? []).filter(row => !filter || row[filter[0]] === filter[1]).slice(0, limit) };
      })().then(resolve, reject);
      return query;
    },
  };
  return { client, calls };
}
const operations = repo => [() => repo.organizers(), () => repo.listings(), () => repo.audit(),
  () => repo.contact('org'), () => repo.organizerDetails('org'), () => repo.revoke('org', 'Reason'),
  () => repo.setCap('org', 0), () => repo.removeListing('deal', 'deal', 'Reason'), () => repo.removeAll('org', 'Reason'),
  () => repo.config(), () => repo.setConfig('localist_sync_enabled', false)];
test('every management operation denies nonreviewers before reading or writing', async () => {
  const { client, calls } = fixture({ allowed: false });
  for (const run of operations(createManagementRepository(client))) await assert.rejects(run, /Reviewer access required/);
  assert.ok(calls.every(([name]) => name === 'is_content_reviewer'));
});
test('listing search, status and organizer filters are sent to the RPC before its result limit', async () => {
  const { client, calls } = fixture();
  await createManagementRepository(client).listings({ organizerId: 'target', status: 'hidden', query: '50% off' });
  assert.deepEqual(calls.at(-1), ['reviewer_list_listings', { p_organizer_id: 'target', p_status: 'hidden', p_query: '50% off', p_limit: 500 }]);
  assert.ok(!calls.some(([name, table]) => name === 'from' && table === 'events'));
});
test('full audit preserves application and revocation history and enriches listing rows by ID', async () => {
  const rows = [
    { id: 'app', action: 'application_approved', organizer_id: 'org', organizer_application_id: 'application' },
    { id: 'revoked', action: 'organizer_revoked', organizer_id: 'org' },
    { id: 'listing', action: 'listing_removed', organizer_id: 'org', deal_id: 'deal', details: { reason: 'Reason' } },
  ];
  const { client, calls } = fixture({ rows: { audit_log: rows }, responses: {
    reviewer_list_listing_activity: { data: [{ id: 'listing', actor_name: 'Reviewer', listing_type: 'deal', listing_title: 'Coffee offer' }] },
  } });
  const result = await createManagementRepository(client).audit('org');
  assert.deepEqual(result.map(row => row.id), ['app', 'revoked', 'listing']);
  assert.equal(result[2].actor_name, 'Reviewer'); assert.equal(result[2].deal_id, 'deal');
  assert.equal(result[2].details.reason, 'Reason');
  assert.ok(calls.some(call => call[0] === 'eq' && call[1] === 'organizer_id' && call[2] === 'org'));
  assert.ok(calls.some(call => call[0] === 'select' && call[1].includes('deal_id,details')));
});
test('organizer detail shares one fresh reviewer check across all scoped reads', async () => {
  const { client, calls } = fixture(); const repo = createManagementRepository(client, { getSessionUserId: () => 'reviewer' });
  assert.deepEqual(await repo.organizerDetails('org'), { contact: [], listings: [], activity: [] });
  assert.equal(calls.filter(([name]) => name === 'is_content_reviewer').length, 1);
  assert.deepEqual(calls.find(([name]) => name === 'reviewer_list_listings')[1], { p_organizer_id: 'org', p_status: null, p_query: null, p_limit: 500 });
  await repo.organizerDetails('org');
  assert.equal(calls.filter(([name]) => name === 'is_content_reviewer').length, 2);
});
test('mutations use dedicated RPCs; bulk removal never calls revocation or a direct table write', async () => {
  const { client, calls } = fixture(); const repo = createManagementRepository(client);
  await repo.removeListing('event', 'event', '  Reason  ');
  assert.deepEqual(calls.at(-1), ['reviewer_remove_listing', { p_listing_type: 'event', p_listing_id: 'event', p_reason: 'Reason' }]);
  calls.length = 0; await repo.removeAll('org', 'Bulk reason');
  assert.deepEqual(calls, [['is_content_reviewer', undefined], ['reviewer_remove_organizer_listings', { p_organizer_id: 'org', p_reason: 'Bulk reason' }]]);
  await repo.revoke('org', 'Revocation reason');
  assert.equal(calls.at(-1)[0], 'revoke_organizer');
  await repo.setCap('org', 0);
  assert.deepEqual(calls.at(-1), ['reviewer_set_weekly_cap', { p_organizer_id: 'org', p_weekly_cap: 0 }]);
});
test('reasons, caps, listing kinds and config values reject invalid values without writes', async () => {
  const { client, calls } = fixture(); const repo = createManagementRepository(client);
  for (const value of ['', ' ', null, 5, 'x'.repeat(1001)]) {
    await assert.rejects(repo.revoke('org', value), /reason/);
    await assert.rejects(repo.removeAll('org', value), /reason/);
    await assert.rejects(repo.removeListing('deal', 'id', value), /reason/);
  }
  for (const value of [-1, 51, 1.5, NaN, '3', null]) await assert.rejects(repo.setCap('org', value), /whole publication cap/);
  await assert.rejects(repo.removeListing('localist', 'id', 'Reason'), /event or deal/);
  await assert.rejects(repo.setConfig('unrestricted_key', true), /Unsupported/);
  await assert.rejects(repo.setConfig('localist_sync_enabled', 'false'), /enabled or paused/);
  await assert.rejects(repo.setConfig('default_weekly_cap', 3.5), /whole publication cap/);
  assert.ok(calls.every(([name]) => name === 'is_content_reviewer'));
  await repo.setConfig('organizer_content_enabled', false);
  assert.deepEqual(calls.at(-1), ['reviewer_set_app_config', { p_key: 'organizer_content_enabled', p_value: false }]);
});
test('switching accounts during a reviewer check cannot submit any mutation', async () => {
  let actor = 'one'; const writes = [];
  const client = { rpc: async name => {
    if (name === 'is_content_reviewer') { actor = 'two'; return { data: true }; }
    writes.push(name); return { data: null };
  } };
  const repo = createManagementRepository(client, { getSessionUserId: () => actor });
  await assert.rejects(repo.removeListing('deal', 'id', 'Reason'), /session changed/);
  assert.deepEqual(writes, []);
});
test('old account detail responses are discarded and a new account is checked independently', async () => {
  let actor = 'one', finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const { client, calls } = fixture({ onRead: name => name !== 'is_content_reviewer' ? pending : Promise.resolve() });
  const repo = createManagementRepository(client, { getSessionUserId: () => actor });
  const old = assert.rejects(repo.organizerDetails('org'), /session changed/); await settle();
  actor = 'two'; client.rpc = async () => ({ data: false });
  await assert.rejects(repo.organizerDetails('org'), /Reviewer access required/);
  finish(); await old;
  assert.equal(calls.filter(([name]) => name === 'is_content_reviewer').length, 1);
});
test('database permission errors still fail reads; stale-status and network errors expose no SQL or secrets', async () => {
  for (const [code, hint, pattern] of [['42501', '', /not allowed/], ['55000', 'expired', /Current status: expired/], ['P0002', '', /no longer available/], ['22023', 'reason', /supplied value or reason/], ['XX000', 'secret', /could not be confirmed/]]) {
    const { client } = fixture({ responses: { reviewer_list_listings: { error: { code, hint, message: 'private SQL with credentials' } } } });
    await assert.rejects(createManagementRepository(client).listings(), error => pattern.test(error.message) && !error.message.includes('credentials'));
  }
});
