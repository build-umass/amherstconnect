import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HIDDEN_LABEL,
  LISTING_STATUS_LABELS,
  REVOKED_LISTINGS_NOTICE,
  listingWhenText,
  summarizeListing,
  withdrawConfirmText,
} from '../src/services/myListings.ts';

const listing = (overrides = {}) => ({
  listingType: 'event',
  listingId: '11111111-2222-4333-8444-555555555555',
  status: 'live',
  title: 'Poetry night',
  description: 'Open mic.',
  listingUrl: null,
  categoryIds: ['d0000000-0000-4000-8000-000000000002'],
  startsAt: '2026-12-05T23:00:00.000Z',
  endsAt: null,
  location: { venueId: 'c0000000-0000-4000-8000-000000000006', venueName: 'Jones Library', streetAddress: null },
  publishedAt: '2026-11-30T15:00:00.000Z',
  updatedAt: '2026-11-30T15:00:00.000Z',
  statusChangedAt: null,
  removalReason: null,
  canEdit: true,
  canWithdraw: true,
  saveCount: 0,
  ...overrides,
});

const deal = (overrides = {}) =>
  listing({
    listingType: 'deal',
    title: '10% off books',
    startsAt: '2026-12-08T05:00:00.000Z',
    endsAt: '2026-12-13T04:59:00.000Z',
    validFrom: '2026-12-08T05:00:00.000Z',
    validUntil: '2026-12-13T04:59:00.000Z',
    location: { venueId: null, venueName: null, streetAddress: '43 Amity St' },
    ...overrides,
  });

test('every status has a label', () => {
  assert.deepEqual(LISTING_STATUS_LABELS, { live: 'Live', withdrawn: 'Withdrawn', removed: 'Removed', expired: 'Expired' });
});

test('listingWhenText: event start in New York time', () => {
  assert.equal(listingWhenText(listing()), 'Starts Dec 5, 6:00 PM');
  assert.equal(listingWhenText(listing({ startsAt: '2026-07-04T22:00:00.000Z' })), 'Starts Jul 4, 6:00 PM');
});

test('listingWhenText: deal validity as New York dates', () => {
  // 04:59 UTC on the 13th is 11:59 PM on the 12th in New York.
  assert.equal(listingWhenText(deal()), 'Valid Dec 8 – Dec 12');
});

test('listingWhenText: a one-day deal shows one date', () => {
  assert.equal(listingWhenText(deal({ validUntil: '2026-12-09T04:59:00.000Z' })), 'Valid Dec 8');
});

test('listingWhenText: a deal without deal-only fields falls back to startsAt/endsAt', () => {
  const d = deal();
  delete d.validFrom;
  delete d.validUntil;
  assert.equal(listingWhenText(d), 'Valid Dec 8 – Dec 12');
});

test('listingWhenText: bad timestamps give empty text', () => {
  assert.equal(listingWhenText(listing({ startsAt: 'nope' })), '');
  assert.equal(listingWhenText(deal({ validFrom: 'nope', startsAt: 'nope' })), '');
});

test('summarizeListing: live event at a venue', () => {
  assert.deepEqual(summarizeListing(listing()), {
    badge: 'Event · Live',
    when: 'Starts Dec 5, 6:00 PM',
    place: 'Jones Library',
    saves: '',
    removal: null,
  });
});

test('summarizeListing: deal at a street address, with saves', () => {
  const s = summarizeListing(deal({ saveCount: 3 }));
  assert.equal(s.badge, 'Deal · Live');
  assert.equal(s.place, '43 Amity St');
  assert.equal(s.saves, '3 saves');
});

test('summarizeListing: one save is singular', () => {
  assert.equal(summarizeListing(listing({ saveCount: 1 })).saves, '1 save');
});

test('summarizeListing: no venue or address gives empty place', () => {
  assert.equal(
    summarizeListing(listing({ location: { venueId: null, venueName: null, streetAddress: null } })).place,
    '',
  );
});

test('summarizeListing: other statuses', () => {
  assert.equal(summarizeListing(listing({ status: 'withdrawn' })).badge, 'Event · Withdrawn');
  assert.equal(summarizeListing(listing({ status: 'expired' })).badge, 'Event · Expired');
  assert.equal(summarizeListing(listing({ status: 'withdrawn' })).removal, null);
});

test('summarizeListing: a removed listing shows the reviewer reason', () => {
  assert.equal(
    summarizeListing(listing({ status: 'removed', removalReason: 'Spam' })).removal,
    'Removed by a reviewer: Spam',
  );
  assert.equal(summarizeListing(listing({ status: 'removed' })).removal, 'Removed by a reviewer.');
});

test('summarizeListing: hidden marks live listings of a revoked organizer as Hidden', () => {
  assert.equal(HIDDEN_LABEL, 'Hidden');
  assert.equal(summarizeListing(listing(), { hidden: true }).badge, 'Event · Hidden');
  assert.equal(summarizeListing(deal(), { hidden: true }).badge, 'Deal · Hidden');
  assert.equal(summarizeListing(listing(), { hidden: false }).badge, 'Event · Live');
});

test('summarizeListing: hidden leaves ended, withdrawn and removed badges alone', () => {
  assert.equal(summarizeListing(listing({ status: 'expired' }), { hidden: true }).badge, 'Event · Expired');
  assert.equal(summarizeListing(listing({ status: 'withdrawn' }), { hidden: true }).badge, 'Event · Withdrawn');
  const removed = summarizeListing(listing({ status: 'removed', removalReason: 'Spam' }), { hidden: true });
  assert.equal(removed.badge, 'Event · Removed');
  assert.equal(removed.removal, 'Removed by a reviewer: Spam');
});

test('REVOKED_LISTINGS_NOTICE says students cannot see the listings and they cannot be changed', () => {
  assert.match(REVOKED_LISTINGS_NOTICE, /access was removed/);
  assert.match(REVOKED_LISTINGS_NOTICE, /students can't see these listings/);
  assert.match(REVOKED_LISTINGS_NOTICE, /can't change them/);
});

test('withdrawConfirmText names the listing and its type', () => {
  const text = withdrawConfirmText(listing());
  assert.match(text, /^Withdraw "Poetry night"\?/);
  assert.match(text, /this event anymore/);
  assert.match(text, /can't undo/);
  assert.match(withdrawConfirmText(deal()), /this deal anymore/);
});
