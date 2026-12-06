export const MANAGEMENT_LIMIT = 500;
const statuses = new Set(['live', 'hidden', 'withdrawn', 'removed', 'expired']);
const configTypes = { organizer_content_enabled: 'boolean', localist_sync_enabled: 'boolean', default_weekly_cap: 'cap' };

function cap(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 50) throw new Error('Enter a whole publication cap between 0 and 50.');
  return value;
}
function reason(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 1000) {
    throw new Error('Enter a reason between 1 and 1,000 characters.');
  }
  return value.trim();
}
function requestError(error) {
  const messages = {
    '42501': 'This action is not allowed for your account.',
    P0002: 'The organizer or listing is no longer available. Refresh the list.',
    '22023': 'Check the supplied value or reason and try again.',
    '55000': 'This record changed or is no longer eligible for this action. Refresh the list.',
  };
  const failure = new Error(messages[error.code] ?? 'The request could not be confirmed. Refresh to check the saved state before retrying.');
  failure.code = error.code;
  if (['reason', 'weekly_cap', 'status', 'key', 'value', 'listing_type'].includes(error.hint)) failure.field = error.hint;
  if (statuses.has(error.hint)) failure.message += ' Current status: ' + error.hint + '.';
  return failure;
}

export function createManagementRepository(client, { getSessionUserId } = {}) {
  function assertSession(actor) {
    if (getSessionUserId && (!actor || actor !== getSessionUserId())) throw new Error('Your session changed. Sign in again.');
  }
  async function read(request, actor) {
    assertSession(actor);
    const { data, error } = await request();
    assertSession(actor);
    if (error) throw requestError(error);
    return data;
  }
  async function checked(operation) {
    const actor = getSessionUserId?.();
    assertSession(actor);
    const access = await client.rpc('is_content_reviewer');
    assertSession(actor);
    if (access.error || access.data !== true) throw new Error('Reviewer access required.');
    const result = await operation(actor);
    assertSession(actor);
    return result;
  }
  const rpc = (actor, name, args = {}) => read(() => client.rpc(name, args), actor);
  const contact = (actor, id) => read(() => client.from('organization_contacts')
    .select('contact_email').eq('organizer_id', id).maybeSingle(), actor);
  const listings = (actor, { organizerId = null, status = null, query = null } = {}) => rpc(actor, 'reviewer_list_listings', {
    p_organizer_id: organizerId, p_status: status, p_query: query, p_limit: MANAGEMENT_LIMIT,
  });
  async function audit(actor, organizerId = null) {
    let query = client.from('audit_log').select('id,actor_profile_id,action,organizer_id,organizer_application_id,event_id,deal_id,details,created_at');
    if (organizerId) query = query.eq('organizer_id', organizerId);
    const [all, named] = await Promise.all([
      read(() => query.order('created_at', { ascending: false }).order('id', { ascending: false }).limit(MANAGEMENT_LIMIT), actor),
      rpc(actor, 'reviewer_list_listing_activity', { p_organizer_id: organizerId, p_limit: MANAGEMENT_LIMIT }),
    ]);
    // Enrich the bounded full timeline; never replace it with the listing-only RPC,
    // which intentionally excludes application decisions and revocations.
    const names = new Map(named.map(row => [row.id, row]));
    return all.map(row => ({ ...row, ...names.get(row.id) }));
  }
  return {
    organizers: () => checked(actor => read(() => client.from('organizers')
      .select('id,name,source_type,active,approved_at,posting_revoked_at,posting_revoked_by,posting_revocation_reason,organizer_publishing_settings(weekly_cap)')
      .eq('source_type', 'amherst_connect').not('approved_at', 'is', null)
      .order('created_at', { ascending: false }).order('id').limit(MANAGEMENT_LIMIT), actor)),
    contact: id => checked(actor => contact(actor, id)),
    listings: filters => checked(actor => listings(actor, filters)),
    audit: id => checked(actor => audit(actor, id)),
    organizerDetails: id => checked(async actor => {
      const [privateContact, owned, activity] = await Promise.all([
        contact(actor, id), listings(actor, { organizerId: id }), audit(actor, id),
      ]);
      return { contact: privateContact, listings: owned, activity };
    }),
    revoke: (id, value) => checked(actor => rpc(actor, 'revoke_organizer', { p_organizer_id: id, p_reason: reason(value) })),
    setCap: (id, value) => checked(actor => rpc(actor, 'reviewer_set_weekly_cap', { p_organizer_id: id, p_weekly_cap: cap(value) })),
    removeListing: (type, id, value) => checked(actor => {
      if (type !== 'event' && type !== 'deal') throw new Error('Choose an event or deal.');
      return rpc(actor, 'reviewer_remove_listing', { p_listing_type: type, p_listing_id: id, p_reason: reason(value) });
    }),
    removeAll: (id, value) => checked(actor => rpc(actor, 'reviewer_remove_organizer_listings', { p_organizer_id: id, p_reason: reason(value) })),
    config: () => checked(actor => rpc(actor, 'reviewer_list_app_config')),
    setConfig: (key, value) => checked(actor => {
      const type = configTypes[key];
      if (!type) throw new Error('Unsupported configuration setting.');
      if (type === 'cap') cap(value);
      else if (typeof value !== 'boolean') throw new Error('Choose enabled or paused.');
      return rpc(actor, 'reviewer_set_app_config', { p_key: key, p_value: value });
    }),
  };
}
