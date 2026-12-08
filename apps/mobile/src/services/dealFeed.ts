// What the Deals tab shows: category chips, search, sections, empty and error
// states, and the text on each card and in the details sheet.
//
// The tab loads the whole deal_feed once (up to MAX_DEAL_LIMIT) and filters on
// the phone, so switching chips is instant and chips only list categories that
// have deals. Row-level security already hides deals that aren't live, have
// ended, belong to a revoked organizer, or are off by the kill switch.
//
// Pure, with type-only imports, so node --test can load it directly.

import type { DealListing } from '../types/listing';

const TIME_ZONE = 'America/New_York';

/** A deal ending within this many hours goes in "Expiring soon". */
export const EXPIRING_SOON_HOURS = 48;

export const DEALS_LOAD_ERROR = "Couldn't load deals. Check your connection and try again.";
export const DEALS_STALE_NOTICE = "Couldn't refresh. Showing the last deals loaded.";
export const NO_DEALS_MESSAGE = 'No deals right now. Check back soon.';

export interface DealCategoryChip {
  /** null is the "All" chip. */
  slug: string | null;
  label: string;
}

export interface DealFilter {
  /** null means every category. */
  categorySlug: string | null;
  search: string;
}

export type DealSectionKey = 'expiring' | 'current' | 'upcoming';

export const DEAL_SECTION_TITLES: Record<DealSectionKey, string> = {
  expiring: 'Expiring soon',
  current: 'All deals',
  upcoming: 'Coming soon',
};

export interface DealSection {
  key: DealSectionKey;
  title: string;
  deals: DealListing[];
}

export type DealFeedBody =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'empty'; message: string }
  | { kind: 'ready'; sections: DealSection[] };

export interface DealFeedView {
  chips: DealCategoryChip[];
  /** The chip to highlight; falls back to null (All) when its category has no deals left. */
  selectedSlug: string | null;
  body: DealFeedBody;
  /** Set when a refresh failed but an older list is still shown. */
  notice: string | null;
}

export interface DealCardView {
  title: string;
  organizerName: string;
  categoryName: string;
  /** "Ends today · Dec 7, 11:59 PM", "Ends Dec 12, 11:59 PM" or "Starts Dec 9, 12:00 AM". */
  validity: string;
  /** Venue name or street address; empty when neither is set. */
  place: string;
  expiringSoon: boolean;
  upcoming: boolean;
}

export interface DealDetailsView {
  title: string;
  organizerName: string;
  categoryName: string;
  description: string;
  /** Same text as the card. */
  validity: string;
  /** "Valid Dec 8, 12:00 AM – Dec 12, 11:59 PM" (New York time). */
  validRange: string;
  terms: string;
  eligibilityNote: string | null;
  /** "Venue, address line" or the street address; what directions search for. */
  place: string;
  listingUrl: string | null;
  coordinates: { latitude: number; longitude: number } | null;
}

const dateTimeFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});
const dayFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const ms = (iso: string): number => Date.parse(iso);

/** Days between two instants' New York calendar dates (0 = same day). */
function calendarDaysBetween(from: number, to: number): number {
  const day = (t: number) => {
    const parts = dayFormat.formatToParts(t);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    return Date.UTC(get('year'), get('month') - 1, get('day'));
  };
  return Math.round((day(to) - day(from)) / 86_400_000);
}

/** Has not ended yet. The server hides ended deals; this covers a list left open past the end. */
export function isDealVisible(deal: Pick<DealListing, 'validUntil'>, now: Date = new Date()): boolean {
  return ms(deal.validUntil) > now.getTime();
}

/** Listed but not started yet (the server's is_active = false). */
export function isDealUpcoming(deal: Pick<DealListing, 'validFrom'>, now: Date = new Date()): boolean {
  return ms(deal.validFrom) > now.getTime();
}

/** Started, not ended, and ends within EXPIRING_SOON_HOURS. */
export function isExpiringSoon(deal: Pick<DealListing, 'validFrom' | 'validUntil'>, now: Date = new Date()): boolean {
  const left = ms(deal.validUntil) - now.getTime();
  return !isDealUpcoming(deal, now) && left > 0 && left <= EXPIRING_SOON_HOURS * 3_600_000;
}

/** Card text for when the deal runs, in New York time. */
export function dealValidityText(deal: Pick<DealListing, 'validFrom' | 'validUntil'>, now: Date = new Date()): string {
  if (isDealUpcoming(deal, now)) return `Starts ${dateTimeFormat.format(ms(deal.validFrom))}`;
  const until = ms(deal.validUntil);
  const days = calendarDaysBetween(now.getTime(), until);
  const when = dateTimeFormat.format(until);
  if (days === 0) return `Ends today · ${when}`;
  if (days === 1) return `Ends tomorrow · ${when}`;
  return `Ends ${when}`;
}

