// Real REST integration. Disposable loopback stack only; never hosted Supabase.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { localConnection } from '../../../scripts/importer/local-connection.mjs';
import { createManagementRepository } from '../src/managementRepository.js';

const c = localConnection();
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(c.API_URL).hostname), 'Local Supabase required');
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const publicKey = c.PUBLISHABLE_KEY ?? c.ANON_KEY;
const admin = createClient(c.API_URL, c.SECRET_KEY ?? c.SERVICE_ROLE_KEY, options);
const anon = createClient(c.API_URL, publicKey, options);
const sessions = [];
const run = randomUUID();
const unwrap = result => { assert.ifError(result.error); return result.data; };
async function user(kind) {
  const email = `management-${kind}-${run}@example.test`, password = randomUUID() + 'Aa1!';
  const id = unwrap(await admin.auth.admin.createUser({ email, password, email_confirm: true })).user.id;
  unwrap(await admin.from('profiles').insert({ id, display_name: 'Local management ' + kind, role: 'student' }));
  const client = createClient(c.API_URL, publicKey, options);
  unwrap(await client.auth.signInWithPassword({ email, password }));
  sessions.push(client);
  return { id, client };
}
let repository, originalConfig;
try {
  const reviewer = await user('reviewer'), applicant = await user('applicant'), student = await user('student');
  unwrap(await admin.from('content_reviewer_memberships').insert({ profile_id: reviewer.id }));
  repository = createManagementRepository(reviewer.client, { getSessionUserId: () => reviewer.id });
  originalConfig = await repository.config();
  await repository.setConfig('organizer_content_enabled', true);
  const application = unwrap(await applicant.client.rpc('submit_organizer_application', {
    p_organizer_name: 'Local management ' + run, p_organizer_kind: 'informal_group', p_contact_name: 'Fixture',
    p_contact_role: 'Host', p_affiliation_url: 'https://example.test', p_amherst_street_address: null,
    p_about: 'Local management verification.', p_plans_events: true, p_plans_deals: true,
    p_estimated_posting_frequency: 'weekly', p_accept_terms: true,
  }))[0];
  const organizerId = unwrap(await reviewer.client.rpc('approve_organizer_application', { p_application_id: application.id }))[0].organizer_id;
  const organizer = (await repository.organizers()).find(row => row.id === organizerId);
  assert.ok(organizer);
  assert.equal(organizer.organizer_publishing_settings.weekly_cap, 3);
  assert.ok((await repository.contact(organizerId)).contact_email);
  assert.ok((await repository.audit(organizerId)).some(row => row.action === 'application_approved'));
  const categoryId = unwrap(await applicant.client.rpc('listing_categories'))[0].id;
  const venueId = unwrap(await admin.from('venues').select('id').limit(1).single()).id;
  const from = new Date(Date.now() + 86400000).toISOString(), until = new Date(Date.now() + 3 * 86400000).toISOString();
  async function publish(type, label) {
    const common = { organizerId, requestKey: randomUUID(), title: label + ' ' + run, description: 'Local integration fixture',
      listingUrl: null, location: { venueId, streetAddress: null } };
    const p_input = type === 'event'
      ? { ...common, categoryIds: [categoryId], startsAt: from, endsAt: until, timezone: 'America/New_York' }
      : { ...common, categoryId, validFrom: from, validUntil: until, terms: 'Local test only', eligibilityNote: null };
    const result = unwrap(await applicant.client.rpc('publish_organizer_' + type, { p_input }));
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.listingId;
  }
  async function visible(type, id) {
    const data = unwrap(await student.client.rpc(type + '_details', { ['p_' + type + '_id']: id }));
    return data.length > 0;
  }
  async function unchangedGrants() {
    assert.equal(unwrap(await applicant.client.rpc('can_manage_organizer', { p_organizer_id: organizerId })), true);
    const state = unwrap(await admin.from('organizers').select('posting_revoked_at').eq('id', organizerId).single());
    assert.equal(state.posting_revoked_at, null);
  }
  for (const client of [student.client, applicant.client, anon]) {
    for (const [rpc, args] of [
      ['reviewer_list_listings', {}], ['reviewer_list_listing_activity', {}], ['reviewer_list_app_config', {}],
      ['reviewer_set_weekly_cap', { p_organizer_id: organizerId, p_weekly_cap: 50 }],
      ['reviewer_set_app_config', { p_key: 'organizer_content_enabled', p_value: false }],
      ['reviewer_remove_organizer_listings', { p_organizer_id: organizerId, p_reason: 'Forbidden' }],
      ['revoke_organizer', { p_organizer_id: organizerId, p_reason: 'Forbidden' }],
    ]) assert.equal((await client.rpc(rpc, args)).error?.code, '42501', rpc);
    for (const table of ['audit_log', 'organization_contacts']) {
      const result = await client.from(table).select('*');
      assert.ok(result.error?.code === '42501' || result.data?.length === 0, table + ' is private');
    }
  }
  const nonreviewer = createManagementRepository(student.client, { getSessionUserId: () => student.id });
  await assert.rejects(nonreviewer.organizerDetails(organizerId), /Reviewer access/);
  console.log('PASS: approved organizer/cap/private contact/full audit reads; anonymous, applicant and student reviewer denial.');

  await repository.setCap(organizerId, 0);
  const paused = unwrap(await applicant.client.rpc('organizer_publishing_context', { p_organizer_id: organizerId }));
  assert.equal(paused.weeklyCap, 0); assert.equal(paused.remainingThisWeek, 0);
  await repository.setCap(organizerId, 10);
  const eventId = await publish('event', 'Single Event'), dealId = await publish('deal', 'Single Deal');
  assert.equal(await visible('event', eventId), true);
  assert.equal(await visible('deal', dealId), true);
  const scoped = await repository.listings({ organizerId, query: run, status: 'live' });
  assert.deepEqual(new Set(scoped.map(row => row.listing_id)), new Set([eventId, dealId]));
  assert.ok(scoped.every(row => row.organizer_id === organizerId && row.status === 'live'));
  const details = await repository.organizerDetails(organizerId);
  assert.equal(details.listings.length, 2); assert.ok(details.contact.contact_email);
  assert.equal((await student.client.rpc('reviewer_remove_listing', { p_listing_type: 'event', p_listing_id: eventId, p_reason: 'Forbidden' })).error?.code, '42501');
  assert.equal((await reviewer.client.rpc('reviewer_remove_listing', { p_listing_type: 'event', p_listing_id: eventId, p_reason: '  ' })).error?.code, '22023');
  await repository.removeListing('event', eventId, 'Local event removal');
  await repository.removeListing('deal', dealId, 'Local deal removal');
  await repository.removeListing('event', eventId, 'Retry after uncertain response');
  assert.equal(await visible('event', eventId), false); assert.equal(await visible('deal', dealId), false);
  const removed = await repository.listings({ organizerId, status: 'removed' });
  assert.equal(removed.length, 2);
  assert.equal(removed.find(row => row.listing_id === eventId).status_reason, 'Local event removal');
  await unchangedGrants();
  assert.equal(unwrap(await applicant.client.rpc('organizer_publishing_context', { p_organizer_id: organizerId })).remainingThisWeek, 8);
  const imported = unwrap(await admin.from('events').select('id').eq('source_type', 'localist').limit(1).single());
  assert.equal((await reviewer.client.rpc('reviewer_remove_listing', { p_listing_type: 'event', p_listing_id: imported.id, p_reason: 'Must not change' })).error?.code, 'P0002');
  assert.ok(!(await repository.listings()).some(row => row.listing_id === imported.id));
  console.log('PASS: real event/deal publishing, server filters, individual removal, retry, required reason, student visibility and Localist protection.');

  const bulkEvent = await publish('event', 'Bulk Event'), bulkDeal = await publish('deal', 'Bulk Deal');
  const ledgerBefore = unwrap(await admin.from('organizer_publications').select('*').eq('organizer_id', organizerId));
  assert.equal(await repository.removeAll(organizerId, 'Local bulk removal'), 2);
  assert.equal(await visible('event', bulkEvent), false); assert.equal(await visible('deal', bulkDeal), false);
  assert.deepEqual(unwrap(await admin.from('organizer_publications').select('*').eq('organizer_id', organizerId)), ledgerBefore);
  await unchangedGrants();
  const afterBulk = await publish('event', 'After Bulk');
  assert.equal(await visible('event', afterBulk), true);
  console.log('PASS: bulk removal covers events/deals, preserves membership/cap/ledger, and allows later publishing.');

  const localistBefore = unwrap(await student.client.from('events').select('id').eq('source_type', 'localist'));
  await repository.setConfig('organizer_content_enabled', false);
  assert.equal(await visible('event', afterBulk), false);
  assert.equal((await repository.listings({ organizerId, status: 'hidden' })).find(row => row.listing_id === afterBulk).status, 'hidden');
  assert.deepEqual(unwrap(await student.client.from('events').select('id').eq('source_type', 'localist')), localistBefore);
  await repository.setConfig('organizer_content_enabled', true);
  assert.equal(await visible('event', afterBulk), true);
  await repository.setConfig('localist_sync_enabled', false);
  assert.equal((await repository.config()).find(row => row.key === 'localist_sync_enabled').value, false);
  assert.deepEqual(unwrap(await student.client.from('events').select('id').eq('source_type', 'localist')), localistBefore);
  await repository.setConfig('default_weekly_cap', 4);
  assert.equal((await repository.config()).find(row => row.key === 'default_weekly_cap').value, 4);
  assert.equal((await repository.organizers()).find(row => row.id === organizerId).organizer_publishing_settings.weekly_cap, 10);
  console.log('PASS: typed configuration RPCs, organizer visibility switch, unchanged Localist visibility and explicit organizer caps.');

  assert.equal((await reviewer.client.rpc('revoke_organizer', { p_organizer_id: organizerId, p_reason: '' })).error?.code, '22023');
  await repository.revoke(organizerId, 'Local revocation reason');
  const revoked = (await repository.organizers()).find(row => row.id === organizerId);
  assert.ok(revoked.posting_revoked_at);
  assert.equal(revoked.posting_revocation_reason, 'Local revocation reason');
  assert.equal(revoked.posting_revoked_by, reviewer.id);
  assert.equal(await visible('event', afterBulk), false);
  const blocked = unwrap(await applicant.client.rpc('organizer_publishing_context', { p_organizer_id: organizerId }));
  assert.equal(blocked.blockedCode, 'posting_revoked');
  const timeline = await repository.audit(organizerId);
  for (const action of ['application_approved', 'listing_removed', 'organizer_revoked', 'weekly_cap_changed']) assert.ok(timeline.some(row => row.action === action), action);
  assert.ok(timeline.some(row => row.event_id === eventId && row.actor_profile_id === reviewer.id));
  assert.ok(timeline.some(row => row.deal_id === dealId));
  assert.equal(timeline.filter(row => row.action === 'listing_removed' && row.event_id === eventId).length, 1, 'idempotent retry has one audit row');
  assert.ok((await repository.listings({ organizerId, status: 'hidden' })).some(row => row.listing_id === afterBulk && row.organizer_posting_revoked));
  console.log('PASS: revocation reason/reviewer/time, hidden listings, blocked posting, complete application/listing/revocation audit and idempotent removal.');
} finally {
  // Restore only configuration on this disposable local stack, even after a failed assertion.
  if (originalConfig) for (const row of originalConfig) await repository.setConfig(row.key, row.value);
  for (const client of sessions) await client.auth.signOut({ scope: 'local' });
}
