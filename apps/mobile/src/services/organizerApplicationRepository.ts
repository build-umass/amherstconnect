import { getSupabase } from './supabase';
import { applicationRpcParameters, type OrganizerApplicationDraft, type OrganizerApplicationRecord, type OrganizerApplicationStatus } from './organizerApplications';

type OrganizerApplicationRow = {
  id: string;
  organizer_name: string;
  organizer_kind: string;
  contact_name: string;
  contact_role: string;
  affiliation_url: string;
  amherst_street_address: string | null;
  about: string;
  plans_events: boolean;
  plans_deals: boolean;
  estimated_posting_frequency: string;
  organizer_terms_accepted_at: string | null;
  status: OrganizerApplicationStatus;
  approved_organizer_id: string | null;
  decided_at: string | null;
  rejection_reason: string | null;
  created_at: string;
  updated_at: string;
};

function toApplicationRecord(row: OrganizerApplicationRow, accountId: string): OrganizerApplicationRecord {
  return {
    id: row.id,
    accountId,
    privateContactEmail: '',
    draft: {
      organizationType: row.organizer_kind,
      organizationName: row.organizer_name,
      contactName: row.contact_name,
      contactRole: row.contact_role,
      affiliationUrl: row.affiliation_url,
      amherstAddress: row.amherst_street_address ?? '',
      about: row.about,
      plansEvents: row.plans_events,
      plansDeals: row.plans_deals,
      estimatedPostingFrequency: row.estimated_posting_frequency,
      termsAccepted: row.organizer_terms_accepted_at !== null,
    },
    status: row.status,
    reviewerNote: row.rejection_reason,
    submittedAt: row.created_at,
    updatedAt: row.updated_at,
    decidedAt: row.decided_at,
    approvedOrganizerId: row.approved_organizer_id,
  };
}

async function enrichWithRevocation(record: OrganizerApplicationRecord): Promise<OrganizerApplicationRecord> {
  if (record.status !== 'approved' && record.status !== 'revoked') return record;
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc('my_organizer_access');
  if (error) throw error;
  const access = (Array.isArray(data) ? data : data ? [data] : []) as Array<{
    organizer_id: string;
    posting_revoked_at: string | null;
    posting_revocation_reason: string | null;
  }>;
  const revoked = access.find(item => item.organizer_id === record.approvedOrganizerId);
  if (!revoked?.posting_revoked_at) return record;
  return {
    ...record,
    status: 'revoked',
    reviewerNote: revoked.posting_revocation_reason,
    decidedAt: revoked.posting_revoked_at,
  };
}

/** Read the current account's newest application through its RLS-safe view. */
export async function loadMyOrganizerApplication(expectedAccountId?: string): Promise<OrganizerApplicationRecord | null> {
  const supabase = getSupabase();
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  if (!user) {
    if (expectedAccountId) throw new Error('Sign in again to check your application status.');
    return null;
  }
  if (expectedAccountId && user.id !== expectedAccountId) throw new Error('Your account changed. Refresh your application status.');

  const { data, error } = await supabase
    .from('my_organizer_applications')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const application = data ? await enrichWithRevocation(toApplicationRecord(data as OrganizerApplicationRow, user.id)) : null;
  const current = await supabase.auth.getUser();
  if (current.error) throw current.error;
  if (current.data.user?.id !== user.id) throw new Error('Your account changed. Refresh your application status.');
  return application;
}

/** Bind writes to the initiating session, even if another account signs in before fetch starts. */
async function applicationWriteSession(expectedAccountId?: string) {
  const supabase = getSupabase();
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  if (!user) throw new Error('Sign in to change your organizer application.');
  if (expectedAccountId && user.id !== expectedAccountId) throw new Error('Your account changed. Refresh your application status.');
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error) throw error;
  if (!session || session.user.id !== user.id) throw new Error('Your account changed. Refresh your application status.');
  return { supabase, user, authorization: `Bearer ${session.access_token}` };
}

async function callApplicationRpc(
  rpc: 'submit_organizer_application' | 'update_organizer_application',
  draft: OrganizerApplicationDraft,
  applicationId?: string,
  expectedAccountId?: string,
): Promise<OrganizerApplicationRecord> {
  const { supabase, user, authorization } = await applicationWriteSession(expectedAccountId);

  const parameters = applicationRpcParameters(draft);
  const { data, error } = await supabase.rpc(rpc, {
    ...(rpc === 'update_organizer_application' ? { p_application_id: applicationId } : {}),
    ...parameters,
  }).setHeader('Authorization', authorization);
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error('The application was saved, but no application details were returned. Refresh to check its status.');
  return enrichWithRevocation(toApplicationRecord(row as OrganizerApplicationRow, user.id));
}

export function submitMyOrganizerApplication(draft: OrganizerApplicationDraft, expectedAccountId?: string) {
  return callApplicationRpc('submit_organizer_application', draft, undefined, expectedAccountId);
}

export function updateMyOrganizerApplication(applicationId: string, draft: OrganizerApplicationDraft, expectedAccountId?: string) {
  return callApplicationRpc('update_organizer_application', draft, applicationId, expectedAccountId);
}

export async function withdrawMyOrganizerApplication(applicationId: string, expectedAccountId?: string): Promise<OrganizerApplicationRecord> {
  const { supabase, user, authorization } = await applicationWriteSession(expectedAccountId);
  const { data, error } = await supabase.rpc('withdraw_organizer_application', { p_application_id: applicationId })
    .setHeader('Authorization', authorization);
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error('The application was withdrawn, but no updated details were returned. Refresh to check its status.');
  return enrichWithRevocation(toApplicationRecord(row as OrganizerApplicationRow, user.id));
}

/** Pending edits keep their ID; a reapplication uses submit and preserves the decision history. */
export function saveMyOrganizerApplication(draft: OrganizerApplicationDraft, previous: OrganizerApplicationRecord | undefined, accountId: string) {
  if (previous && previous.accountId !== accountId) throw new Error('This application belongs to another account.');
  if (previous && !['pending', 'rejected', 'withdrawn'].includes(previous.status)) throw new Error('This application has already been decided. Refresh its status.');
  return previous?.status === 'pending'
    ? updateMyOrganizerApplication(previous.id, draft, accountId)
    : submitMyOrganizerApplication(draft, accountId);
}
