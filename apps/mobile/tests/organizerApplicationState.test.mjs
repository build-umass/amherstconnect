import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { createOrganizerApplicationState, observeOrganizerApplicationStatus } from '../src/services/organizerApplicationState.ts';
import * as applicationTypes from '../src/services/organizerApplications.ts';

const A = 'account-a', B = 'account-b';
const record = (status = 'pending', accountId = A) => ({ id: 'application-1', accountId,
  privateContactEmail: '', draft: { ...applicationTypes.EMPTY_ORGANIZER_APPLICATION, organizationName: 'Community group',
    organizationType: 'informal_group', contactName: 'Test contact', contactRole: 'Coordinator',
    affiliationUrl: 'https://example.test/group', about: 'Community activities.', plansEvents: true,
    estimatedPostingFrequency: 'monthly', termsAccepted: true },
  status, reviewerNote: status === 'rejected' ? 'Please clarify your affiliation.' : null,
  submittedAt: '2026-12-01T12:00:00Z', updatedAt: '2026-12-01T12:00:00Z', decidedAt: null, approvedOrganizerId: null });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const settle = () => new Promise(resolve => setImmediate(resolve));

function observers(currentAppState = 'active') {
  let background, session;
  const removed = [];
  return { removed, sources: {
    currentAppState,
    onAppStateChange(listener) { background = listener; return () => { removed.push('app'); }; },
    onSessionChange(listener) { session = listener; return () => { removed.push('session'); }; },
  }, app: next => background(next), session: (event, id) => session(event, id) };
}

test('status reads represent pending, approved, rejected and revoked records including their reasons', async () => {
  for (const status of ['pending', 'approved', 'rejected', 'revoked']) {
    const expected = { ...record(status), reviewerNote: `${status} reason` };
    const store = createOrganizerApplicationState(async id => { assert.equal(id, A); return expected; });
    store.setAccount(A); const pending = store.refresh(); assert.equal(store.getSnapshot().loading, true);
    await pending;
    assert.equal(store.getSnapshot().application, expected); assert.equal(store.getSnapshot().stale, false);
    assert.equal(store.getSnapshot().error, null);
  }
});

test('two accounts never share status, errors, or an outstanding action result', async () => {
  const first = deferred(), action = deferred();
  const store = createOrganizerApplicationState(id => id === A ? first.promise : Promise.resolve(record('approved', B)));
  store.setAccount(A); const old = store.refresh();
  store.setAccount(B); assert.equal(store.getSnapshot().application, null);
  await store.refresh(); first.resolve(record('rejected', A)); await old;
  assert.equal(store.getSnapshot().application.accountId, B);
  const oldAction = store.runAction(() => action.promise);
  store.setAccount(A); action.resolve(record('withdrawn', B)); await oldAction;
  assert.equal(store.getSnapshot().application, null); assert.equal(store.getSnapshot().accountId, A);
});

test('an A → B → A switch and out-of-order successes/failures cannot restore an older response', async () => {
  const reads = [deferred(), deferred(), deferred()]; let next = 0;
  const store = createOrganizerApplicationState(() => reads[next++].promise);
  store.setAccount(A); const oldest = store.refresh();
  store.setAccount(B); store.setAccount(A); const older = store.refresh(), newest = store.refresh();
  reads[2].resolve(record('approved')); await newest;
  reads[0].resolve(record('pending')); reads[1].reject(new Error('old failure')); await Promise.all([oldest, older]);
  assert.equal(store.getSnapshot().application.status, 'approved'); assert.equal(store.getSnapshot().error, null);
});

test('a failed refresh retains only clearly stale same-account data; missing data clears it', async () => {
  let result = record();
  const store = createOrganizerApplicationState(async () => { if (result instanceof Error) throw result; return result; });
  store.setAccount(A); await store.refresh(); result = new Error('Offline'); await store.refresh();
  assert.equal(store.getSnapshot().application.status, 'pending'); assert.equal(store.getSnapshot().stale, true);
  assert.equal(store.getSnapshot().error, 'Offline');
  result = null; await store.refresh(); assert.equal(store.getSnapshot().application, null); assert.equal(store.getSnapshot().error, null);
  store.setAccount(B); result = new Error('Offline'); await store.refresh(); assert.equal(store.getSnapshot().application, null);
});

