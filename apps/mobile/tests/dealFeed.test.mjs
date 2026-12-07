import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEALS_LOAD_ERROR,
  DEALS_STALE_NOTICE,
  DEAL_SECTION_TITLES,
  EXPIRING_SOON_HOURS,
  NO_DEALS_MESSAGE,
  dealCardView,
  dealCategoryChips,
  dealDetailsView,
  dealFeedView,
  dealPlaceText,
  dealValidityText,
  filterDeals,
  groupDeals,
  isDealUpcoming,
  isDealVisible,
  isExpiringSoon,
} from '../src/services/dealFeed.ts';

// Monday Dec 7, 2026, 12:00 PM in New York (EST, UTC-5).
const NOW = new Date('2026-12-07T17:00:00.000Z');
const HOUR = 3_600_000;
const at = (offsetHours) => new Date(NOW.getTime() + offsetHours * HOUR).toISOString();

const FOOD = { categoryId: 'd0000000-0000-4000-8000-000000000005', categoryName: 'Food & Drink', categorySlug: 'food-drink' };
const ARTS = { categoryId: 'd0000000-0000-4000-8000-000000000002', categoryName: 'Arts & Culture', categorySlug: 'arts-culture' };

let nextId = 1;
const deal = (overrides = {}) => ({
  dealId: `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`,
  title: '15% off any pizza',
  description: 'Show the app at the counter.',
  terms: 'One per visit. Not with other offers.',
  eligibilityNote: null,
  listingUrl: null,
  validFrom: at(-24),
  validUntil: at(24 * 10),
  isActive: true,
  ...FOOD,
  organizerId: 'b0000000-0000-4000-8000-000000000099',
  organizerName: 'Sample Bookshop',
  venueId: 'c0000000-0000-4000-8000-000000000006',
  venueName: 'Jones Library',
  addressLine1: '43 Amity St',
  streetAddress: null,
  latitude: 42.3751,
  longitude: -72.5199,
  ...overrides,
});

const filter = (overrides = {}) => ({ categorySlug: null, search: '', ...overrides });

// --- Visibility and timing -------------------------------------------------

test('isDealVisible hides a deal once validUntil has passed', () => {
  assert.equal(isDealVisible(deal({ validUntil: at(1) }), NOW), true);
  assert.equal(isDealVisible(deal({ validUntil: NOW.toISOString() }), NOW), false);
  assert.equal(isDealVisible(deal({ validUntil: at(-1) }), NOW), false);
});

test('isDealUpcoming is true only before validFrom', () => {
  assert.equal(isDealUpcoming(deal({ validFrom: at(2) }), NOW), true);
  assert.equal(isDealUpcoming(deal({ validFrom: NOW.toISOString() }), NOW), false);
  assert.equal(isDealUpcoming(deal({ validFrom: at(-2) }), NOW), false);
});

test(`isExpiringSoon covers started deals ending within ${EXPIRING_SOON_HOURS} hours`, () => {
  assert.equal(isExpiringSoon(deal({ validUntil: at(1) }), NOW), true);
  assert.equal(isExpiringSoon(deal({ validUntil: at(EXPIRING_SOON_HOURS) }), NOW), true);
  assert.equal(isExpiringSoon(deal({ validUntil: at(EXPIRING_SOON_HOURS + 1) }), NOW), false);
  assert.equal(isExpiringSoon(deal({ validUntil: at(-1) }), NOW), false, 'ended');
  assert.equal(isExpiringSoon(deal({ validFrom: at(1), validUntil: at(5) }), NOW), false, 'not started');
});

// --- Text --------------------------------------------------------------------

test('dealValidityText says today / tomorrow in New York time', () => {
  // 11:59 PM New York tonight = 04:59 UTC tomorrow.
  assert.equal(dealValidityText(deal({ validUntil: '2026-12-08T04:59:00.000Z' }), NOW), 'Ends today · Dec 7, 11:59 PM');
  assert.equal(dealValidityText(deal({ validUntil: '2026-12-09T04:59:00.000Z' }), NOW), 'Ends tomorrow · Dec 8, 11:59 PM');
  assert.equal(dealValidityText(deal({ validUntil: '2026-12-13T04:59:00.000Z' }), NOW), 'Ends Dec 12, 11:59 PM');
});

test('dealValidityText shows the start for a deal that has not started', () => {
  // 12:00 AM New York on Dec 9 = 05:00 UTC.
  assert.equal(dealValidityText(deal({ validFrom: '2026-12-09T05:00:00.000Z' }), NOW), 'Starts Dec 9, 12:00 AM');
});

