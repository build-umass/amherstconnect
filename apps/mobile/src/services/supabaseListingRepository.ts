// Organizer listings backed by Supabase RPCs (see docs/architecture/organizer_publishing_api.md).
//
// Not wired into the screens yet: listings.ts still returns the fixture
// repository. To switch, call
//   createSupabaseListingRepository((fn, args) => getSupabase().rpc(fn, args))
//
// The functions are closures with no `this`, because screens pass them around
// unbound (e.g. `repo.searchVenues`).

import type {
  CategoryOption,
  ListingErrorCode,
  ListingStatus,
  OrganizerListing,
  PublishDealInput,
  PublishEventInput,
  PublishResult,
  PublishingContext,
  UpdateDealInput,
  UpdateEventInput,
  VenueOption,
  WithdrawListingInput,
} from '../types/listing';
import type { RpcCaller } from './eventRepository';
import type { ListingRepository } from './listingRepository';

export type { RpcCaller };

/** Thrown when a read (categories, venues, publishing context, my listings) fails. Publishing never throws. */
export class ListingQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListingQueryError';
  }
}

const VENUE_SEARCH_LIMIT = 10;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Type imports only, so Node's test runner can load this file; the Record
// makes the compiler flag a ListingErrorCode missing from this list.
const KNOWN_ERROR_CODES: Record<ListingErrorCode, true> = {
  validation: true,
  weekly_cap_reached: true,
  posting_revoked: true,
  organizer_content_disabled: true,
  not_member: true,
  not_found: true,
  not_editable: true,
  network: true,
  unknown: true,
};
const NETWORK_ERROR_PATTERN = /failed to fetch|network request failed|fetch failed|networkerror|load failed|econnrefused|enotfound|etimedout|econnreset/i;

const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value);
const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isTimestamp = (value: unknown): value is string => isString(value) && !Number.isNaN(Date.parse(value));
const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const isErrorCode = (value: unknown): value is ListingErrorCode =>
  typeof value === 'string' && Object.hasOwn(KNOWN_ERROR_CODES, value);

function toCategoryOption(row: unknown): CategoryOption | null {
  const r = asRecord(row);
  if (!r || !isUuid(r.id) || !isString(r.name) || !isString(r.slug)) return null;
  return { id: r.id, name: r.name, slug: r.slug };
}

function toVenueOption(row: unknown): VenueOption | null {
  const r = asRecord(row);
  if (!r || !isUuid(r.id) || !isString(r.name)) return null;
  return { id: r.id, name: r.name, addressLine1: isString(r.address_line_1) ? r.address_line_1 : null };
}

function toPublishingContext(data: unknown): PublishingContext | null {
  const r = asRecord(data);
  if (
    !r ||
    !isUuid(r.organizerId) ||
    !isString(r.organizerName) ||
    !isCount(r.weeklyCap) ||
    !isCount(r.remainingThisWeek)
  ) {
    return null;
  }
  const context: PublishingContext = {
    organizerId: r.organizerId,
    organizerName: r.organizerName,
    weeklyCap: r.weeklyCap,
    remainingThisWeek: r.remainingThisWeek,
  };
  if (r.blockedCode === null || isErrorCode(r.blockedCode)) context.blockedCode = r.blockedCode;
  return context;
}

const LISTING_STATUSES: Record<ListingStatus, true> = { live: true, withdrawn: true, removed: true, expired: true };
const MAX_CATEGORIES = 50;

/** One list_my_organizer_listings row, or null when it is malformed. */
function toOrganizerListing(row: unknown): OrganizerListing | null {
  const r = asRecord(row);
  if (!r) return null;
  const location = asRecord(r.location);
  if (
    (r.listingType !== 'event' && r.listingType !== 'deal') ||
    !isUuid(r.listingId) ||
    typeof r.status !== 'string' ||
    !Object.hasOwn(LISTING_STATUSES, r.status) ||
    !isString(r.title) ||
    typeof r.description !== 'string' ||
    !Array.isArray(r.categoryIds) ||
    r.categoryIds.length > MAX_CATEGORIES ||
    !r.categoryIds.every(isUuid) ||
    !isTimestamp(r.startsAt) ||
    !isTimestamp(r.publishedAt) ||
    !isTimestamp(r.updatedAt) ||
    !location ||
    typeof r.canEdit !== 'boolean' ||
    typeof r.canWithdraw !== 'boolean' ||
    !isCount(r.saveCount)
  ) {
    return null;
  }
  const listing: OrganizerListing = {
    listingType: r.listingType,
    listingId: r.listingId,
    status: r.status as ListingStatus,
    title: r.title,
    description: r.description,
    listingUrl: isString(r.listingUrl) ? r.listingUrl : null,
    categoryIds: r.categoryIds as string[],
    startsAt: r.startsAt,
    endsAt: isTimestamp(r.endsAt) ? r.endsAt : null,
    location: {
      venueId: isUuid(location.venueId) ? location.venueId : null,
      venueName: isString(location.venueName) ? location.venueName : null,
      streetAddress: isString(location.streetAddress) ? location.streetAddress : null,
    },
    publishedAt: r.publishedAt,
    updatedAt: r.updatedAt,
    statusChangedAt: isTimestamp(r.statusChangedAt) ? r.statusChangedAt : null,
    removalReason: isString(r.removalReason) ? r.removalReason : null,
    canEdit: r.canEdit,
    canWithdraw: r.canWithdraw,
    saveCount: r.saveCount,
  };
  // Deal-only fields (2.3): keep the ones that look right.
  if (isTimestamp(r.validFrom)) listing.validFrom = r.validFrom;
  if (isTimestamp(r.validUntil)) listing.validUntil = r.validUntil;
  if (typeof r.terms === 'string') listing.terms = r.terms;
  if (r.eligibilityNote === null || typeof r.eligibilityNote === 'string') listing.eligibilityNote = r.eligibilityNote;
  if (isUuid(r.categoryId)) listing.categoryId = r.categoryId;
  return listing;
}

