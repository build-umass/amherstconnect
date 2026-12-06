// Organizer listings: what the New listing form sends and gets back.
// Comments name the database columns each field maps to. Times are UTC ISO
// instants plus an IANA zone, matching eventRepository.ts.

import type { CanonicalId, IanaTimeZone, UtcIsoTimestamp } from '../../../../shared/contracts/event';

export type ListingType = 'event' | 'deal';

export interface CategoryOption {
  id: CanonicalId;
  name: string;
  slug: string;
}

export interface VenueOption {
  id: CanonicalId;
  name: string;
  addressLine1: string | null;
}

/** Exactly one is set: `venue_id` or `street_address`. */
export type ListingLocation =
  | { venueId: CanonicalId; streetAddress: null }
  | { venueId: null; streetAddress: string };

interface PublishListingBase {
  organizerId: CanonicalId;
  /** Client-made UUID, stored as organizer_publications.request_key so a retry never posts twice. */
  requestKey: string;
  title: string;
  description: string;
  /** Optional https link → listing_url. */
  listingUrl: string | null;
  location: ListingLocation;
}

/** One `events` row, its `event_categories` rows and one `event_occurrences` row. */
export interface PublishEventInput extends PublishListingBase {
  /** At least one. [0] → events.primary_category_id; all → event_categories. */
  categoryIds: CanonicalId[];
  startsAt: UtcIsoTimestamp;
  endsAt: UtcIsoTimestamp | null;
  timezone: IanaTimeZone;
}

/** One `deals` row. */
export interface PublishDealInput extends PublishListingBase {
  categoryId: CanonicalId;
  validFrom: UtcIsoTimestamp;
  validUntil: UtcIsoTimestamp;
  terms: string;
  eligibilityNote: string | null;
}

/** Edits keep everything except the request key; `listingId` says which listing. */
export type UpdateEventInput = Omit<PublishEventInput, 'requestKey'> & { listingId: CanonicalId };

/** Deal edits mirror event edits. Once a deal has started its `validFrom` can't change. */
export type UpdateDealInput = Omit<PublishDealInput, 'requestKey'> & { listingId: CanonicalId };

export interface WithdrawListingInput {
  organizerId: CanonicalId;
  listingType: ListingType;
  listingId: CanonicalId;
}

export const LISTING_ERROR_CODES = [
  'validation',
  'weekly_cap_reached',
  'posting_revoked',
  'organizer_content_disabled',
  'not_member',
  'not_found',
  'not_editable',
  'network',
  'unknown',
] as const;

export type ListingErrorCode = (typeof LISTING_ERROR_CODES)[number];

export type PublishResult =
  | { ok: true; listingId: CanonicalId; remainingThisWeek: number }
  | {
      ok: false;
      code: ListingErrorCode;
      message: string;
      /** Keyed by input field name, e.g. `title` or `startsAt`. */
      fieldErrors?: Partial<Record<string, string>>;
    };

/** API names: `live` is `events.status = 'published'`. */
export type ListingStatus = 'live' | 'withdrawn' | 'removed' | 'expired';

/**
 * One row of list_my_organizer_listings. Deal items carry `startsAt` = validFrom,
 * `endsAt` = validUntil and `categoryIds` = [categoryId], plus the deal-only fields.
 */
export interface OrganizerListing {
  listingType: ListingType;
  listingId: CanonicalId;
  status: ListingStatus;
  title: string;
  description: string;
  listingUrl: string | null;
  /** Primary category first. */
  categoryIds: CanonicalId[];
  startsAt: UtcIsoTimestamp;
  endsAt: UtcIsoTimestamp | null;
  location: { venueId: CanonicalId | null; venueName: string | null; streetAddress: string | null };
  publishedAt: UtcIsoTimestamp;
  updatedAt: UtcIsoTimestamp;
  statusChangedAt: UtcIsoTimestamp | null;
  /** Only set when a reviewer removed the listing. */
  removalReason: string | null;
  canEdit: boolean;
  canWithdraw: boolean;
  /** Students who saved this listing. */
  saveCount: number;
  validFrom?: UtcIsoTimestamp;
  validUntil?: UtcIsoTimestamp;
  terms?: string;
  eligibilityNote?: string | null;
  categoryId?: CanonicalId;
}

/**
 * A deal as students see it: one row of deal_feed / deal_details, camelCased.
 * Null where the SQL column can be null.
 */
export interface DealListing {
  dealId: CanonicalId;
  title: string;
  description: string;
  terms: string;
  eligibilityNote: string | null;
  listingUrl: string | null;
  validFrom: UtcIsoTimestamp;
  validUntil: UtcIsoTimestamp;
  /** `valid_from <= now()` when the server answered. */
  isActive: boolean;
  categoryId: CanonicalId;
  categoryName: string;
  categorySlug: string;
  organizerId: CanonicalId;
  organizerName: string;
  /** Set for a venue deal; then `streetAddress` is null. */
  venueId: CanonicalId | null;
  venueName: string | null;
  addressLine1: string | null;
  /** Set for a street-address deal; then `venueId` is null. */
  streetAddress: string | null;
  /** Venue coordinates; null for street-address deals or venues without coordinates. */
  latitude: number | null;
  longitude: number | null;
}

export interface PublishingContext {
  organizerId: CanonicalId;
  organizerName: string;
  weeklyCap: number;
  remainingThisWeek: number;
  /** Why posting is off right now; null/absent when the organizer can post. Server only. */
  blockedCode?: ListingErrorCode | null;
}
