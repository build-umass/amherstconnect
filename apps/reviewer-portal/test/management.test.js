import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { createLiveManagement } from '../src/liveManagement.js';
const settle = () => new Promise(resolve => setImmediate(resolve));
function setup(t, overrides = {}) {
  const window = new Window(); t.after(() => window.close()); const document = window.document;
  const element = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    node.append(...children); return node;
  };
  const button = (text, action, cls = '') => { const node = element('button', { class: cls }, text); node.addEventListener('click', action); return node; };
  const org = { id: 'org', name: 'Approved organizer', source_type: 'amherst_connect', active: true, approved_at: '2026-12-01T15:00:00Z', organizer_publishing_settings: { weekly_cap: 3 } };
  const rows = [
    { listing_id: 'event', listing_type: 'event', organizer_id: 'org', organizer_name: org.name, title: 'Community event', status: 'live' },
    { listing_id: 'deal', listing_type: 'deal', organizer_id: 'org', organizer_name: org.name, title: 'Coffee offer', status: 'hidden', organizer_posting_revoked: false },
  ];
  const activity = [{ id: 'audit', action: 'application_approved', actor_profile_id: 'reviewer', organizer_id: 'org', created_at: '2026-12-01T15:00:00Z' }];
  const config = [
    { key: 'organizer_content_enabled', value: true }, { key: 'localist_sync_enabled', value: false }, { key: 'default_weekly_cap', value: 3 },
  ];
  const calls = []; let active = true;
  const repo = {
    organizers: async () => [org],
    listings: async filters => { calls.push(['listings', filters]); return rows.filter(row => !filters?.status || row.status === filters.status); },
    organizerDetails: async id => { calls.push(['details', id]); return { contact: { contact_email: 'fixture@example.test' }, listings: rows, activity }; },
    audit: async () => activity,
    removeListing: async (...args) => { calls.push(['remove', ...args]); rows.find(row => row.listing_id === args[1]).status = 'removed'; },
    removeAll: async (...args) => { calls.push(['bulk', ...args]); rows.forEach(row => { if (['live', 'hidden'].includes(row.status)) row.status = 'removed'; }); return 2; },
    revoke: async (...args) => { calls.push(['revoke', ...args]); org.posting_revoked_at = '2026-12-06T15:00:00Z'; org.posting_revocation_reason = args[1]; org.posting_revoked_by = 'reviewer-id'; },
    setCap: async (...args) => { calls.push(['cap', ...args]); org.organizer_publishing_settings.weekly_cap = args[1]; return [{ weekly_cap: args[1], remaining_this_week: 0 }]; },
    config: async () => config,
    setConfig: async (...args) => { calls.push(['config', ...args]); config.find(row => row.key === args[0]).value = args[1]; return [{ key: args[0], value: args[1] }]; },
    ...overrides,
  };
  const view = createLiveManagement({ element, button, repository: repo, isActive: () => active });
  const open = tab => document.body.replaceChildren(view.view(tab));
  const click = text => { const node = [...document.querySelectorAll('button')].find(b => b.textContent === text); assert.ok(node, 'Missing ' + text); node.click(); };
  const set = (selector, value) => { const node = document.querySelector(selector); assert.ok(node, 'Missing ' + selector); node.value = value; node.dispatchEvent(new window.Event('input')); };
  const reason = value => set('#moderation-reason', value);
  const submit = () => document.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  return { document, open, click, set, reason, submit, calls, org, rows, deactivate: () => { active = false; document.body.replaceChildren(); } };
}
test('organizer detail shows private contact, event/deal history and full audit', async t => {
  const v = setup(t); v.open('Organizers'); await settle(); v.click('Approved organizer'); await settle();
  assert.match(v.document.body.textContent, /Weekly publication cap: 3/);
  assert.match(v.document.body.textContent, /fixture@example.test/);
  for (const text of ['Community event', 'Coffee offer', 'application approved', 'Revoke posting access', 'Review cap change', 'Remove all listings']) assert.match(v.document.body.textContent, new RegExp(text));
  assert.deepEqual(v.calls.filter(([name]) => name === 'details'), [['details', 'org']]);
});
test('individual removal requires confirmation and a reason; a duplicate click saves only once', async t => {
  const v = setup(t); v.open('Listings'); await settle();
  v.click('Remove listing'); assert.equal(v.calls.filter(([name]) => name === 'remove').length, 0);
  v.click('Confirm removal'); assert.match(v.document.body.textContent, /Enter a reason/);
  v.reason('Misleading content'); v.click('Confirm removal'); v.click('Confirm removal'); await settle();
  assert.deepEqual(v.calls.filter(([name]) => name === 'remove'), [['remove', 'event', 'event', 'Misleading content']]);
  assert.match(v.document.body.textContent, /Organizer posting access is unchanged/);
  assert.equal(v.rows[0].status, 'removed');
});
test('bulk removal never invokes revocation; confirmation explains retained access and slots', async t => {
  const v = setup(t); v.open('Organizers'); await settle(); v.click('Approved organizer'); await settle();
  v.click('Remove all listings'); assert.match(v.document.body.textContent, /Posting access is not revoked/);
  v.click('Confirm bulk removal'); assert.match(v.document.body.textContent, /Enter a reason/);
  v.reason('Bulk moderation'); v.click('Confirm bulk removal'); await settle();
  assert.deepEqual(v.calls.filter(([name]) => ['bulk', 'revoke'].includes(name)), [['bulk', 'org', 'Bulk moderation']]);
  assert.equal(v.org.posting_revoked_at, undefined); assert.equal(v.org.organizer_publishing_settings.weekly_cap, 3);
  assert.match(v.document.body.textContent, /2 listing\(s\) removed/);
});
test('revocation is a distinct reasoned action and refreshed detail displays the saved reason', async t => {
  const v = setup(t); v.open('Organizers'); await settle(); v.click('Approved organizer'); await settle();
  v.click('Revoke posting access'); assert.match(v.document.body.textContent, /separate from removing listings/);
  v.reason('Repeated violations'); v.click('Confirm revocation'); await settle();
  assert.deepEqual(v.calls.filter(([name]) => ['bulk', 'revoke'].includes(name)), [['revoke', 'org', 'Repeated violations']]);
  assert.match(v.document.body.textContent, /Revocation reason: Repeated violations/);
  assert.match(v.document.body.textContent, /Revoked by: reviewer-id/);
  assert.ok(![...v.document.querySelectorAll('button')].some(b => b.textContent === 'Revoke posting access'));
});
test('cap controls validate whole numbers, confirm zero and display returned remaining allowance', async t => {
  const v = setup(t); v.open('Organizers'); await settle(); v.click('Approved organizer'); await settle();
  v.set('#weekly-cap', '1.5'); v.click('Review cap change'); v.click('Confirm cap change');
  assert.match(v.document.body.textContent, /whole publication cap/); assert.equal(v.calls.filter(([name]) => name === 'cap').length, 0);
  v.click('Cancel action'); v.set('#weekly-cap', '0'); v.click('Review cap change');
  assert.match(v.document.body.textContent, /Zero pauses new posts/); v.click('Confirm cap change'); await settle();
  assert.deepEqual(v.calls.filter(([name]) => name === 'cap'), [['cap', 'org', 0]]);
  assert.match(v.document.body.textContent, /Weekly cap saved: 0. Remaining this week: 0/);
});
test('listing search and combined filters are submitted to the server instead of filtering a limited client list', async t => {
  const v = setup(t); v.open('Listings'); await settle();
  v.set('#live-listing-search', 'Coffee'); v.set('#listing-status', 'hidden'); v.set('#listing-organizer', 'org'); v.submit(); await settle();
  assert.deepEqual(v.calls.filter(([name]) => name === 'listings').at(-1), ['listings', { query: 'Coffee', status: 'hidden', organizerId: 'org' }]);
  assert.match(v.document.body.textContent, /Coffee offer/); assert.doesNotMatch(v.document.body.textContent, /Community event/);
  v.click('Coffee offer'); assert.ok(v.document.querySelector('aside[aria-label="Listing details"]'));
  assert.match(v.document.body.textContent, /Organizer content paused/);
});
test('withdrawn, removed and expired rows are visible but have no arbitrary status or removal controls', async t => {
  const v = setup(t, { listings: async () => ['withdrawn', 'removed', 'expired'].map((status, i) => ({ listing_id: String(i), listing_type: 'deal', title: status + ' deal', status, organizer_name: 'Organizer' })) });
  v.open('Listings'); await settle();
  for (const status of ['withdrawn', 'removed', 'expired']) assert.match(v.document.body.textContent, new RegExp(status + ' deal'));
  assert.ok(![...v.document.querySelectorAll('button')].some(b => b.textContent === 'Remove listing'));
});
test('config changes use the three allowed keys and require an explicit review and confirmation', async t => {
  const v = setup(t); v.open('Organizers'); await settle(); v.click('Configuration'); await settle();
  assert.equal(v.document.querySelectorAll('.configuration input').length, 3);
  const input = v.document.querySelector('#config-organizer_content_enabled'); input.checked = false;
  v.click('Review organizer content change'); assert.equal(v.calls.filter(([name]) => name === 'config').length, 0);
  assert.match(v.document.body.textContent, /hides organizer listings/); v.click('Confirm configuration change'); await settle();
  assert.deepEqual(v.calls.filter(([name]) => name === 'config'), [['config', 'organizer_content_enabled', false]]);
  assert.match(v.document.body.textContent, /Organizer content saved: Paused/);
  assert.match(v.document.body.textContent, /does not start an import or enable a schedule/);
});
test('full audit includes revocations and deals, safely displays reasons, and falls back to actor IDs', async t => {
  const v = setup(t, { audit: async () => [
    { action: 'organizer_revoked', actor_profile_id: 'reviewer-id', organizer_id: 'org', details: { reason: '<script>unsafe</script>' } },
    { action: 'listing_removed', actor_name: 'Reviewer name', deal_id: 'deal-id', details: { reason: 'Misleading offer' } },
  ] });
  v.open('Audit Log'); await settle();
  for (const value of ['organizer revoked', 'reviewer-id', 'Reviewer name', 'deal-id', 'Misleading offer', '<script>unsafe</script>']) assert.match(v.document.body.textContent, new RegExp(value));
  assert.equal(v.document.querySelectorAll('script').length, 0);
});
test('failed or stale mutations never show success; refresh and retry remain available', async t => {
  let count = 0;
  const v = setup(t, { removeListing: async () => { count++; throw new Error('This record changed.'); } });
  v.open('Listings'); await settle(); v.click('Remove listing'); v.reason('Reason'); v.click('Confirm removal'); await settle();
  assert.equal(count, 1); assert.match(v.document.body.textContent, /Refresh to check the saved state/);
  assert.doesNotMatch(v.document.body.textContent, /Listing removed from student views/);
  assert.equal(v.document.querySelector('#moderation-reason').value, 'Reason');
  v.click('Refresh listings'); await settle(); assert.equal(v.document.querySelector('#moderation-reason'), null);
});
test('old mutation completion cannot overwrite a newly selected tab or clear a newer busy state', async t => {
  let finish; const pending = new Promise(resolve => { finish = resolve; });
  const v = setup(t, { removeListing: () => pending });
  v.open('Listings'); await settle(); v.click('Remove listing'); v.reason('Reason'); v.click('Confirm removal');
  v.open('Audit Log'); await settle(); finish(); await settle();
  assert.equal(v.document.querySelector('h1').textContent, 'Audit log'); assert.doesNotMatch(v.document.body.textContent, /Listing removed/);
});
test('old private detail and configuration responses are discarded after session loss', async t => {
  let finish; const pending = new Promise(resolve => { finish = resolve; });
  const v = setup(t, { organizerDetails: () => pending, config: () => pending });
  v.open('Organizers'); await settle(); v.click('Approved organizer'); v.click('Configuration'); v.deactivate();
  finish({ contact: { contact_email: 'private@example.test' }, listings: [], activity: [] }); await settle();
  assert.equal(v.document.body.textContent, '');
});
test('empty, loading, failed-list and failed-config states do not substitute fixture data', async t => {
  let fail = true;
  const v = setup(t, { organizers: async () => { if (fail) throw new Error('Connection unavailable'); return []; }, config: async () => { throw new Error('Config unavailable'); } });
  v.open('Organizers'); assert.match(v.document.body.textContent, /Loading organizers/); await settle();
  assert.match(v.document.body.textContent, /Connection unavailable/); fail = false; v.click('Try again'); await settle();
  assert.match(v.document.body.textContent, /No approved organizers/); v.click('Configuration'); await settle();
  assert.match(v.document.body.textContent, /Config unavailable/); assert.ok(v.document.body.textContent.includes('Retry configuration'));
});

test('deal details show validity dates rather than empty event-only timestamps', async t => {
  const from = '2026-12-07T17:00:00Z', until = '2026-12-09T17:00:00Z';
  const v = setup(t, { listings: async () => [{ listing_id: 'dated-deal', listing_type: 'deal', title: 'Dated offer', status: 'live', organizer_name: 'Organizer', valid_from: from, valid_until: until }] });
  v.open('Listings'); await settle(); v.click('Dated offer');
  const details = v.document.querySelector('aside[aria-label="Listing details"]');
  const fields = [...details.querySelectorAll('dt')].map(node => [node.textContent, node.nextElementSibling.textContent]);
  const expected = value => new Date(value).toLocaleString('en-US', { timeZone: 'America/New_York' });
  assert.ok(fields.some(([label, value]) => label === 'Starts / valid from (ET)' && value === expected(from)));
  assert.ok(fields.some(([label, value]) => label === 'Ends / valid until (ET)' && value === expected(until)));
});