/** Venue name or street address; empty when neither is set. */
export function dealPlaceText(deal: Pick<DealListing, 'venueName' | 'streetAddress'>): string {
  return deal.venueName ?? deal.streetAddress ?? '';
}

/** "All" first, then each category that has a deal, by name. */
export function dealCategoryChips(deals: readonly DealListing[]): DealCategoryChip[] {
  const bySlug = new Map<string, string>();
  for (const deal of deals) if (!bySlug.has(deal.categorySlug)) bySlug.set(deal.categorySlug, deal.categoryName);
  const chips = [...bySlug].map(([slug, label]) => ({ slug, label }));
  chips.sort((a, b) => a.label.localeCompare(b.label));
  return [{ slug: null, label: 'All' }, ...chips];
}

/** Category match, then a case-insensitive search of title, description, organizer and category. Keeps order. */
export function filterDeals(deals: readonly DealListing[], filter: DealFilter): DealListing[] {
  const query = filter.search.trim().toLowerCase();
  return deals.filter((deal) => {
    if (filter.categorySlug !== null && deal.categorySlug !== filter.categorySlug) return false;
    if (!query) return true;
    return [deal.title, deal.description, deal.organizerName, deal.categoryName].some((text) =>
      text.toLowerCase().includes(query),
    );
  });
}

/** Drops ended deals and splits the rest; keeps the server's order inside each section. Empty sections are left out. */
export function groupDeals(deals: readonly DealListing[], now: Date = new Date()): DealSection[] {
  const buckets: Record<DealSectionKey, DealListing[]> = { expiring: [], current: [], upcoming: [] };
  for (const deal of deals) {
    if (!isDealVisible(deal, now)) continue;
    const key: DealSectionKey = isDealUpcoming(deal, now) ? 'upcoming' : isExpiringSoon(deal, now) ? 'expiring' : 'current';
    buckets[key].push(deal);
  }
  return (['expiring', 'current', 'upcoming'] as const)
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, title: DEAL_SECTION_TITLES[key], deals: buckets[key] }));
}

/**
 * Everything the Deals tab renders. `deals` is null until the first load
 * finishes; `loadFailed` is whether the latest load failed.
 */
export function dealFeedView(
  input: { deals: readonly DealListing[] | null; loadFailed: boolean; filter: DealFilter },
  now: Date = new Date(),
): DealFeedView {
  if (input.deals === null) {
    return {
      chips: [{ slug: null, label: 'All' }],
      selectedSlug: null,
      body: input.loadFailed ? { kind: 'error', message: DEALS_LOAD_ERROR } : { kind: 'loading' },
      notice: null,
    };
  }
  const visible = input.deals.filter((deal) => isDealVisible(deal, now));
  const chips = dealCategoryChips(visible);
  const selectedSlug = chips.some((chip) => chip.slug === input.filter.categorySlug) ? input.filter.categorySlug : null;
  const search = input.filter.search.trim();
  const sections = groupDeals(filterDeals(visible, { categorySlug: selectedSlug, search }), now);
  return {
    chips,
    selectedSlug,
    body:
      sections.length > 0
        ? { kind: 'ready', sections }
        : { kind: 'empty', message: search ? `No deals match "${search}".` : NO_DEALS_MESSAGE },
    notice: input.loadFailed ? DEALS_STALE_NOTICE : null,
  };
}

export function dealCardView(deal: DealListing, now: Date = new Date()): DealCardView {
  return {
    title: deal.title,
    organizerName: deal.organizerName,
    categoryName: deal.categoryName,
    validity: dealValidityText(deal, now),
    place: dealPlaceText(deal),
    expiringSoon: isExpiringSoon(deal, now),
    upcoming: isDealUpcoming(deal, now),
  };
}

export function dealDetailsView(deal: DealListing, now: Date = new Date()): DealDetailsView {
  const place =
    deal.venueName && deal.addressLine1 ? `${deal.venueName}, ${deal.addressLine1}` : dealPlaceText(deal);
  return {
    title: deal.title,
    organizerName: deal.organizerName,
    categoryName: deal.categoryName,
    description: deal.description,
    validity: dealValidityText(deal, now),
    validRange: `Valid ${dateTimeFormat.format(ms(deal.validFrom))} – ${dateTimeFormat.format(ms(deal.validUntil))}`,
    terms: deal.terms,
    eligibilityNote: deal.eligibilityNote,
    place,
    listingUrl: deal.listingUrl,
    coordinates:
      deal.latitude !== null && deal.longitude !== null ? { latitude: deal.latitude, longitude: deal.longitude } : null,
  };
}