test('a response belonging to another account is never rendered', async () => {
  const store = createOrganizerApplicationState(async () => record('approved', B));
  store.setAccount(A); await store.refresh(); assert.equal(store.getSnapshot().application, null);
  assert.match(store.getSnapshot().error, /another account/);
});

test('background return refreshes pending → approved → revoked; background responses are invalidated', async () => {
  let result = record(), calls = 0;
  const store = createOrganizerApplicationState(async () => { calls++; return result; }); const source = observers();
  const stop = observeOrganizerApplicationStatus(store, A, source.sources); await settle();
  source.app('background'); assert.equal(store.getSnapshot().stale, true);
  result = record('approved'); source.session('TOKEN_REFRESHED', A); await settle(); assert.equal(calls, 1);
  source.app('active'); await settle(); assert.equal(store.getSnapshot().application.status, 'approved');
  source.app('inactive'); result = { ...record('revoked'), reviewerNote: 'Access revoked for the test.' };
  source.app('active'); await settle(); assert.equal(store.getSnapshot().application.reviewerNote, 'Access revoked for the test.');
  source.app('active'); await settle(); assert.equal(calls, 3); stop();
});

test('session refresh runs outside the Auth callback; account changes and sign-out immediately clear data', async () => {
  let calls = 0;
  const store = createOrganizerApplicationState(async id => { calls++; return record('pending', id); }); const source = observers();
  const stop = observeOrganizerApplicationStatus(store, A, source.sources); await settle();
  source.session('INITIAL_SESSION', A); await settle(); assert.equal(calls, 1);
  source.session('TOKEN_REFRESHED', A); assert.equal(calls, 1); await settle(); assert.equal(calls, 2);
  source.session('SIGNED_IN', B); assert.equal(store.getSnapshot().application, null); await settle();
  assert.equal(store.getSnapshot().application.accountId, B);
  source.session('SIGNED_OUT', null); assert.equal(store.getSnapshot().application, null); await settle(); assert.equal(calls, 3);
  stop(); assert.deepEqual(source.removed, ['app', 'session']);
});

test('blur/unmount cancels queued refreshes and late results; refocusing loads again', async () => {
  const slow = deferred(); let calls = 0;
  const store = createOrganizerApplicationState(() => { calls++; return slow.promise; }); const source = observers();
  const stop = observeOrganizerApplicationStatus(store, A, source.sources);
  source.session('TOKEN_REFRESHED', A); stop(); slow.resolve(record('approved')); await settle();
  assert.equal(calls, 1); assert.equal(store.getSnapshot().application, null);
  const stopAgain = observeOrganizerApplicationStatus(store, A, observers().sources); await settle();
  assert.equal(calls, 2); assert.equal(store.getSnapshot().application.status, 'approved'); stopAgain();
});

test('reapplication copies answers and resets consent without changing the rejected record or another account draft', () => {
  const rejected = record('rejected'), before = structuredClone(rejected);
  const draft = applicationTypes.organizerApplicationDraft(rejected, A); draft.about = 'Updated answers';
  assert.equal(draft.termsAccepted, false); assert.deepEqual(rejected, before);
  assert.deepEqual(applicationTypes.organizerApplicationDraft(rejected, B), applicationTypes.EMPTY_ORGANIZER_APPLICATION);
  assert.equal(applicationTypes.organizerApplicationDraft(record(), A).termsAccepted, true);
});

function compile(relative, imports) {
  const js = ts.transpileModule(readFileSync(new URL(relative, import.meta.url), 'utf8'), {
    fileName: relative, compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
  }).outputText;
  const exports = {}; new Function('require', 'exports', js)(name => { assert.ok(name in imports, name); return imports[name]; }, exports);
  return exports;
}