test('dealValidityText uses the New York date, not UTC, near midnight', () => {
  // 10 PM New York on Dec 7 is already Dec 8 in UTC, and it is still "today".
  const late = new Date('2026-12-08T03:00:00.000Z');
  assert.equal(dealValidityText(deal({ validUntil: '2026-12-08T04:59:00.000Z' }), late), 'Ends today · Dec 7, 11:59 PM');
});

test('dealPlaceText prefers the venue, then the street address', () => {
  assert.equal(dealPlaceText(deal()), 'Jones Library');
  assert.equal(dealPlaceText(deal({ venueId: null, venueName: null, addressLine1: null, streetAddress: '12 Main St' })), '12 Main St');
  assert.equal(dealPlaceText(deal({ venueName: null, streetAddress: null })), '');
});

// --- Chips and filtering ----------------------------------------------------

test('dealCategoryChips lists All, then each category with a deal, by name, once', () => {
  const chips = dealCategoryChips([deal(), deal({ ...ARTS }), deal()]);
  assert.deepEqual(chips, [
    { slug: null, label: 'All' },
    { slug: 'arts-culture', label: 'Arts & Culture' },
    { slug: 'food-drink', label: 'Food & Drink' },
  ]);
  assert.deepEqual(dealCategoryChips([]), [{ slug: null, label: 'All' }]);
});

test('filterDeals keeps one category, or all when the slug is null', () => {
  const food = deal();
  const arts = deal({ ...ARTS });
  assert.deepEqual(filterDeals([food, arts], filter({ categorySlug: 'arts-culture' })), [arts]);
  assert.deepEqual(filterDeals([food, arts], filter()), [food, arts]);
});

test('filterDeals searches title, description, organizer and category, ignoring case and spaces', () => {
  const pizza = deal({ title: 'Pizza Night' });
  const books = deal({ title: 'Used books', description: 'Two for one paperbacks', organizerName: 'Amherst Books', ...ARTS });
  assert.deepEqual(filterDeals([pizza, books], filter({ search: '  PIZZA ' })), [pizza]);
  assert.deepEqual(filterDeals([pizza, books], filter({ search: 'paperback' })), [books]);
  assert.deepEqual(filterDeals([pizza, books], filter({ search: 'amherst books' })), [books]);
  assert.deepEqual(filterDeals([pizza, books], filter({ search: 'arts' })), [books]);
  assert.deepEqual(filterDeals([pizza, books], filter({ search: 'sushi' })), []);
});

test('filterDeals applies category and search together', () => {
  const pizza = deal({ title: 'Pizza Night' });
  const artsPizza = deal({ title: 'Pizza and paint', ...ARTS });
  assert.deepEqual(filterDeals([pizza, artsPizza], filter({ categorySlug: 'arts-culture', search: 'pizza' })), [artsPizza]);
});

// --- Sections --------------------------------------------------------------

test('groupDeals splits expiring soon, current and coming soon, and drops ended deals', () => {
  const ending = deal({ validUntil: at(5) });
  const current = deal();
  const later = deal({ validFrom: at(30), validUntil: at(60) });
  const ended = deal({ validUntil: at(-1) });
  const sections = groupDeals([ending, current, later, ended], NOW);
  assert.deepEqual(
    sections.map((s) => [s.key, s.title, s.deals]),
    [
      ['expiring', DEAL_SECTION_TITLES.expiring, [ending]],
      ['current', DEAL_SECTION_TITLES.current, [current]],
      ['upcoming', DEAL_SECTION_TITLES.upcoming, [later]],
    ],
  );
});

test('groupDeals keeps the server order inside a section and leaves out empty sections', () => {
  const a = deal({ validUntil: at(24 * 5) });
  const b = deal({ validUntil: at(24 * 3) });
  const sections = groupDeals([a, b], NOW);
  assert.deepEqual(sections.map((s) => s.key), ['current']);
  assert.deepEqual(sections[0].deals, [a, b]);
  assert.deepEqual(groupDeals([], NOW), []);
});

// --- Whole-screen state ----------------------------------------------------

test('dealFeedView is loading until the first load finishes', () => {
  const view = dealFeedView({ deals: null, loadFailed: false, filter: filter() }, NOW);
  assert.deepEqual(view, { chips: [{ slug: null, label: 'All' }], selectedSlug: null, body: { kind: 'loading' }, notice: null });
});

test('dealFeedView shows the error state when the first load fails', () => {
  const view = dealFeedView({ deals: null, loadFailed: true, filter: filter() }, NOW);
  assert.deepEqual(view.body, { kind: 'error', message: DEALS_LOAD_ERROR });
  assert.equal(view.notice, null);
});

