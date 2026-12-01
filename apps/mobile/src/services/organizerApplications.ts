import { getSupabase } from './supabase';

export const ORGANIZER_KINDS = [
  { value: 'individual', label: 'Individual' }, { value: 'informal_group', label: 'Informal group' },
  { value: 'local_business', label: 'Local business' }, { value: 'student_organization', label: 'Student organization' },
  { value: 'nonprofit', label: 'Nonprofit' }, { value: 'umass_department', label: 'UMass department' },
  { value: 'other', label: 'Other' },
];
export const POSTING_FREQUENCIES = [
  { value: 'less_than_monthly', label: 'Less than monthly' }, { value: 'monthly', label: 'Monthly' },
  { value: 'weekly', label: 'Weekly' }, { value: 'several_per_week', label: 'Several per week' },
];

export function applicationRpcParameters(draft: OrganizerApplicationDraft) {
  const errors = validateOrganizerApplication(draft);
  if (Object.keys(errors).length) throw new Error('Complete the required application fields.');
  return {
    p_organizer_name: draft.organizationName.trim(), p_organizer_kind: draft.organizationType,
    p_contact_name: draft.contactName.trim(), p_contact_role: draft.contactRole.trim(),
    p_affiliation_url: draft.affiliationUrl.trim(), p_amherst_street_address: draft.amherstAddress.trim() || null,
    p_about: draft.about.trim(), p_plans_events: draft.plansEvents, p_plans_deals: draft.plansDeals,
    p_estimated_posting_frequency: draft.estimatedPostingFrequency, p_accept_terms: draft.termsAccepted,
  };
}

export type OrganizerApplicationStatus = 'pending' | 'approved' | 'rejected' | 'revoked' | 'withdrawn';

export interface OrganizerApplicationDraft {
  organizationType: string;
  organizationName: string;
  contactName: string;
  contactRole: string;
  affiliationUrl: string;
  amherstAddress: string;
  about: string;
  plansEvents: boolean;
  plansDeals: boolean;
  estimatedPostingFrequency: string;
  termsAccepted: boolean;
}

export type OrganizerApplicationField = keyof OrganizerApplicationDraft;
export type OrganizerApplicationErrors = Partial<Record<OrganizerApplicationField, string>>;

export interface OrganizerApplicationRecord {
  id: string;
  accountId: string;
  /** Private reviewer contact, sourced from the authenticated account. */
  privateContactEmail: string;
  draft: OrganizerApplicationDraft;
  status: OrganizerApplicationStatus;
  reviewerNote: string | null;
  submittedAt: string;
  updatedAt: string;
  decidedAt: string | null;
  approvedOrganizerId: string | null;
}

export const EMPTY_ORGANIZER_APPLICATION: OrganizerApplicationDraft = {
  organizationType: '',
  organizationName: '',
  contactName: '',
  contactRole: '',
  affiliationUrl: '',
  amherstAddress: '',
  about: '',
  plansEvents: false,
  plansDeals: false,
  estimatedPostingFrequency: '',
  termsAccepted: false,
};

export const ORGANIZER_STATUS_LABELS: Record<OrganizerApplicationStatus, string> = {
  withdrawn: 'Withdrawn',
  pending: 'Under review',
  approved: 'Approved',
  rejected: 'Needs changes',
  revoked: 'Access revoked',
};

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

export function validateOrganizerApplication(draft: OrganizerApplicationDraft): OrganizerApplicationErrors {
  const errors: OrganizerApplicationErrors = {};
  const required: Array<[Exclude<OrganizerApplicationField, 'termsAccepted' | 'plansEvents' | 'plansDeals'>, string]> = [
    ['organizationType', 'Choose an organization type.'],
    ['organizationName', 'Enter an organization name.'],
    ['contactName', 'Enter a contact name.'],
    ['contactRole', 'Enter your role in the organization.'],
    ['estimatedPostingFrequency', 'Choose how often you expect to post.'],
  ];

  for (const [field, message] of required) {
    if (!draft[field].trim()) errors[field] = message;
  }

  if (!ORGANIZER_KINDS.some(option => option.value === draft.organizationType)) errors.organizationType = 'Choose an organizer type.';
  if (!POSTING_FREQUENCIES.some(option => option.value === draft.estimatedPostingFrequency)) errors.estimatedPostingFrequency = 'Choose how often you expect to post.';
  if (!draft.plansEvents && !draft.plansDeals) errors.plansEvents = 'Choose events, deals, or both.';
  if (!draft.about.trim()) errors.about = 'Tell reviewers about your organizer.';
  if (draft.organizationName.trim().length > 200) errors.organizationName = 'Use up to 200 characters.';
  if (draft.contactName.trim().length > 120) errors.contactName = 'Use up to 120 characters.';
  if (draft.contactRole.trim().length > 120) errors.contactRole = 'Use up to 120 characters.';
  if (draft.amherstAddress.trim().length > 300) errors.amherstAddress = 'Use up to 300 characters.';
  if (/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(draft.about)) errors.about = 'Use plain text.';
  if (draft.about.trim().length > 500) errors.about = 'About must be 500 characters or fewer.';
  if (draft.affiliationUrl.trim()) {
    try {
      const url = new URL(draft.affiliationUrl.trim());
      if (url.protocol !== 'https:' || draft.affiliationUrl.trim().length > 2048
        || !/^https:\/\/[^\s/?#]+\.[^\s/?#]+([/?#][^\s]*)?$/.test(draft.affiliationUrl.trim())) {
        errors.affiliationUrl = 'Use a valid HTTPS affiliation link.';
      }
    } catch {
      errors.affiliationUrl = 'Enter a valid HTTPS link.';
    }
  } else {
    errors.affiliationUrl = 'Enter an affiliation link.';
  }
  if (!draft.termsAccepted) errors.termsAccepted = 'Accept the terms to continue.';
  return errors;
}