function repository() {
  const rejected = record('rejected');
  const row = { id: rejected.id, organizer_name: rejected.draft.organizationName, organizer_kind: 'informal_group',
    contact_name: 'Test contact', contact_role: 'Coordinator', affiliation_url: 'https://example.test/group',
    amherst_street_address: null, about: 'Community activities.', plans_events: true, plans_deals: false,
    estimated_posting_frequency: 'monthly', organizer_terms_accepted_at: '2026-12-01T12:00:00Z', status: 'rejected',
    approved_organizer_id: null, decided_at: '2026-12-02T12:00:00Z', rejection_reason: rejected.reviewerNote,
    created_at: rejected.submittedAt, updated_at: rejected.updatedAt };
  const state = { accountId: A, row, error: null, access: [], accessError: null, read: null, sessionRead: null, sessionAccount: null, headers: [] };
  const calls = [];
  const client = { auth: {
    async getUser() { return { data: { user: state.accountId ? { id: state.accountId } : null }, error: null }; },
    async getSession() { if (state.sessionRead) await state.sessionRead; const id = state.sessionAccount ?? state.accountId;
      return { data: { session: id ? { user: { id }, access_token: 'test-token-' + id } : null }, error: null }; },
  },
    from(name) { assert.equal(name, 'my_organizer_applications'); const query = {
      select() { return query; }, order() { return query; }, limit(n) { assert.equal(n, 1); return query; },
      async maybeSingle() { if (state.read) await state.read; return { data: state.row, error: state.error }; },
    }; return query; },
    rpc(name, args) {
      calls.push([name, args]);
      let response;
      if (name === 'my_organizer_access') response = { data: state.access, error: state.accessError };
      else response = { data: [{ ...row, id: name === 'submit_organizer_application' ? 'new-application' : args.p_application_id,
        status: name === 'withdraw_organizer_application' ? 'withdrawn' : 'pending', rejection_reason: null }], error: null };
      const result = Promise.resolve(response);
      result.setHeader = (key, value) => { state.headers.push([key, value]); return result; };
      return result;
    },
  };
  const api = compile('../src/services/organizerApplicationRepository.ts', {
    './supabase': { getSupabase: () => client }, './organizerApplications': applicationTypes,
  });
  return { api, state, calls, rejected };
}

test('the actual repository routes rejection/withdrawal to submit with a new ID, and pending edits to update', async () => {
  const { api, rejected, calls } = repository(); const before = structuredClone(rejected);
  const saved = await api.saveMyOrganizerApplication(rejected.draft, rejected, A);
  assert.equal(saved.id, 'new-application'); assert.equal(calls[0][0], 'submit_organizer_application');
  assert.equal('p_application_id' in calls[0][1], false); assert.deepEqual(rejected, before);
  await api.saveMyOrganizerApplication(rejected.draft, record('withdrawn'), A); assert.equal(calls[1][0], 'submit_organizer_application');
  const edited = await api.saveMyOrganizerApplication(rejected.draft, record(), A);
  assert.equal(calls[2][0], 'update_organizer_application'); assert.equal(edited.id, rejected.id);
  assert.throws(() => api.saveMyOrganizerApplication(rejected.draft, rejected, B), /another account/);
  assert.throws(() => api.saveMyOrganizerApplication(rejected.draft, record('approved'), A), /decided/);
});

test('the actual repository displays rejection and revocation reasons without treating failed access reads as approval', async () => {
  const { api, state } = repository();
  assert.equal((await api.loadMyOrganizerApplication(A)).reviewerNote, 'Please clarify your affiliation.');
  state.row = { ...state.row, status: 'approved', approved_organizer_id: 'organizer-1' };
  state.access = [{ organizer_id: 'organizer-1', posting_revoked_at: '2026-12-03T12:00:00Z', posting_revocation_reason: 'Posting access revoked.' }];
  const revoked = await api.loadMyOrganizerApplication(A);
  assert.equal(revoked.status, 'revoked'); assert.equal(revoked.reviewerNote, 'Posting access revoked.');
  state.accessError = new Error('Access unavailable'); await assert.rejects(api.loadMyOrganizerApplication(A), /Access unavailable/);
});