test('dealFeedView keeps the last list with a notice when a refresh fails', () => {
  const view = dealFeedView({ deals: [deal()], loadFailed: true, filter: filter() }, NOW);
  assert.equal(view.body.kind, 'ready');
  assert.equal(view.notice, DEALS_STALE_NOTICE);
});

test('dealFeedView empty states: none at all vs nothing matching the search', () => {
  assert.deepEqual(dealFeedView({ deals: [], loadFailed: false, filter: filter() }, NOW).body, {
    kind: 'empty',
    message: NO_DEALS_MESSAGE,
  });
  assert.deepEqual(dealFeedView({ deals: [deal()], loadFailed: false, filter: filter({ search: ' sushi ' }) }, NOW).body, {
    kind: 'empty',
    message: 'No deals match "sushi".',
  });
});

test('dealFeedView counts a deal that ended while the list was open as gone', () => {
  const view = dealFeedView({ deals: [deal({ validUntil: at(-1) })], loadFailed: false, filter: filter() }, NOW);
  assert.deepEqual(view.body, { kind: 'empty', message: NO_DEALS_MESSAGE });
  assert.deepEqual(view.chips, [{ slug: null, label: 'All' }]);
});

test('dealFeedView filters by the selected chip', () => {
  const food = deal();
  const arts = deal({ ...ARTS });
  const view = dealFeedView({ deals: [food, arts], loadFailed: false, filter: filter({ categorySlug: 'arts-culture' }) }, NOW);
  assert.equal(view.selectedSlug, 'arts-culture');
  assert.deepEqual(view.chips.map((c) => c.slug), [null, 'arts-culture', 'food-drink']);
  assert.deepEqual(view.body, { kind: 'ready', sections: [{ key: 'current', title: DEAL_SECTION_TITLES.current, deals: [arts] }] });
});

test('dealFeedView falls back to All when the selected category has no deals left', () => {
  const food = deal();
  const view = dealFeedView({ deals: [food], loadFailed: false, filter: filter({ categorySlug: 'arts-culture' }) }, NOW);
  assert.equal(view.selectedSlug, null);
  assert.equal(view.body.kind, 'ready');
  assert.deepEqual(view.body.sections[0].deals, [food]);
});

// --- Card and details ------------------------------------------------------

test('dealCardView carries the card text and flags', () => {
  const view = dealCardView(deal({ validUntil: '2026-12-08T04:59:00.000Z' }), NOW);
  assert.deepEqual(view, {
    title: '15% off any pizza',
    organizerName: 'Sample Bookshop',
    categoryName: 'Food & Drink',
    validity: 'Ends today · Dec 7, 11:59 PM',
    place: 'Jones Library',
    expiringSoon: true,
    upcoming: false,
  });
  const later = dealCardView(deal({ validFrom: '2026-12-09T05:00:00.000Z' }), NOW);
  assert.equal(later.upcoming, true);
  assert.equal(later.expiringSoon, false);
});

test('dealDetailsView shows terms, eligibility, the valid range, place and link', () => {
  const view = dealDetailsView(
    deal({
      eligibilityNote: 'Students with a UCard',
      listingUrl: 'https://example.com/deal',
      validFrom: '2026-12-06T05:00:00.000Z',
      validUntil: '2026-12-13T04:59:00.000Z',
    }),
    NOW,
  );
  assert.equal(view.terms, 'One per visit. Not with other offers.');
  assert.equal(view.eligibilityNote, 'Students with a UCard');
  assert.equal(view.validRange, 'Valid Dec 6, 12:00 AM – Dec 12, 11:59 PM');
  assert.equal(view.validity, 'Ends Dec 12, 11:59 PM');
  assert.equal(view.place, 'Jones Library, 43 Amity St');
  assert.equal(view.listingUrl, 'https://example.com/deal');
  assert.deepEqual(view.coordinates, { latitude: 42.3751, longitude: -72.5199 });
  assert.equal(view.description, 'Show the app at the counter.');
});

test('dealDetailsView for a street-address deal has no coordinates and no eligibility note', () => {
  const view = dealDetailsView(
    deal({ venueId: null, venueName: null, addressLine1: null, streetAddress: '12 Main St', latitude: null, longitude: null }),
    NOW,
  );
  assert.equal(view.place, '12 Main St');
  assert.equal(view.coordinates, null);
  assert.equal(view.eligibilityNote, null);
});

test('dealDetailsView uses the venue name alone when the venue has no address line', () => {
  assert.equal(dealDetailsView(deal({ addressLine1: null }), NOW).place, 'Jones Library');
});
