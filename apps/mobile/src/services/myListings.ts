// What the My listings screen shows for each of the organizer's listings.
//
// Pure, with type-only imports, so node --test can load it directly.

import type { ListingStatus, ListingType, OrganizerListing } from '../types/listing';

const TIME_ZONE = 'America/New_York';

export const LISTING_STATUS_LABELS: Record<ListingStatus, string> = {
  live: 'Live',
  withdrawn: 'Withdrawn',
  removed: 'Removed',
  expired: 'Expired',
};

const TYPE_LABELS: Record<ListingType, string> = { event: 'Event', deal: 'Deal' };

const dateTimeFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});
const dateFormat = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, month: 'short', day: 'numeric' });

const format = (iso: string | null | undefined, f: Intl.DateTimeFormat): string | null => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? null : f.format(ms);
};

/** "Starts Dec 5, 6:00 PM" for an event, "Valid Dec 8 – Dec 12" for a deal (New York time). */
export function listingWhenText(listing: Pick<OrganizerListing, 'listingType' | 'startsAt' | 'endsAt' | 'validFrom' | 'validUntil'>): string {
  if (listing.listingType === 'event') {
    const start = format(listing.startsAt, dateTimeFormat);
    return start ? `Starts ${start}` : '';
  }
  const from = format(listing.validFrom ?? listing.startsAt, dateFormat);
  const until = format(listing.validUntil ?? listing.endsAt, dateFormat);
  if (from && until) return from === until ? `Valid ${from}` : `Valid ${from} – ${until}`;
  return from ? `Valid from ${from}` : '';
}

export interface ListingSummary {
  /** "Event · Live" */
  badge: string;
  when: string;
  /** Venue name or street address; empty when neither is set. */
  place: string;
  /** "1 save", "3 saves"; empty at 0. */
  saves: string;
  /** Only for a removed listing. */
  removal: string | null;
}

export function summarizeListing(listing: OrganizerListing): ListingSummary {
  const { venueName, streetAddress } = listing.location;
  const count = listing.saveCount;
  return {
    badge: `${TYPE_LABELS[listing.listingType]} · ${LISTING_STATUS_LABELS[listing.status]}`,
    when: listingWhenText(listing),
    place: venueName ?? streetAddress ?? '',
    saves: count > 0 ? `${count} save${count === 1 ? '' : 's'}` : '',
    removal:
      listing.status === 'removed'
        ? listing.removalReason
          ? `Removed by a reviewer: ${listing.removalReason}`
          : 'Removed by a reviewer.'
        : null,
  };
}

/** Shown before withdrawing; the server gives the slot back only when both conditions hold. */
export function withdrawConfirmText(listing: Pick<OrganizerListing, 'title' | 'listingType'>): string {
  return (
    `Withdraw "${listing.title}"? Students won't see this ${listing.listingType} anymore, and you can't undo this. ` +
    "If you posted it this week and it hasn't started, you get that week's listing back."
  );
}
