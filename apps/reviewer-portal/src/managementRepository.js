export function createManagementRepository(client, { getSessionUserId } = {}) {
  function assertSession(actor) {
    if (getSessionUserId && (!actor || actor !== getSessionUserId())) {
      throw new Error('Your session changed. Sign in again.');
    }
  }

  async function read(request, actor) {
    assertSession(actor);
    const { data, error } = await request();
    assertSession(actor);
    if (error) {
      if (error.code === '42501') throw new Error('This action is not allowed for your account.');
      if (error.code === 'P0002') throw new Error('The published event is no longer available. Refresh the list.');
      throw new Error('The request could not be completed. Check your connection and try again.');
    }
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

  const contact = id => client.from('organization_contacts').select('contact_email').eq('organizer_id', id).maybeSingle();
  const events = organizerId => {
    let query = client.from('events').select('id,title,organizer_id,organizers(name),status,updated_at')
      .eq('source_type', 'amherst_connect').not('organizer_id', 'is', null).eq('status', 'published');
    if (organizerId !== undefined) query = query.eq('organizer_id', organizerId);
    return query.order('updated_at', { ascending: false }).order('id').limit(500);
  };
  const audit = organizerId => {
    let query = client.from('audit_log').select('id,actor_profile_id,action,organizer_id,organizer_application_id,event_id,created_at');
    if (organizerId) query = query.eq('organizer_id', organizerId);
    return query.order('created_at', { ascending: false }).order('id', { ascending: false }).limit(500);
  };

  // Each operation checks reviewer access afresh. Only this detail-load operation
  // shares its check across reads; database RLS still authorizes every request.
  const scoped = actor => ({
    contact: id => read(() => contact(id), actor),
    eventsFor: id => read(() => events(id), actor),
    audit: id => read(() => audit(id), actor),
  });

  return {
    organizers: () => checked(actor => read(() => client.from('organizers')
      .select('id,name,active,approved_at,posting_revoked_at,posting_revocation_reason,organizer_publishing_settings(weekly_cap)')
      .not('approved_at', 'is', null).order('created_at', { ascending: false }).order('id').limit(500), actor)),
    contact: id => checked(actor => scoped(actor).contact(id)),
    events: () => checked(actor => read(() => events(), actor)),
    eventsFor: id => checked(actor => scoped(actor).eventsFor(id)),
    audit: id => checked(actor => scoped(actor).audit(id)),
    async organizerDetails(id) {
      return checked(async actor => {
        const reads = scoped(actor);
        const [contact, events, activity] = await Promise.all([
          reads.contact(id), reads.eventsFor(id), reads.audit(id),
        ]);
        return { contact, events, activity };
      });
    },
    removeEvent: id => checked(actor => read(() => client.rpc('remove_organizer_event', { p_event_id: id }), actor)),
  };
}