const failure = (code: ListingErrorCode, message: string): PublishResult => ({ ok: false, code, message });

function isNetworkError(error: { message?: unknown; name?: unknown; status?: unknown }): boolean {
  if (error.status === 0) return true;
  return NETWORK_ERROR_PATTERN.test(`${String(error.name ?? '')} ${String(error.message ?? '')}`);
}

/**
 * Turns an RPC response into a PublishResult. Never throws.
 * `status` is the HTTP status when the caller has it; 0 means the request never reached the server.
 */
export function toPublishResult(
  data: unknown,
  error: { message?: string; name?: string; status?: number } | null,
  status?: number,
): PublishResult {
  if (error) {
    return isNetworkError({ ...error, status: error.status ?? status })
      ? failure('network', 'Network request failed')
      : failure('unknown', 'Unexpected error');
  }
  if (status === 0) return failure('network', 'Network request failed');

  const r = asRecord(data);
  if (r?.ok === true) {
    return isUuid(r.listingId) && isCount(r.remainingThisWeek)
      ? { ok: true, listingId: r.listingId, remainingThisWeek: r.remainingThisWeek }
      : failure('unknown', 'Unexpected response');
  }
  if (r?.ok === false) {
    const code = isErrorCode(r.code) ? r.code : 'unknown';
    const message = isString(r.message) ? r.message : 'Unexpected error';
    const fields = asRecord(r.fieldErrors);
    const fieldErrors: Partial<Record<string, string>> = {};
    for (const [field, text] of Object.entries(fields ?? {})) {
      if (isString(text)) fieldErrors[field] = text;
    }
    return Object.keys(fieldErrors).length > 0
      ? { ok: false, code, message, fieldErrors }
      : { ok: false, code, message };
  }
  return failure('unknown', 'Unexpected response');
}

export function createSupabaseListingRepository(rpc: RpcCaller): ListingRepository {
  async function publish(fn: string, input: PublishEventInput | PublishDealInput | UpdateEventInput | UpdateDealInput | WithdrawListingInput): Promise<PublishResult> {
    try {
      const response = await rpc(fn, { p_input: input });
      const status = (response as { status?: unknown }).status;
      return toPublishResult(response.data, response.error, typeof status === 'number' ? status : undefined);
    } catch (thrown) {
      // A rejected request (e.g. fetch threw) is a network problem, not a crash.
      const message = thrown instanceof Error ? thrown.message : String(thrown);
      const name = thrown instanceof Error ? thrown.name : '';
      return toPublishResult(null, { message, name });
    }
  }

  return {
    async listCategories() {
      const { data, error } = await rpc('listing_categories', {});
      if (error) throw new ListingQueryError(`Could not load categories: ${error.message}`);
      if (!Array.isArray(data)) throw new ListingQueryError('Could not load categories: unexpected response');
      const categories = data.map(toCategoryOption);
      if (categories.some((c) => c === null)) throw new ListingQueryError('Could not load categories: unexpected response');
      return categories as CategoryOption[];
    },

    async searchVenues(query) {
      const q = query.trim();
      if (!q) return [];
      const { data, error } = await rpc('search_listing_venues', { p_query: q, p_limit: VENUE_SEARCH_LIMIT });
      if (error) throw new ListingQueryError(`Could not search venues: ${error.message}`);
      if (!Array.isArray(data)) throw new ListingQueryError('Could not search venues: unexpected response');
      // Skip a bad row rather than hide every venue.
      return data.map(toVenueOption).filter((v): v is VenueOption => v !== null);
    },

    async getPublishingContext(organizerId) {
      const { data, error } = await rpc('organizer_publishing_context', { p_organizer_id: organizerId });
      if (error) throw new ListingQueryError(`Could not load publishing limits: ${error.message}`);
      const context = toPublishingContext(data);
      if (!context) throw new ListingQueryError('Could not load publishing limits: unexpected response');
      return context;
    },

    publishEvent: (input) => publish('publish_organizer_event', input),
    publishDeal: (input) => publish('publish_organizer_deal', input),
    updateEvent: (input) => publish('update_organizer_event', input),
    updateDeal: (input) => publish('update_organizer_deal', input),
    withdrawListing: (input) => publish('withdraw_organizer_listing', input),

    async listMyListings(organizerId) {
      const { data, error } = await rpc('list_my_organizer_listings', { p_organizer_id: organizerId });
      if (error) throw new ListingQueryError(`Could not load your listings: ${error.message}`);
      if (!Array.isArray(data)) throw new ListingQueryError('Could not load your listings: unexpected response');
      // Skip a bad row rather than hide every listing.
      return data.map(toOrganizerListing).filter((l): l is OrganizerListing => l !== null);
    },
  };
}
