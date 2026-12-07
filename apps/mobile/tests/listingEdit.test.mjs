import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  draftFromListing,
  formBlockedMessage,
  prepareListing,
  publishErrorMessage,
  toListingUpdate,
} from '../src/services/listingForm.ts';

const ORG_ID = 'b0000000-0000-4000-8000-000000000099';
const LISTING_ID = '11111111-2222-4333-8444-555555555555';
const VENUE_ID = 'c0000000-0000-4000-8000-000000000006';
const CAT_A = 'd0000000-0000-4000-8000-000000000002';
const CAT_B = 'd0000000-0000-4000-8000-000000000005';
const REQUEST_KEY = '99999999-8888-4777-8666-555555555555';

const eventListing = (overrides = {}) => ({
  listingType: 'event',
  listingId: LISTING_ID,
  status: 'live',
  title: 'Poetry night',
  description: 'Open mic. Bring one poem.',
  listingUrl: 'https://example.org/poetry',
  categoryIds: [CAT_B, CAT_A],
  startsAt: '2026-12-05T23:00:00.000Z',
  endsAt: '2026-12-06T01:30:00.000Z',
  location: { venueId: VENUE_ID, venueName: 'Jones Library', streetAddress: null },
  publishedAt: '2026-11-30T15:00:00.000Z',
  updatedAt: '2026-11-30T15:00:00.000Z',
  statusChangedAt: null,
  removalReason: null,
  canEdit: true,
  canWithdraw: true,
  saveCount: 0,
  ...overrides,
});

const dealListing = (overrides = {}) => ({
  ...eventListing(),
  listingType: 'deal',
  title: '10% off books',
  description: 'Show your student ID.',
  listingUrl: null,
  categoryIds: [CAT_B],
  categoryId: CAT_B,
  startsAt: '2026-12-08T05:00:00.000Z',
  endsAt: '2026-12-13T04:59:00.000Z',
  validFrom: '2026-12-08T05:00:00.000Z',
  validUntil: '2026-12-13T04:59:00.000Z',
  terms: 'One per customer.',
  eligibilityNote: null,
  location: { venueId: null, venueName: null, streetAddress: '43 Amity St' },
  ...overrides,
});

const NOW = new Date('2026-12-01T12:00:00.000Z');

// --- draftFromListing: events ---------------------------------------------

test('draftFromListing: event fields, venue and New York times', () => {
  const draft = draftFromListing(eventListing());
  assert.equal(draft.type, 'event');
  assert.equal(draft.title, 'Poetry night');
  assert.equal(draft.description, 'Open mic. Bring one poem.');
  assert.equal(draft.listingUrl, 'https://example.org/poetry');
  assert.equal(draft.locationText, 'Jones Library');
  assert.equal(draft.venueId, VENUE_ID);
  assert.deepEqual(draft.categoryIds, [CAT_B, CAT_A]);
  assert.equal(draft.startDate, '2026-12-05');
  assert.equal(draft.startTime, '18:00');
  // 01:30 UTC the next day is still the 5th in New York.
  assert.equal(draft.endDate, '2026-12-05');
  assert.equal(draft.endTime, '20:30');
});

test('draftFromListing: summer times use daylight time', () => {
  const draft = draftFromListing(eventListing({ startsAt: '2026-07-04T22:00:00.000Z', endsAt: null }));
  assert.equal(draft.startDate, '2026-07-04');
  assert.equal(draft.startTime, '18:00');
});

test('draftFromListing: no end gives empty end fields', () => {
  const draft = draftFromListing(eventListing({ endsAt: null }));
  assert.equal(draft.endDate, null);
  assert.equal(draft.endTime, null);
});

test('draftFromListing: no link gives an empty link field', () => {
  assert.equal(draftFromListing(eventListing({ listingUrl: null })).listingUrl, '');
});

test('draftFromListing: street address fills the location text with no venue', () => {
  const draft = draftFromListing(
    eventListing({ location: { venueId: null, venueName: null, streetAddress: '3 Main St' } }),
  );
  assert.equal(draft.locationText, '3 Main St');
  assert.equal(draft.venueId, null);
});