test('the repository rejects switched-account reads and mutations instead of relabeling another account response', async () => {
  const { api, state, rejected, calls } = repository();
  state.accountId = B; await assert.rejects(api.loadMyOrganizerApplication(A), /account changed/);
  await assert.rejects(api.saveMyOrganizerApplication(rejected.draft, rejected, A), /account changed/);
  await assert.rejects(api.withdrawMyOrganizerApplication(rejected.id, A), /account changed/); assert.equal(calls.length, 0);
  state.accountId = A; const pending = deferred(); state.read = pending.promise;
  const read = api.loadMyOrganizerApplication(A); await settle(); state.accountId = B; pending.resolve();
  await assert.rejects(read, /account changed/);
});

function statusView(snapshot) {
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(x => x !== null && x !== false) });
  const react = { createElement };
  const { default: Screen } = compile('../src/screens/auth/OrganizerApplicationStatusScreen.tsx', {
    react, 'react-native': { View: 'View', ScrollView: 'ScrollView', Text: 'Text', TouchableOpacity: 'Button', ActivityIndicator: 'Loading', StyleSheet: { create: x => x }, Alert: { alert() {} } },
    '../../components/AppText': { Text: 'Text' }, '../../constants/typography': { fonts: {}, fontSizes: {} },
    '@react-navigation/native': { useNavigation: () => ({ navigate() {} }) },
    '../../contexts/AuthContext': { useAuth: () => ({ status: 'signed_in' }) },
    '../../constants/features': { INTERESTS_ENABLED: false }, '../../services/organizerApplications': applicationTypes,
    '../../hooks/useOrganizerApplication': { useOrganizerApplication: () => ({ refresh() {}, withdraw() {}, ...snapshot }) },
  });
  const elements = [];
  const visit = node => { if (node && typeof node === 'object') { elements.push(node); node.children.forEach(visit); } };
  visit(Screen());
  const text = node => typeof node === 'string' ? node : node?.children?.map(text).join(' ') ?? '';
  return { text: text(elements[0]), elements };
}

test('the actual status screen shows each state and reason, and enables only the permitted actions', () => {
  for (const status of ['pending', 'approved', 'rejected', 'revoked']) {
    const app = { ...record(status), reviewerNote: status === 'revoked' ? 'Posting access revoked.' : record(status).reviewerNote };
    const view = statusView({ application: app, loading: false, stale: false, error: null });
    assert.ok(view.text.includes(applicationTypes.ORGANIZER_STATUS_LABELS[status]));
    if (app.reviewerNote) assert.ok(view.text.includes(app.reviewerNote));
    assert.equal(view.text.includes('Edit and reapply'), status === 'rejected');
    assert.equal(view.text.includes('Withdraw application'), status === 'pending');
  }
});

test('loading, missing, stale and failure screens do not expose stale edit/reapply/withdraw actions', () => {
  for (const status of ['pending', 'rejected']) {
    for (const patch of [{ loading: true }, { stale: true }, { error: 'Offline' }]) {
      const view = statusView({ application: record(status), loading: false, stale: false, error: null, ...patch });
      assert.equal(view.text.includes('Edit and reapply'), false); assert.equal(view.text.includes('Withdraw application'), false);
    }
  }
  assert.match(statusView({ application: null, loading: false, error: null }).text, /No organizer application found/);
  assert.match(statusView({ application: null, loading: false, error: 'Offline' }).text, /Offline.*Try again/);
  assert.ok(statusView({ application: null, loading: true }).elements.some(x => x.type === 'Loading'));
});

