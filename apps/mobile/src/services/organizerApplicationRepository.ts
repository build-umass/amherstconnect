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
export async function loadMyOrganizerApplication(): Promise<OrganizerApplicationRecord | null> {
  const supabase = getSupabase();
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  if (!user) return null;

  const { data, error } = await supabase
    .from('my_organizer_applications')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data ? enrichWithRevocation(toApplicationRecord(data as OrganizerApplicationRow, user.id)) : null;
}

async function callApplicationRpc(
  rpc: 'submit_organizer_application' | 'update_organizer_application',
  draft: OrganizerApplicationDraft,
  applicationId?: string,
): Promise<OrganizerApplicationRecord> {
  const supabase = getSupabase();
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  if (!user) throw new Error('Sign in to apply as an organizer.');

  const parameters = applicationRpcParameters(draft);
  const { data, error } = await supabase.rpc(rpc, {
    ...(rpc === 'update_organizer_application' ? { p_application_id: applicationId } : {}),
    ...parameters,
  });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error('The application was saved, but no application details were returned. Refresh to check its status.');
  return enrichWithRevocation(toApplicationRecord(row as OrganizerApplicationRow, user.id));
}

export function submitMyOrganizerApplication(draft: OrganizerApplicationDraft) {
  return callApplicationRpc('submit_organizer_application', draft);
}

export function updateMyOrganizerApplication(applicationId: string, draft: OrganizerApplicationDraft) {
  return callApplicationRpc('update_organizer_application', draft, applicationId);
}

export async function withdrawMyOrganizerApplication(applicationId: string): Promise<OrganizerApplicationRecord> {
  const supabase = getSupabase();
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError) throw userError;
  if (!user) throw new Error('Sign in to withdraw your application.');
  const { data, error } = await supabase.rpc('withdraw_organizer_application', { p_application_id: applicationId });
  if (error) throw error;
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) throw new Error('The application was withdrawn, but no updated details were returned. Refresh to check its status.');
  return enrichWithRevocation(toApplicationRecord(row as OrganizerApplicationRow, user.id));
}