test('draftFromListing: a venue id without a name is not kept as a picked venue', () => {
  const draft = draftFromListing(
    eventListing({ location: { venueId: VENUE_ID, venueName: null, streetAddress: null } }),
  );
  assert.equal(draft.locationText, '');
  assert.equal(draft.venueId, null);
});

test('draftFromListing: the event leaves deal fields empty', () => {
  const draft = draftFromListing(eventListing());
  assert.equal(draft.validFromDate, null);
  assert.equal(draft.validUntilDate, null);
  assert.equal(draft.terms, '');
  assert.equal(draft.eligibilityNote, '');
});

test('draftFromListing copies category ids instead of sharing the array', () => {
  const listing = eventListing();
  const draft = draftFromListing(listing);
  draft.categoryIds.push('x');
  assert.deepEqual(listing.categoryIds, [CAT_B, CAT_A]);
});

// --- draftFromListing: deals ----------------------------------------------

test('draftFromListing: deal fields and validity in New York time', () => {
  const draft = draftFromListing(dealListing());
  assert.equal(draft.type, 'deal');
  assert.deepEqual(draft.categoryIds, [CAT_B]);
  assert.equal(draft.validFromDate, '2026-12-08');
  assert.equal(draft.validFromTime, '00:00');
  assert.equal(draft.validUntilDate, '2026-12-12');
  assert.equal(draft.validUntilTime, '23:59');
  assert.equal(draft.terms, 'One per customer.');
  assert.equal(draft.eligibilityNote, '');
  assert.equal(draft.locationText, '43 Amity St');
  assert.equal(draft.startDate, null);
});

test('draftFromListing: deal eligibility note is kept', () => {
  assert.equal(draftFromListing(dealListing({ eligibilityNote: 'Students only' })).eligibilityNote, 'Students only');
});

test('draftFromListing: deal without deal-only fields falls back to startsAt/endsAt/categoryIds', () => {
  const listing = dealListing();
  delete listing.validFrom;
  delete listing.validUntil;
  delete listing.categoryId;
  delete listing.terms;
  const draft = draftFromListing(listing);
  assert.equal(draft.validFromDate, '2026-12-08');
  assert.equal(draft.validUntilDate, '2026-12-12');
  assert.deepEqual(draft.categoryIds, [CAT_B]);
  assert.equal(draft.terms, '');
});

// --- toListingUpdate ------------------------------------------------------

test('toListingUpdate drops the request key and adds the listing id (event)', () => {
  const prepared = prepareListing(draftFromListing(eventListing()), { organizerId: ORG_ID, requestKey: REQUEST_KEY }, NOW);
  assert.equal(prepared.ok, true);
  const update = toListingUpdate(prepared.submission, LISTING_ID);
  assert.equal(update.type, 'event');
  assert.equal('requestKey' in update.input, false);
  assert.equal(update.input.listingId, LISTING_ID);
  assert.equal(update.input.organizerId, ORG_ID);
});

test('toListingUpdate drops the request key and adds the listing id (deal)', () => {
  const prepared = prepareListing(draftFromListing(dealListing()), { organizerId: ORG_ID, requestKey: REQUEST_KEY }, NOW);
  assert.equal(prepared.ok, true);
  const update = toListingUpdate(prepared.submission, LISTING_ID);
  assert.equal(update.type, 'deal');
  assert.equal('requestKey' in update.input, false);
  assert.equal(update.input.listingId, LISTING_ID);
  assert.equal(update.input.terms, 'One per customer.');
});

// --- Round trips: an unchanged edit sends back what is stored ---------------