test('the production hook masks an old account before effects and wires background/session cleanup', async () => {
  const state = [], memo = []; let slot = 0, effect = null, installed = null, cleanup = null;
  let accountId = A, appListener, authListener, loads = 0; const removed = [];
  const react = {
    useState(make) { const i = slot++; if (!(i in state)) state[i] = typeof make === 'function' ? make() : make; return [state[i], x => { state[i] = x; }]; },
    useSyncExternalStore(_subscribe, get) { return get(); },
    useCallback(callback, deps) { const i = slot++; if (!memo[i] || deps.some((d, n) => d !== memo[i].deps[n])) memo[i] = { deps, callback }; return memo[i].callback; },
  };
  const realState = await import('../src/services/organizerApplicationState.ts');
  const api = compile('../src/hooks/useOrganizerApplication.ts', {
    react, 'react-native': { AppState: { currentState: 'active', addEventListener(event, callback) {
      assert.equal(event, 'change'); appListener = callback; return { remove() { removed.push('app'); } };
    } } },
    '@react-navigation/native': { useFocusEffect(callback) { effect = callback; } },
    '../contexts/AuthContext': { useAuth: () => ({ user: accountId ? { id: accountId } : null }) },
    '../services/supabase': { getSupabase: () => ({ auth: { onAuthStateChange(callback) {
      authListener = callback; return { data: { subscription: { unsubscribe() { removed.push('session'); } } } };
    } } }) },
    '../services/organizerApplicationRepository': { async loadMyOrganizerApplication(id) { loads++; return record('pending', id); }, async withdrawMyOrganizerApplication() { throw Error('Unexpected write'); } },
    '../services/organizerApplicationState': realState,
  });
  const render = () => { slot = 0; return api.useOrganizerApplication(); };
  const flushEffect = () => { if (effect !== installed) { cleanup?.(); installed = effect; cleanup = effect(); } };
  assert.equal(render().loading, true); flushEffect(); await settle(); assert.equal(render().application.accountId, A);
  appListener('background'); assert.equal(render().stale, true); appListener('active'); await settle();
  assert.equal(render().stale, false); assert.equal(loads, 2);
  accountId = B;
  assert.equal(render().application, null, 'before the account-change effect, A is already hidden');
  flushEffect(); await settle(); assert.equal(render().application.accountId, B);
  authListener('TOKEN_REFRESHED', { user: { id: B } }); await settle(); assert.equal(loads, 4);
  accountId = null; assert.equal(render().application, null); flushEffect();
  assert.deepEqual(removed, ['app', 'session', 'app', 'session']);
});

test('a read completed in the background cannot mark the last known status fresh', async () => {
  const slow = deferred(); let calls = 0;
  const store = createOrganizerApplicationState(async () => {
    calls++;
    return calls === 1 ? record('pending') : calls === 2 ? slow.promise : record('revoked');
  });
  const source = observers(); const stop = observeOrganizerApplicationStatus(store, A, source.sources); await settle();
  const refresh = store.refresh(); source.app('background'); slow.resolve(record('approved')); await refresh;
  assert.equal(store.getSnapshot().application.status, 'pending'); assert.equal(store.getSnapshot().stale, true);
  source.app('active'); await settle(); assert.equal(store.getSnapshot().application.status, 'revoked');
  assert.equal(store.getSnapshot().stale, false); stop();
});

test('a screen opened while backgrounded waits for foreground; signed-out reads are not missing applications', async () => {
  let calls = 0; const store = createOrganizerApplicationState(async () => { calls++; return null; });
  const source = observers('background'); const stop = observeOrganizerApplicationStatus(store, A, source.sources);
  await settle(); assert.equal(calls, 0); source.app('active'); await settle(); assert.equal(calls, 1); stop();
  const { api, state } = repository(); state.accountId = null;
  await assert.rejects(api.loadMyOrganizerApplication(A), /Sign in again/);
  assert.equal(await api.loadMyOrganizerApplication(), null);
});

test('a switch between getUser and getSession cannot submit the previous account draft under the new account', async () => {
  const { api, state, rejected, calls } = repository(); const slow = deferred(); state.sessionRead = slow.promise;
  const save = api.saveMyOrganizerApplication(rejected.draft, rejected, A); await settle();
  state.accountId = B; slow.resolve(); await assert.rejects(save, /account changed/); assert.equal(calls.length, 0);
});

test('submit and withdraw bind the initiating access token instead of relying on a mutable client session', async () => {
  const { api, state, rejected } = repository();
  await api.saveMyOrganizerApplication(rejected.draft, rejected, A); await api.withdrawMyOrganizerApplication(rejected.id, A);
  assert.deepEqual(state.headers, [['Authorization', 'Bearer test-token-' + A], ['Authorization', 'Bearer test-token-' + A]]);
});
