import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OrganizerAccessError,
  loadMyOrganizerAccess,
  organizerHomeState,
  toOrganizerAccess,
} from '../src/services/organizerAccess.ts';

const ORG_A = 'b0000000-0000-4000-8000-000000000099';
const ORG_B = 'b0000000-0000-4000-8000-000000000098';

const row = (overrides = {}) => ({
  organizer_id: ORG_A,
  organizer_name: 'Sample Bookshop',
  can_post: true,
  weekly_cap: 3,
  posting_revoked_at: null,
  posting_revocation_reason: null,
  ...overrides,
});

const access = (overrides = {}) => toOrganizerAccess(row(overrides));

test('toOrganizerAccess camelCases a row', () => {
  assert.deepEqual(access(), {
    organizerId: ORG_A,
    organizerName: 'Sample Bookshop',
    canPost: true,
    weeklyCap: 3,
    postingRevokedAt: null,
    postingRevocationReason: null,
  });
});

test('toOrganizerAccess keeps revocation details', () => {
  const revoked = access({
    can_post: false,
    posting_revoked_at: '2026-12-06T15:00:00+00:00',
    posting_revocation_reason: 'Repeated spam',
  });
  assert.equal(revoked.canPost, false);
  assert.equal(revoked.postingRevokedAt, '2026-12-06T15:00:00+00:00');
  assert.equal(revoked.postingRevocationReason, 'Repeated spam');
});

test('toOrganizerAccess: missing settings row gives a null cap; a cap of 0 stays 0', () => {
  assert.equal(access({ weekly_cap: null }).weeklyCap, null);
  assert.equal(access({ weekly_cap: 0 }).weeklyCap, 0);
  assert.equal(access({ weekly_cap: -1 }).weeklyCap, null);
  assert.equal(access({ weekly_cap: 2.5 }).weeklyCap, null);
});

test('toOrganizerAccess drops a bad revocation time and an empty reason', () => {
  const a = access({ posting_revoked_at: 'not a date', posting_revocation_reason: '' });
  assert.equal(a.postingRevokedAt, null);
  assert.equal(a.postingRevocationReason, null);
});

test('toOrganizerAccess rejects malformed rows', () => {
  for (const bad of [
    null,
    'row',
    [row()],
    row({ organizer_id: 'not-a-uuid' }),
    row({ organizer_id: undefined }),
    row({ organizer_name: '' }),
    row({ can_post: 'true' }),
    row({ can_post: undefined }),
  ]) {
    assert.equal(toOrganizerAccess(bad), null, JSON.stringify(bad));
  }
});

test('loadMyOrganizerAccess calls my_organizer_access with no arguments', async () => {
  const calls = [];
  const rpc = async (fn, args) => {
    calls.push([fn, args]);
    return { data: [row()], error: null };
  };
  const result = await loadMyOrganizerAccess(rpc);
  assert.deepEqual(calls, [['my_organizer_access', {}]]);
  assert.equal(result.length, 1);
  assert.equal(result[0].organizerId, ORG_A);
});

test('loadMyOrganizerAccess keeps order and skips malformed rows', async () => {
  const rpc = async () => ({
    data: [row({ organizer_id: ORG_B }), { nope: true }, row()],
    error: null,
  });
  const result = await loadMyOrganizerAccess(rpc);
  assert.deepEqual(result.map((a) => a.organizerId), [ORG_B, ORG_A]);
});

test('loadMyOrganizerAccess: null data is no organizers', async () => {
  assert.deepEqual(await loadMyOrganizerAccess(async () => ({ data: null, error: null })), []);
});

test('loadMyOrganizerAccess throws OrganizerAccessError on an error or a non-array', async () => {
  await assert.rejects(
    loadMyOrganizerAccess(async () => ({ data: null, error: { message: 'boom' } })),
    (err) => err instanceof OrganizerAccessError && err.message === 'Could not load your organizer access: boom',
  );
  await assert.rejects(
    loadMyOrganizerAccess(async () => ({ data: { organizer_id: ORG_A }, error: null })),
    (err) => err instanceof OrganizerAccessError && /unexpected response/.test(err.message),
  );
});

test('organizerHomeState: no organizers → not_organizer', () => {
  assert.deepEqual(organizerHomeState([]), { kind: 'not_organizer' });
});

test('organizerHomeState: one organizer that can post → ready', () => {
  const a = access();
  assert.deepEqual(organizerHomeState([a]), { kind: 'ready', organizer: a });
});

test('organizerHomeState: none can post → blocked with the newest membership', () => {
  const newest = access({ organizer_id: ORG_B, can_post: false, posting_revoked_at: '2026-12-06T15:00:00Z' });
  const older = access({ can_post: false });
  assert.deepEqual(organizerHomeState([newest, older]), { kind: 'blocked', organizer: newest });
});

test('organizerHomeState: a blocked organizer beside one that can post → ready with the usable one', () => {
  const blocked = access({ organizer_id: ORG_B, can_post: false });
  const usable = access();
  assert.deepEqual(organizerHomeState([blocked, usable]), { kind: 'ready', organizer: usable });
});

test('organizerHomeState: several can post → choose among them only', () => {
  const a = access();
  const b = access({ organizer_id: ORG_B, organizer_name: 'Other Org' });
  const blocked = access({ organizer_id: 'b0000000-0000-4000-8000-000000000097', can_post: false });
  assert.deepEqual(organizerHomeState([a, blocked, b]), { kind: 'choose', organizers: [a, b] });
});

test('organizerHomeState: a paused organizer (cap 0) can still open the tab', () => {
  const paused = access({ weekly_cap: 0 });
  assert.equal(organizerHomeState([paused]).kind, 'ready');
});
