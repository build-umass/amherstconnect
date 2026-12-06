// Organizer listings: the one place the Organizer tab reads and writes them.
//
// Only the fixture version exists so far. A server version must re-check
// every form rule.

import type {
  CategoryOption,
  ListingErrorCode,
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

export interface ListingRepository {
  listCategories(): Promise<CategoryOption[]>;
  searchVenues(query: string): Promise<VenueOption[]>;
  getPublishingContext(organizerId: string): Promise<PublishingContext>;
  publishEvent(input: PublishEventInput): Promise<PublishResult>;
  publishDeal(input: PublishDealInput): Promise<PublishResult>;
  updateEvent(input: UpdateEventInput): Promise<PublishResult>;
  updateDeal(input: UpdateDealInput): Promise<PublishResult>;
  /**
   * Withdrawing twice is fine. A listing published this week that has not yet
   * started (an event's start, a deal's validFrom) gives its slot back;
   * otherwise the withdrawal succeeds without one.
   */
  withdrawListing(input: WithdrawListingInput): Promise<PublishResult>;
  listMyListings(organizerId: string): Promise<OrganizerListing[]>;
}

// ---------------------------------------------------------------------------
// Fixtures (venue IDs match supabase/seed.sql)

export const FIXTURE_ORGANIZER_ID = 'b0000000-0000-4000-8000-000000000099';

/** The eight approved categories, with IDs and slugs from scripts/importer/localist-local-catalog.json. */
export const FIXTURE_CATEGORIES: CategoryOption[] = [
  { id: 'f444f2aa-461f-4e0b-8c6f-6395ee98993b', name: 'Talks & Lectures', slug: 'talks-lectures' },
  { id: '30bd3ddd-3100-4757-82a4-aa94068a8f41', name: 'Workshops & Classes', slug: 'workshops-classes' },
  { id: 'd0000000-0000-4000-8000-000000000002', name: 'Arts & Culture', slug: 'arts-culture' },
  { id: 'd0000000-0000-4000-8000-000000000003', name: 'Sports & Recreation', slug: 'sports-recreation' },
  { id: 'a137e470-0b1a-4ce0-8c04-f7832f436f7b', name: 'Career & Networking', slug: 'career-networking' },
  { id: '2f7aee1e-9cd3-4045-8f57-7701be5e58fc', name: 'Health & Wellness', slug: 'health-wellness' },
  { id: 'b7ceced3-2cab-4b90-8473-f939a96d8031', name: 'Social & Community', slug: 'social-community' },
  { id: 'd0000000-0000-4000-8000-000000000005', name: 'Food & Drink', slug: 'food-drink' },
];

export const FIXTURE_VENUES: VenueOption[] = [
  { id: 'c0000000-0000-4000-8000-000000000001', name: 'Student Union', addressLine1: null },
  { id: 'c0000000-0000-4000-8000-000000000002', name: 'Campus Center', addressLine1: null },
  { id: 'c0000000-0000-4000-8000-000000000003', name: 'Mullins Center', addressLine1: null },
  { id: 'c0000000-0000-4000-8000-000000000004', name: 'Fine Arts Center', addressLine1: null },
  { id: 'c0000000-0000-4000-8000-000000000005', name: 'Amherst Town Common', addressLine1: null },
  { id: 'c0000000-0000-4000-8000-000000000006', name: 'Jones Library', addressLine1: '43 Amity St' },
  { id: 'c0000000-0000-4000-8000-000000000007', name: 'Kestrel Cafe', addressLine1: null },
];

/** Sample server messages; the form shows its own wording per code. */
const FIXTURE_ERRORS: Record<ListingErrorCode, Extract<PublishResult, { ok: false }>> = {
  validation: {
    ok: false,
    code: 'validation',
    message: 'Validation failed',
    fieldErrors: { title: 'The server rejected this title.' },
  },
  weekly_cap_reached: { ok: false, code: 'weekly_cap_reached', message: 'Weekly cap reached' },
  posting_revoked: { ok: false, code: 'posting_revoked', message: 'Posting access revoked' },
  organizer_content_disabled: { ok: false, code: 'organizer_content_disabled', message: 'Organizer content is off' },
  not_member: { ok: false, code: 'not_member', message: 'Not a member of this organizer' },
  not_found: { ok: false, code: 'not_found', message: "We couldn't find that listing." },
  not_editable: { ok: false, code: 'not_editable', message: "This listing can't be edited." },
  network: { ok: false, code: 'network', message: 'Network request failed' },
  unknown: { ok: false, code: 'unknown', message: 'Unexpected error' },
};

/**
 * Simulated errors, per operation, as on the server. An access block (revoked
 * posting, kill switch) also turns the listing's canEdit/canWithdraw off; the
 * rest fail only the call. Update goes through the kill switch and validation;
 * withdraw checks membership and posting access only. The weekly cap never
 * applies to either.
 */
const UPDATE_BLOCKED_BY: ReadonlySet<ListingErrorCode> = new Set(['posting_revoked', 'organizer_content_disabled']);
const WITHDRAW_BLOCKED_BY: ReadonlySet<ListingErrorCode> = new Set(['posting_revoked']);
const UPDATE_FAILS_ON: ReadonlySet<ListingErrorCode> = new Set([...UPDATE_BLOCKED_BY, 'network', 'unknown', 'validation']);
const WITHDRAW_FAILS_ON: ReadonlySet<ListingErrorCode> = new Set([...WITHDRAW_BLOCKED_BY, 'network', 'unknown']);

/** The Monday (America/New_York) of the week a moment falls in, as YYYY-MM-DD. */
function publicationWeekKey(moment: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(moment);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  const sinceMonday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday'));
  const monday = new Date(Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day')) - sinceMonday));
  return monday.toISOString().slice(0, 10);
}

export interface FixtureListingRepository extends ListingRepository {
  /** Make every publish fail with this code until cleared (dev testing). */
  simulateError(code: ListingErrorCode | null): void;
  readonly simulatedError: ListingErrorCode | null;
  /** What has been "published", newest last. */
  readonly published: ReadonlyArray<{ type: 'event' | 'deal'; listingId: string; input: PublishEventInput | PublishDealInput }>;
}

export interface FixtureOptions {
  organizerName?: string;
  weeklyCap?: number;
  remainingThisWeek?: number;
  /** Fake network delay. Tests pass 0. */
  delayMs?: number;
  /** The clock for the same-week and not-yet-started refund rule. Tests pass a fixed time. */
  now?: () => Date;
}

export function createFixtureListingRepository(options: FixtureOptions = {}): FixtureListingRepository {
  const delayMs = options.delayMs ?? 400;
  const now = options.now ?? (() => new Date());
  const weeklyCap = options.weeklyCap ?? 3;
  // Like the server, the remaining count is the cap minus the ledger entries
  // of the current America/New_York week that still count. The starting
  // `remainingThisWeek` stands for entries made earlier in the week the
  // fixture was created, so it stops counting once the clock moves on.
  const startWeek = publicationWeekKey(now());
  const startingUsed = Math.max(0, weeklyCap - (options.remainingThisWeek ?? Math.min(2, weeklyCap)));
  let simulated: ListingErrorCode | null = null;
  let nextId = 1;
  const published: { type: 'event' | 'deal'; listingId: string; input: PublishEventInput | PublishDealInput }[] = [];
  const byRequestKey = new Map<string, PublishResult>();
  const withdrawn = new Set<string>();
  const times = new Map<string, { publishedAt: string; updatedAt: string; withdrawnAt: string | null }>();
  // One ledger entry per publish: the week it counts against, and whether a
  // withdrawal gave the slot back.
  const ledger = new Map<string, { week: string; refunded: boolean }>();

  function remainingNow(): number {
    const week = publicationWeekKey(now());
    let used = week === startWeek ? startingUsed : 0;
    for (const entry of ledger.values()) {
      if (entry.week === week && !entry.refunded) used += 1;
    }
    return Math.max(0, weeklyCap - used);
  }

  const wait = () => (delayMs > 0 ? new Promise<void>((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve());

  async function publish(type: 'event' | 'deal', input: PublishEventInput | PublishDealInput): Promise<PublishResult> {
    await wait();
    // Same request key → same answer, so a retry never posts twice.
    // The slots left are today's, not the count from when it first went through.
    const earlier = byRequestKey.get(input.requestKey);
    if (earlier?.ok) return { ...earlier, remainingThisWeek: remainingNow() };
    if (simulated) return FIXTURE_ERRORS[simulated];
    if (input.organizerId !== FIXTURE_ORGANIZER_ID) return FIXTURE_ERRORS.not_member;
    if (remainingNow() <= 0) return FIXTURE_ERRORS.weekly_cap_reached;
    const listingId = `f1000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;
    published.push({ type, listingId, input });
    const stamp = now();
    const iso = stamp.toISOString();
    times.set(listingId, { publishedAt: iso, updatedAt: iso, withdrawnAt: null });
    ledger.set(listingId, { week: publicationWeekKey(stamp), refunded: false });
    const result: PublishResult = { ok: true, listingId, remainingThisWeek: remainingNow() };
    byRequestKey.set(input.requestKey, result);
    return result;
  }

  /** The listing this organizer may change, or the error to return. `failsOn` is the simulated codes that stop this operation. */
  function findOwn(organizerId: string, listingId: string, failsOn: ReadonlySet<ListingErrorCode>) {
    if (simulated && failsOn.has(simulated)) return FIXTURE_ERRORS[simulated];
    if (organizerId !== FIXTURE_ORGANIZER_ID) return FIXTURE_ERRORS.not_member;
    const index = published.findIndex((p) => p.listingId === listingId);
    return index < 0 ? FIXTURE_ERRORS.not_found : index;
  }

  /**
   * Has the listing ended? An event: the end, or the start when there is none,
   * is in the past. A deal: validUntil is in the past (as the server).
   */
  function hasEnded(entry: (typeof published)[number]): boolean {
    const end =
      entry.type === 'deal'
        ? (entry.input as PublishDealInput).validUntil
        : ((entry.input as PublishEventInput).endsAt ?? (entry.input as PublishEventInput).startsAt);
    return Date.parse(end) <= now().getTime();
  }

  /**
   * Same rules as the server for a listing that has started: its start (an
   * event's startsAt, a deal's validFrom) is fixed, and it needs an end in the
   * future. Null when the edit is fine.
   */
  function startedEditErrors(
    entry: (typeof published)[number],
    input: UpdateEventInput | UpdateDealInput,
  ): Partial<Record<string, string>> | null {
    const moment = now().getTime();
    const errors: Partial<Record<string, string>> = {};
    if (entry.type === 'event') {
      const stored = Date.parse((entry.input as PublishEventInput).startsAt);
      if (stored > moment) return null;
      const edit = input as UpdateEventInput;
      if (Date.parse(edit.startsAt) !== stored) {
        errors.startsAt = "This event has started, so its start time can't change.";
      }
      if (!edit.endsAt) errors.endsAt = 'An event that has started needs an end time in the future.';
      else if (Date.parse(edit.endsAt) <= moment) errors.endsAt = 'The end must be in the future.';
    } else {
      const stored = Date.parse((entry.input as PublishDealInput).validFrom);
      if (stored > moment) return null;
      const edit = input as UpdateDealInput;
      if (Date.parse(edit.validFrom) !== stored) {
        errors.validFrom = "This deal has started, so its start date can't change.";
      }
      if (Date.parse(edit.validUntil) <= moment) {
        errors.validUntil = 'That end time has passed. Choose a time in the future.';
      }
    }
    return Object.keys(errors).length > 0 ? errors : null;
  }

  /** Replaces a live listing of `type`; keeps its request key and its slot. */
  async function update(type: 'event' | 'deal', input: UpdateEventInput | UpdateDealInput): Promise<PublishResult> {
    await wait();
    const index = findOwn(input.organizerId, input.listingId, UPDATE_FAILS_ON);
    if (typeof index !== 'number') return index;
    const entry = published[index];
    if (entry.type !== type) return FIXTURE_ERRORS.not_found;
    if (withdrawn.has(entry.listingId)) return FIXTURE_ERRORS.not_editable;
    if (hasEnded(entry)) {
      return { ...FIXTURE_ERRORS.not_editable, message: "This listing has ended, so it can't be edited." };
    }
    const fieldErrors = startedEditErrors(entry, input);
    if (fieldErrors) return { ok: false, code: 'validation', message: 'Some fields need changes.', fieldErrors };
    const { listingId, ...fields } = input;
    published[index] = { ...entry, input: { ...fields, requestKey: entry.input.requestKey } as typeof entry.input };
    times.get(listingId)!.updatedAt = now().toISOString();
    return { ok: true, listingId, remainingThisWeek: remainingNow() };
  }

  function toListing(entry: (typeof published)[number]): OrganizerListing {
    const { input } = entry;
    const deal = entry.type === 'deal' ? (input as PublishDealInput) : null;
    const event = entry.type === 'event' ? (input as PublishEventInput) : null;
    const time = times.get(entry.listingId)!;
    const venue = FIXTURE_VENUES.find((v) => v.id === input.location.venueId);
    const isLive = !withdrawn.has(entry.listingId);
    const listing: OrganizerListing = {
      listingType: entry.type,
      listingId: entry.listingId,
      status: isLive ? 'live' : 'withdrawn',
      title: input.title,
      description: input.description,
      listingUrl: input.listingUrl,
      categoryIds: event ? [...event.categoryIds] : [deal!.categoryId],
      startsAt: event ? event.startsAt : deal!.validFrom,
      endsAt: event ? event.endsAt : deal!.validUntil,
      location: {
        venueId: input.location.venueId,
        venueName: venue?.name ?? null,
        streetAddress: input.location.streetAddress,
      },
      publishedAt: time.publishedAt,
      updatedAt: time.updatedAt,
      statusChangedAt: time.withdrawnAt,
      removalReason: null,
      canEdit:
        isLive && !hasEnded(entry) && !(simulated && UPDATE_BLOCKED_BY.has(simulated)),
      canWithdraw: isLive && !(simulated && WITHDRAW_BLOCKED_BY.has(simulated)),
      saveCount: 0,
    };
    if (deal) {
      listing.validFrom = deal.validFrom;
      listing.validUntil = deal.validUntil;
      listing.terms = deal.terms;
      listing.eligibilityNote = deal.eligibilityNote;
      listing.categoryId = deal.categoryId;
    }
    return listing;
  }

  return {
    async listCategories() {
      await wait();
      return FIXTURE_CATEGORIES.map((c) => ({ ...c }));
    },
    async searchVenues(query) {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      return FIXTURE_VENUES.filter(
        (v) => v.name.toLowerCase().includes(q) || (v.addressLine1 ?? '').toLowerCase().includes(q),
      );
    },
    async getPublishingContext(organizerId) {
      await wait();
      return {
        organizerId,
        organizerName: options.organizerName ?? 'Sample Bookshop',
        weeklyCap,
        remainingThisWeek: remainingNow(),
      };
    },
    publishEvent: (input) => publish('event', input),
    publishDeal: (input) => publish('deal', input),
    updateEvent: (input) => update('event', input),
    updateDeal: (input) => update('deal', input),
    async withdrawListing(input) {
      await wait();
      const index = findOwn(input.organizerId, input.listingId, WITHDRAW_FAILS_ON);
      if (typeof index !== 'number') return index;
      const entry = published[index];
      if (entry.type !== input.listingType) return FIXTURE_ERRORS.not_found;
      if (!withdrawn.has(entry.listingId)) {
        withdrawn.add(entry.listingId);
        const moment = now();
        // Same rule as the server: the slot comes back only for a listing
        // published this week that has not started yet (an event's start, a
        // deal's validFrom).
        const startsAt = Date.parse(
          entry.type === 'event' ? (entry.input as PublishEventInput).startsAt : (entry.input as PublishDealInput).validFrom,
        );
        const slot = ledger.get(entry.listingId);
        if (slot && slot.week === publicationWeekKey(moment) && startsAt > moment.getTime()) {
          slot.refunded = true;
        }
        const stamp = moment.toISOString();
        Object.assign(times.get(entry.listingId)!, { updatedAt: stamp, withdrawnAt: stamp });
      }
      return { ok: true, listingId: entry.listingId, remainingThisWeek: remainingNow() };
    },
    async listMyListings(organizerId) {
      await wait();
      // The server raises for a non-member, and reads throw on a network error.
      // A plain Error: this module can't import ListingQueryError at runtime
      // (supabaseListingRepository imports its types), and screens only need a throw.
      if (simulated === 'network' || simulated === 'unknown') {
        throw new Error(`Could not load your listings: ${FIXTURE_ERRORS[simulated].message}`);
      }
      if (organizerId !== FIXTURE_ORGANIZER_ID) {
        throw new Error('Could not load your listings: not a member of this organizer');
      }
      const listings = published.map(toListing);
      const rank = (l: OrganizerListing) => (l.status === 'live' ? 0 : 1);
      return listings.sort((a, b) => rank(a) - rank(b) || b.startsAt.localeCompare(a.startsAt));
    },
    simulateError(code) {
      simulated = code;
    },
    get simulatedError() {
      return simulated;
    },
    get published() {
      return published;
    },
  };
}
