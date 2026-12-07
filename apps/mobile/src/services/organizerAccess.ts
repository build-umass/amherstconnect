// Which organizers the signed-in account can act for, and what the Organizer
// tab should show because of it. Reads my_organizer_access.
//
// Pure, with type-only imports, so node --test can load it directly.

import type { CanonicalId, UtcIsoTimestamp } from '../../../../shared/contracts/event';
import type { RpcCaller } from './eventRepository';

/** One row of my_organizer_access, camelCased. */
export interface OrganizerAccess {
  organizerId: CanonicalId;
  organizerName: string;
  /** Membership active, organizer active and approved, posting not revoked. */
  canPost: boolean;
  /** null when the organizer has no publishing settings row. */
  weeklyCap: number | null;
  postingRevokedAt: UtcIsoTimestamp | null;
  postingRevocationReason: string | null;
}

/** What the Organizer tab shows. */
export type OrganizerHomeState =
  /** No approved organizer: point to the organizer application. */
  | { kind: 'not_organizer' }
  /** Approved before, but can't post now (revoked or inactive). Newest membership first. */
  | { kind: 'blocked'; organizer: OrganizerAccess }
  /** Exactly one organizer can post: go straight to it. */
  | { kind: 'ready'; organizer: OrganizerAccess }
  /** More than one can post: the account picks which one to act for. */
  | { kind: 'choose'; organizers: OrganizerAccess[] };

/** Thrown when my_organizer_access fails, so the screen can show an error state. */
export class OrganizerAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrganizerAccessError';
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isNonEmpty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isTimestamp = (value: unknown): value is string => isNonEmpty(value) && !Number.isNaN(Date.parse(value));

/** One my_organizer_access row, or null when it is malformed. */
export function toOrganizerAccess(row: unknown): OrganizerAccess | null {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  if (
    typeof r.organizer_id !== 'string' ||
    !UUID_PATTERN.test(r.organizer_id) ||
    !isNonEmpty(r.organizer_name) ||
    typeof r.can_post !== 'boolean'
  ) {
    return null;
  }
  const cap = r.weekly_cap;
  return {
    organizerId: r.organizer_id,
    organizerName: r.organizer_name,
    canPost: r.can_post,
    weeklyCap: typeof cap === 'number' && Number.isInteger(cap) && cap >= 0 ? cap : null,
    postingRevokedAt: isTimestamp(r.posting_revoked_at) ? r.posting_revoked_at : null,
    postingRevocationReason: isNonEmpty(r.posting_revocation_reason) ? r.posting_revocation_reason : null,
  };
}

/** The account's organizers, newest membership first. Malformed rows are skipped. */
export async function loadMyOrganizerAccess(rpc: RpcCaller): Promise<OrganizerAccess[]> {
  const { data, error } = await rpc('my_organizer_access', {});
  if (error) throw new OrganizerAccessError(`Could not load your organizer access: ${error.message}`);
  if (data === null || data === undefined) return [];
  if (!Array.isArray(data)) throw new OrganizerAccessError('Could not load your organizer access: unexpected response');
  return data.map(toOrganizerAccess).filter((item): item is OrganizerAccess => item !== null);
}

/** Pick what the Organizer tab shows from the account's organizers (newest first). */
export function organizerHomeState(access: readonly OrganizerAccess[]): OrganizerHomeState {
  if (access.length === 0) return { kind: 'not_organizer' };
  const usable = access.filter((item) => item.canPost);
  if (usable.length === 0) return { kind: 'blocked', organizer: access[0] };
  if (usable.length === 1) return { kind: 'ready', organizer: usable[0] };
  return { kind: 'choose', organizers: usable };
}
