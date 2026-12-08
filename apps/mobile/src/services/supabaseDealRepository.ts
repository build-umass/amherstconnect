// Student deal reads backed by Supabase RPCs (deal_feed, deal_details; see
// docs/architecture/organizer_publishing_api.md). Row-level security decides
// which deals a student sees, so the client never filters on status.
// The Deals tab gets it from getDealRepository() in deals.ts.
//
// The functions are closures with no `this`, so they are safe to pass around unbound.

import type { DealListing } from '../types/listing';
import type { RpcCaller } from './eventRepository';

export type { RpcCaller };

export interface DealFilters {
  /** Category slugs to include; empty or absent means every category. */
  categorySlugs?: string[];
  /** Matches title, description and organizer name. */
  search?: string;
  limit?: number;
  offset?: number;
}

export interface DealRepository {
  listDeals(filters?: DealFilters): Promise<DealListing[]>;
  /** One page of mapped deals plus the raw row count returned by deal_feed. */
  listDealPage(filters?: DealFilters): Promise<DealListingPage>;
  /** null when the id is not a UUID or the deal is not visible to the student. */
  getDealById(id: string): Promise<DealListing | null>;
}

export interface DealListingPage {
  deals: DealListing[];
  rowCount: number;
}

/** Read every page for a filter, keeping the RPC page size within its 100-row cap. */
export async function listAllDeals(
  repository: DealRepository,
  filters: Omit<DealFilters, 'limit' | 'offset'> = {},
): Promise<DealListing[]> {
  const deals: DealListing[] = [];
  let offset = 0;
  while (true) {
    const page = await repository.listDealPage({ ...filters, limit: MAX_DEAL_LIMIT, offset });
    deals.push(...page.deals);
    if (page.rowCount < MAX_DEAL_LIMIT) return deals;
    offset += page.rowCount;
  }
}

/** Thrown when a deal read fails. */
export class DealQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DealQueryError';
  }
}

export const DEFAULT_DEAL_LIMIT = 50;
export const MAX_DEAL_LIMIT = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value);
const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isTimestamp = (value: unknown): value is string => isString(value) && !Number.isNaN(Date.parse(value));
const isCoordinate = (value: unknown, limit: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit;
const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** One deal_feed / deal_details row, or null when it is malformed. */
export function toDealListing(row: unknown): DealListing | null {
  const r = asRecord(row);
  if (
    !r ||
    !isUuid(r.deal_id) ||
    !isString(r.title) ||
    typeof r.description !== 'string' ||
    typeof r.terms !== 'string' ||
    !isTimestamp(r.valid_from) ||
    !isTimestamp(r.valid_until) ||
    typeof r.is_active !== 'boolean' ||
    !isUuid(r.category_id) ||
    !isString(r.category_name) ||
    !isString(r.category_slug) ||
    !isUuid(r.organizer_id) ||
    !isString(r.organizer_name)
  ) {
    return null;
  }
  // Coordinates only count as a pair; half a point would put a pin in the wrong place.
  const hasPoint = isCoordinate(r.latitude, 90) && isCoordinate(r.longitude, 180);
  return {
    dealId: r.deal_id,
    title: r.title,
    description: r.description,
    terms: r.terms,
    eligibilityNote: isString(r.eligibility_note) ? r.eligibility_note : null,
    listingUrl: isString(r.listing_url) ? r.listing_url : null,
    validFrom: r.valid_from,
    validUntil: r.valid_until,
    isActive: r.is_active,
    categoryId: r.category_id,
    categoryName: r.category_name,
    categorySlug: r.category_slug,
    organizerId: r.organizer_id,
    organizerName: r.organizer_name,
    venueId: isUuid(r.venue_id) ? r.venue_id : null,
    venueName: isString(r.venue_name) ? r.venue_name : null,
    addressLine1: isString(r.address_line_1) ? r.address_line_1 : null,
    streetAddress: isString(r.street_address) ? r.street_address : null,
    latitude: hasPoint ? (r.latitude as number) : null,
    longitude: hasPoint ? (r.longitude as number) : null,
  };
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_DEAL_LIMIT;
  return Math.min(MAX_DEAL_LIMIT, Math.max(1, Math.trunc(limit)));
}

function clampOffset(offset: number | undefined): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

/** Supabase implementation. `rpc` is getSupabase().rpc, passed in so tests can fake it. */
export function createSupabaseDealRepository(rpc: RpcCaller): DealRepository {
  const listDealPage = async (filters: DealFilters = {}): Promise<DealListingPage> => {
    const slugs = (filters.categorySlugs ?? []).filter(isString);
    const search = filters.search?.trim();
    const { data, error } = await rpc('deal_feed', {
      p_category_slugs: slugs.length > 0 ? slugs : null,
      p_search: search ? search : null,
      p_limit: clampLimit(filters.limit),
      p_offset: clampOffset(filters.offset),
    });
    if (error) throw new DealQueryError(`Could not load deals: ${error.message}`);
    if (!Array.isArray(data)) throw new DealQueryError('Could not load deals: unexpected response');
    // Keep the raw count so callers can page correctly even when malformed rows are dropped.
    return {
      deals: data.map(toDealListing).filter((d): d is DealListing => d !== null),
      rowCount: data.length,
    };
  };

  return {
    listDealPage,
    async listDeals(filters) {
      return (await listDealPage(filters)).deals;
    },

    async getDealById(id) {
      if (!isUuid(id)) return null;
      const { data, error } = await rpc('deal_details', { p_deal_id: id });
      if (error) throw new DealQueryError(`Could not load the deal: ${error.message}`);
      if (!Array.isArray(data)) throw new DealQueryError('Could not load the deal: unexpected response');
      // RLS hides a deal that is not visible, which comes back as zero rows.
      for (const row of data) {
        const deal = toDealListing(row);
        if (deal && deal.dealId.toLowerCase() === id.toLowerCase()) return deal;
      }
      return null;
    },
  };
}