test('round trip: unchanged event sends back the stored values', () => {
  const listing = eventListing();
  const prepared = prepareListing(
    draftFromListing(listing),
    { organizerId: ORG_ID, requestKey: '' },
    NOW,
    { currentStartsAt: listing.startsAt },
  );
  assert.equal(prepared.ok, true);
  assert.deepEqual(toListingUpdate(prepared.submission, listing.listingId).input, {
    organizerId: ORG_ID,
    listingId: LISTING_ID,
    title: listing.title,
    description: listing.description,
    listingUrl: listing.listingUrl,
    location: { venueId: VENUE_ID, streetAddress: null },
    categoryIds: [CAT_B, CAT_A],
    startsAt: listing.startsAt,
    endsAt: listing.endsAt,
    timezone: 'America/New_York',
  });
});

test('round trip: unchanged deal sends back the stored values', () => {
  const listing = dealListing({ eligibilityNote: 'Students only' });
  const prepared = prepareListing(
    draftFromListing(listing),
    { organizerId: ORG_ID, requestKey: '' },
    NOW,
    { currentStartsAt: listing.startsAt },
  );
  assert.equal(prepared.ok, true);
  assert.deepEqual(toListingUpdate(prepared.submission, listing.listingId).input, {
    organizerId: ORG_ID,
    listingId: LISTING_ID,
    title: listing.title,
    description: listing.description,
    listingUrl: null,
    location: { venueId: null, streetAddress: '43 Amity St' },
    categoryId: CAT_B,
    validFrom: listing.validFrom,
    validUntil: listing.validUntil,
    terms: 'One per customer.',
    eligibilityNote: 'Students only',
  });
});

test('round trip: an event that already started can be saved unchanged', () => {
  const listing = eventListing();
  const duringEvent = new Date('2026-12-06T00:00:00.000Z');
  const prepared = prepareListing(
    draftFromListing(listing),
    { organizerId: ORG_ID, requestKey: '' },
    duringEvent,
    { currentStartsAt: listing.startsAt },
  );
  assert.equal(prepared.ok, true);
  assert.equal(prepared.submission.input.startsAt, listing.startsAt);
});

test('round trip: without the edit option a started event is rejected (form uses the option)', () => {
  const duringEvent = new Date('2026-12-06T00:00:00.000Z');
  const prepared = prepareListing(draftFromListing(eventListing()), { organizerId: ORG_ID, requestKey: '' }, duringEvent);
  assert.equal(prepared.ok, false);
  assert.ok(prepared.errors.startsAt);
});

// --- formBlockedMessage ---------------------------------------------------

const ctx = (overrides = {}) => ({ weeklyCap: 3, remainingThisWeek: 2, blockedCode: null, ...overrides });

test('formBlockedMessage: nothing blocks with listings left', () => {
  assert.equal(formBlockedMessage(ctx(), false), null);
  assert.equal(formBlockedMessage(ctx({ blockedCode: undefined }), false), null);
});

test('formBlockedMessage: out of listings blocks posting but not editing', () => {
  const out = ctx({ remainingThisWeek: 0 });
  assert.equal(formBlockedMessage(out, false), publishErrorMessage('weekly_cap_reached', out));
  assert.equal(formBlockedMessage(out, true), null);
});

test('formBlockedMessage: the server cap code blocks posting but not editing', () => {
  const capped = ctx({ remainingThisWeek: 0, blockedCode: 'weekly_cap_reached' });
  assert.equal(formBlockedMessage(capped, false), publishErrorMessage('weekly_cap_reached', capped));
  assert.equal(formBlockedMessage(capped, true), null);
});

test('formBlockedMessage: a paused organizer (cap 0) is told posting is paused', () => {
  assert.equal(
    formBlockedMessage(ctx({ weeklyCap: 0, remainingThisWeek: 0 }), false),
    'Posting is paused for your organization right now.',
  );
});

test('formBlockedMessage: access blocks stop posting and editing with their own message, not the cap text', () => {
  for (const code of ['posting_revoked', 'organizer_content_disabled', 'not_member']) {
    const blocked = ctx({ remainingThisWeek: 0, blockedCode: code });
    const expected = publishErrorMessage(code, blocked);
    assert.equal(formBlockedMessage(blocked, false), expected, code);
    assert.equal(formBlockedMessage(blocked, true), expected, code);
    assert.doesNotMatch(expected, /used all your listings/, code);
  }
});
