import { MANAGEMENT_LIMIT } from './managementRepository.js';
const date = value => value ? new Date(value).toLocaleString('en-US', { timeZone: 'America/New_York' }) : '—';
const listingStatuses = ['live', 'hidden', 'withdrawn', 'removed', 'expired'];
const configLabels = {
  organizer_content_enabled: 'Organizer content',
  localist_sync_enabled: 'UMass sync',
  default_weekly_cap: 'Fallback weekly publication cap',
};
const configEffects = {
  organizer_content_enabled: 'Pausing blocks publishing and editing and hides organizer listings from students. Localist events are unchanged.',
  localist_sync_enabled: 'Pausing stops new UMass imports. Existing events remain visible. Enabling does not start an import or enable a schedule.',
  default_weekly_cap: 'Used only for organizers without an explicit cap. Existing approval and reviewer-set caps are unchanged.',
};
const valueLabel = value => typeof value === 'boolean' ? value ? 'Enabled' : 'Paused' : String(value);
const capValue = row => {
  const settings = Array.isArray(row.organizer_publishing_settings) ? row.organizer_publishing_settings[0] : row.organizer_publishing_settings;
  return settings?.weekly_cap ?? null;
};

export function createLiveManagement({ element, button, repository, isActive }) {
  const root = element('section', { class: 'content-area' });
  let tab = 'Organizers', data = [], organizers = [], selected = null, detail = null;
  let status = 'loading', error = '', notice = '', detailError = '', detailLoading = false;
  let revision = 0, detailRevision = 0, actionRevision = 0, configRevision = 0;
  let busy = false, action = null, actionError = '';
  let filters = { organizerId: '', status: '', query: '' };
  let showConfig = false, configRows = [], configStatus = 'idle', configError = '';
  const valid = () => isActive(tab);
  const safeRender = () => { if (valid()) render(); };
  const muted = text => element('p', { class: 'muted' }, text);
  const badge = state => element('span', { class: 'badge badge-' + state }, state);
  const control = (text, fn, style = 'secondary') => {
    const node = button(text, () => { if (valid() && !busy) fn(); }, style);
    node.disabled = busy;
    return node;
  };
  function table(title, headings, rows) {
    return element('div', { class: 'table-wrap management-table', tabindex: '0' }, element('table', { 'aria-label': title },
      element('thead', {}, element('tr', {}, ...headings.map(h => element('th', { scope: 'col' }, h)))),
      element('tbody', {}, ...rows.map(cells => element('tr', {}, ...cells.map((cell, index) => element('td', {},
        element('span', { class: 'cell-label', 'aria-hidden': 'true' }, headings[index]), element('span', {}, cell))))))));
  }
  function auditTable(rows) {
    return table('Reviewer activity', ['Time (ET)', 'Actor', 'Action', 'Subject', 'Details'], rows.map(row => [
      date(row.created_at), row.actor_name ?? row.actor_profile_id ?? 'System', row.action.replaceAll('_', ' '),
      row.listing_title ?? row.organizer_name ?? row.organizer_application_id ?? row.organizer_id ?? row.listing_id ?? row.event_id ?? row.deal_id ?? 'Configuration',
      element('div', { class: 'audit-details' },
        ...(row.organizer_id ? [element('div', {}, 'Organizer: ' + row.organizer_id)] : []),
        ...(row.organizer_application_id ? [element('div', {}, 'Application: ' + row.organizer_application_id)] : []),
        ...((row.event_id ?? row.deal_id ?? row.listing_id) ? [element('div', {}, (row.deal_id || row.listing_type === 'deal' ? 'Deal: ' : 'Event: ') + (row.listing_id ?? row.event_id ?? row.deal_id))] : []),
        element('div', {}, row.details ? JSON.stringify(row.details) : '—')),
    ]));
  }
  async function load(keepOrganizer = null) {
    const current = ++revision;
    ++detailRevision;
    selected = null; detail = null; detailLoading = false; detailError = ''; error = ''; status = 'loading'; data = [];
    safeRender();
    try {
      let rows;
      if (tab === 'Organizers') rows = await repository.organizers();
      else if (tab === 'Listings') {
        const result = await Promise.all([repository.listings({
          organizerId: filters.organizerId || null, status: filters.status || null, query: filters.query.trim() || null,
        }), repository.organizers()]);
        rows = result[0];
        if (!valid() || revision !== current) return;
        organizers = result[1];
      } else rows = await repository.audit();
      if (!valid() || revision !== current) return;
      data = rows; status = 'ready'; safeRender();
      if (tab === 'Organizers' && keepOrganizer) {
        const row = data.find(item => item.id === keepOrganizer);
        if (row) await openOrganizer(row);
      }
    } catch (failure) {
      if (!valid() || revision !== current) return;
      data = []; status = 'error'; error = failure.message; safeRender();
    }
  }
  async function openOrganizer(row) {
    if (!valid() || busy) return;
    const current = ++detailRevision;
    selected = row; detail = null; detailError = ''; detailLoading = true; action = null; safeRender();
    try {
      const result = await repository.organizerDetails(row.id);
      if (!valid() || current !== detailRevision) return;
      detail = result;
    } catch (failure) {
      if (!valid() || current !== detailRevision) return;
      detailError = failure.message;
    }
    if (valid() && current === detailRevision) { detailLoading = false; safeRender(); }
  }
  async function loadConfig() {
    const current = ++configRevision;
    configStatus = 'loading'; configError = ''; configRows = []; safeRender();
    try {
      const rows = await repository.config();
      if (!valid() || tab !== 'Organizers' || current !== configRevision || !showConfig) return;
      configRows = rows; configStatus = 'ready';
    } catch (failure) {
      if (!valid() || tab !== 'Organizers' || current !== configRevision || !showConfig) return;
      configStatus = 'error'; configError = failure.message;
    }
    safeRender();
  }
  function beginAction(next) { action = next; actionError = ''; safeRender(); }
  async function confirm() {
    if (!valid() || busy || !action) return;
    const pending = action;
    if (['remove', 'bulk', 'revoke'].includes(pending.kind) &&
      (!pending.reason?.trim() || pending.reason.trim().length > 1000)) {
      actionError = 'Enter a reason between 1 and 1,000 characters.'; safeRender(); return;
    }
    if ((pending.kind === 'cap' || (pending.kind === 'config' && pending.key === 'default_weekly_cap')) &&
      (!Number.isSafeInteger(pending.value) || pending.value < 0 || pending.value > 50)) {
      actionError = 'Enter a whole publication cap between 0 and 50.'; safeRender(); return;
    }
    const current = ++actionRevision, currentTab = tab;
    const stillCurrent = () => isActive(currentTab) && tab === currentTab && current === actionRevision;
    busy = true; actionError = ''; notice = ''; safeRender();
    try {
      let result, message;
      if (pending.kind === 'remove') {
        result = await repository.removeListing(pending.target.listing_type, pending.target.listing_id, pending.reason);
        message = 'Listing removed from student views. Organizer posting access is unchanged.';
      } else if (pending.kind === 'bulk') {
        result = await repository.removeAll(pending.target.id, pending.reason);
        message = result + ' listing(s) removed. Organizer posting access and publication slots are unchanged.';
      } else if (pending.kind === 'revoke') {
        result = await repository.revoke(pending.target.id, pending.reason);
        message = 'Posting access revoked. Organizer listings are hidden from students.';
      } else if (pending.kind === 'cap') {
        result = await repository.setCap(pending.target.id, pending.value);
        message = 'Weekly cap saved: ' + result[0].weekly_cap + '. Remaining this week: ' + result[0].remaining_this_week + '.';
      } else {
        result = await repository.setConfig(pending.key, pending.value);
        message = configLabels[pending.key] + ' saved: ' + valueLabel(result[0].value) + '.';
      }
      if (!stillCurrent()) return;
      busy = false; action = null; notice = message;
      if (pending.kind === 'config') await loadConfig();
      if (!stillCurrent()) return;
      await load(tab === 'Organizers' ? selected?.id : null);
    } catch (failure) {
      if (!stillCurrent()) return;
      actionError = failure.message + ' Refresh to check the saved state before retrying.';
    } finally {
      if (stillCurrent()) { busy = false; safeRender(); }
    }
  }
  function confirmation() {
    if (!action) return null;
    const labels = { remove: 'Remove listing', bulk: 'Remove all listings', revoke: 'Revoke posting access', cap: 'Change weekly cap', config: 'Change configuration' };
    const panel = element('section', { class: 'panel moderation-confirm', 'aria-label': labels[action.kind] + ' confirmation' },
      element('h2', {}, labels[action.kind] + '?'), element('p', {}, action.target?.title ?? action.target?.name ?? configLabels[action.key]));
    if (action.kind === 'bulk' || action.kind === 'remove') panel.append(muted('Removes published listings from student views, including hidden listings. Posting access is not revoked and no publication slots are returned.'));
    if (action.kind === 'revoke') panel.append(muted('Blocks future posting and hides this organizer’s listings. This is separate from removing listings.'));
    if (['remove', 'bulk', 'revoke'].includes(action.kind)) {
      const reason = element('textarea', { id: 'moderation-reason', rows: '3', maxlength: '1000', required: '' });
      reason.value = action.reason ?? ''; reason.disabled = busy;
      reason.addEventListener('input', () => { action.reason = reason.value; });
      panel.append(element('label', { for: 'moderation-reason' }, 'Reason (required)'), reason);
    } else {
      panel.append(element('p', {}, 'New value: ' + valueLabel(action.value)));
      panel.append(muted(action.kind === 'cap' ? 'Events and deals share this cap. Zero pauses new posts; lowering the cap does not remove existing listings.' : configEffects[action.key]));
    }
    if (actionError) panel.append(element('p', { role: 'alert' }, actionError));
    if (busy) panel.append(element('p', { role: 'status' }, 'Saving action…'));
    panel.append(element('div', { class: 'actions' }, control('Confirm ' + ({ remove: 'removal', bulk: 'bulk removal', revoke: 'revocation', cap: 'cap change', config: 'configuration change' })[action.kind], () => void confirm(), ''),
      control('Cancel action', () => { action = null; actionError = ''; safeRender(); })));
    return panel;
  }
  function configuration() {
    const panel = element('section', { class: 'panel configuration', 'aria-label': 'Reviewer configuration' }, element('h2', {}, 'Reviewer configuration'));
    if (configStatus === 'loading') panel.append(element('p', { role: 'status' }, 'Loading configuration…'));
    else if (configStatus === 'error') panel.append(element('p', { role: 'alert' }, configError), control('Retry configuration', () => void loadConfig()));
    else {
      for (const [key, label] of Object.entries(configLabels)) {
        const row = configRows.find(item => item.key === key);
        if (!row) { panel.append(muted(label + ': not configured.')); continue; }
        const isCap = key === 'default_weekly_cap';
        if (isCap ? !Number.isSafeInteger(row.value) || row.value < 0 || row.value > 50 : typeof row.value !== 'boolean') {
          panel.append(element('p', { role: 'alert' }, label + ': unexpected stored value.')); continue;
        }
        const input = element('input', { id: 'config-' + key, type: isCap ? 'number' : 'checkbox', ...(isCap ? { min: '0', max: '50', step: '1' } : {}) });
        if (isCap) input.value = String(row.value); else input.checked = row.value;
        input.disabled = busy;
        panel.append(element('label', { for: 'config-' + key }, label), input, muted(configEffects[key]),
          muted('Saved: ' + valueLabel(row.value) + ' · ' + date(row.updated_at) + ' · ' + (row.updated_by_name ?? row.updated_by ?? 'System')),
          control('Review ' + label.toLowerCase() + ' change', () => beginAction({ kind: 'config', key, value: isCap ? input.valueAsNumber : input.checked })));
      }
    }
    return panel;
  }
  function listingFilters() {
    const form = element('form', { class: 'management-filters', 'aria-label': 'Listing filters' });
    const query = element('input', { id: 'live-listing-search', type: 'search', maxlength: '100', placeholder: 'Search title or organizer' }); query.value = filters.query;
    const statusSelect = element('select', { id: 'listing-status' });
    for (const state of ['', ...listingStatuses]) statusSelect.append(element('option', { value: state }, state || 'All statuses'));
    statusSelect.value = filters.status;
    const org = element('select', { id: 'listing-organizer' });
    org.append(element('option', { value: '' }, 'All organizers'));
    for (const row of organizers) org.append(element('option', { value: row.id }, row.name));
    org.value = filters.organizerId;
    for (const node of [query, statusSelect, org]) node.disabled = busy || status === 'loading';
    const submit = element('button', { type: 'submit' }, 'Apply filters'); submit.disabled = busy || status === 'loading';
    form.append(element('label', { for: 'live-listing-search' }, 'Search listings'), query,
      element('label', { for: 'listing-status' }, 'Listing status'), statusSelect,
      element('label', { for: 'listing-organizer' }, 'Organizer'), org, submit);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!valid() || busy || status === 'loading') return;
      filters = { query: query.value, status: statusSelect.value, organizerId: org.value };
      action = null; notice = ''; void load();
    });
    if (organizers.length === MANAGEMENT_LIMIT) form.append(muted('Organizer choices are limited to 500 records.'));
    return form;
  }
  function hiddenReason(row) {
    return row.status === 'hidden' ? row.organizer_posting_revoked ? 'Posting access revoked' : 'Organizer content paused' : '';
  }
  function render() {
    root.className = 'content-area';
    const refresh = control('Refresh ' + tab.toLowerCase(), () => {
      action = null; void load(tab === 'Organizers' ? selected?.id : null);
      if (showConfig) void loadConfig();
    }); refresh.disabled ||= status === 'loading';
    root.replaceChildren(element('h1', {}, tab === 'Audit Log' ? 'Audit log' : tab), element('div', { class: 'actions' }, refresh,
      ...(tab === 'Organizers' ? [control(showConfig ? 'Hide configuration' : 'Configuration', () => {
        showConfig = !showConfig; ++configRevision;
        if (showConfig) void loadConfig(); else safeRender();
      })] : [])));
    if (notice) root.append(element('p', { role: 'status' }, notice));
    if (error) root.append(element('p', { role: 'alert' }, error));
    if (tab === 'Listings') root.append(listingFilters());
    if (showConfig && tab === 'Organizers') root.append(configuration());
    if (status === 'loading') { root.append(element('p', { role: 'status' }, 'Loading ' + tab.toLowerCase() + '…')); return; }
    if (status === 'error') { root.append(control('Try again', () => void load())); return; }
    if (data.length === MANAGEMENT_LIMIT) root.append(muted('Showing up to 500 records. Older records may be outside this view.'));
    if (tab === 'Organizers') {
      if (!data.length) root.append(element('p', { role: 'status', class: 'panel empty' }, 'No approved organizers.'));
      else root.append(table('Organizers', ['Organizer', 'Status', 'Weekly cap'], data.map(row => [
        control(row.name, () => void openOrganizer(row), 'table-link'), badge(row.posting_revoked_at ? 'revoked' : row.active ? 'approved' : 'inactive'), String(capValue(row) ?? 'Fallback'),
      ])));
      if (selected) {
        const panel = element('aside', { class: 'panel detail', 'aria-label': 'Organizer details' }, element('h2', {}, selected.name),
          element('p', {}, 'Weekly publication cap: ' + (capValue(selected) ?? 'Fallback')));
        if (selected.posting_revoked_at) panel.append(element('p', {}, 'Revoked: ' + date(selected.posting_revoked_at)), element('p', {}, 'Revocation reason: ' + selected.posting_revocation_reason), element('p', {}, 'Revoked by: ' + (selected.posting_revoked_by ?? 'Not available')));
        const input = element('input', { id: 'weekly-cap', type: 'number', min: '0', max: '50', step: '1' });
        input.value = capValue(selected) === null ? '' : String(capValue(selected)); input.disabled = busy;
        panel.append(element('label', { for: 'weekly-cap' }, 'Shared weekly publication cap'), input,
          control('Review cap change', () => beginAction({ kind: 'cap', target: selected, value: input.valueAsNumber })),
          muted('Three new listings per week by default, shared across events and deals. Zero pauses new posts.'),
          element('div', { class: 'actions' }, control('Remove all listings', () => beginAction({ kind: 'bulk', target: selected, reason: '' })),
            ...(!selected.posting_revoked_at ? [control('Revoke posting access', () => beginAction({ kind: 'revoke', target: selected, reason: '' }))] : [])));
        if (detailLoading) panel.append(element('p', { role: 'status' }, 'Loading organizer details…'));
        if (detailError) panel.append(element('p', { role: 'alert' }, detailError), control('Retry organizer details', () => void openOrganizer(selected)));
        if (detail) {
          panel.append(element('p', {}, 'Private contact: ' + (detail.contact?.contact_email ?? 'Not available')), element('h3', {}, 'Events and deals'));
          if (detail.listings.length === MANAGEMENT_LIMIT) panel.append(muted('Showing up to 500 listings for this organizer.'));
          panel.append(detail.listings.length ? table('Organizer listings', ['Listing', 'Type', 'Status'], detail.listings.map(row => [row.title, row.listing_type, element('span', {}, badge(row.status), hiddenReason(row))])) : element('p', {}, 'No listings.'), element('h3', {}, 'Activity'));
          if (detail.activity.length === MANAGEMENT_LIMIT) panel.append(muted('Showing up to 500 activity records for this organizer.'));
          panel.append(detail.activity.length ? auditTable(detail.activity) : element('p', {}, 'No activity records.'));
        }
        split(panel);
      }
    } else if (tab === 'Listings') {
      root.append(data.length ? table('Organizer listings', ['Listing', 'Type', 'Organizer', 'Status', 'Action'], data.map(row => [
        control(row.title, () => { selected = row; action = null; safeRender(); }, 'table-link'), row.listing_type, row.organizer_name,
        element('span', {}, badge(row.status), hiddenReason(row)),
        ['live', 'hidden'].includes(row.status) ? control('Remove listing', () => beginAction({ kind: 'remove', target: row, reason: '' })) : '—',
      ])) : element('p', { role: 'status', class: 'panel empty' }, 'No matching organizer listings.'));
      if (selected) split(element('aside', { class: 'panel detail', 'aria-label': 'Listing details' }, element('h2', {}, selected.title),
        element('dl', {}, ...Object.entries({ Type: selected.listing_type, 'Listing ID': selected.listing_id, Organizer: selected.organizer_name,
          'Organizer ID': selected.organizer_id, Status: selected.status, 'Hidden because': hiddenReason(selected) || '—',
          'Starts / valid from (ET)': date(selected.starts_at ?? selected.valid_from), 'Ends / valid until (ET)': date(selected.ends_at ?? selected.valid_until), 'Changed (ET)': date(selected.status_changed_at),
          'Removal reason': selected.status_reason || '—' }).flatMap(([key, value]) => [element('dt', {}, key), element('dd', {}, value)]))));
    } else {
      root.append(muted('Application and revocation activity is retained. Actor IDs are shown when an authorized display name is unavailable.'));
      root.append(data.length ? auditTable(data) : element('p', { role: 'status', class: 'panel empty' }, 'No reviewer activity records.'));
    }
    const confirmationPanel = confirmation();
    if (confirmationPanel) root.append(confirmationPanel);
  }
  function split(panel) {
    const left = element('section', { class: 'content-area' }, ...Array.from(root.childNodes));
    root.className = 'split'; root.replaceChildren(left, panel);
  }
  return {
    view(nextTab) {
      ++revision; ++detailRevision; ++actionRevision; ++configRevision;
      tab = nextTab; data = []; organizers = []; selected = null; detail = null; action = null; busy = false;
      notice = ''; actionError = ''; filters = { organizerId: '', status: '', query: '' }; showConfig = false; configRows = []; configStatus = 'idle';
      void load(); return root;
    },
  };
}
