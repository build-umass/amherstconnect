import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  charCount,
  emptyDraft,
  fieldErrorsFromServer,
  formatLocalDate,
  formatLocalTime,
  isHttpsUrl,
  normalizeHttpsUrl,
  isRetryable,
  parseLocalDate,
  parseLocalTime,
  pickVenue,
  pickedToLocal,
  pickerValue,
  prepareListing,
  publishErrorMessage,
  remainingText,
  requestKeyFromBytes,
  setLocationText,
  switchListingType,
  todayIn,
  toggleCategory,
  validateListing,
  venueQuery,
  wallClockAt,
  zonedToUtc,
} from '../src/services/listingForm.ts';
import { LISTING_ERROR_CODES } from '../src/types/listing.ts';

const NY = 'America/New_York';
// Fri Nov 20 2026, 10:00 AM in New York.
const now = new Date('2026-11-20T15:00:00Z');
const ids = { organizerId: 'org-1', requestKey: 'key-1' };
const TALKS = 'f444f2aa-461f-4e0b-8c6f-6395ee98993b';
const ARTS = 'd0000000-0000-4000-8000-000000000002';

const eventDraft = (overrides = {}) => ({
  ...emptyDraft('event'),
  title: 'Author reading and book signing',
  description: 'Meet a local author and get your copy signed.',
  locationText: '1 Main St, Amherst',
  categoryIds: [TALKS],
  startDate: '2026-12-05',
  startTime: '18:00',
  ...overrides,
});

const dealDraft = (overrides = {}) => ({
  ...emptyDraft('deal'),
  title: '10% off all paperbacks',
  description: 'Show your student ID at the register.',
  locationText: '1 Main St, Amherst',
  categoryIds: [ARTS],
  validFromDate: '2026-11-20',
  validUntilDate: '2026-12-15',
  terms: '10% off one purchase per customer.',
  ...overrides,
});

// --- Time zone ------------------------------------------------------------

test('zonedToUtc reads wall-clock input as New York time in winter and summer', () => {
  assert.equal(zonedToUtc('2026-11-14', '18:00', NY).toISOString(), '2026-11-14T23:00:00.000Z');
  assert.equal(zonedToUtc('2026-07-04', '12:00', NY).toISOString(), '2026-07-04T16:00:00.000Z');
  assert.equal(zonedToUtc('2026-11-15', '00:00', NY).toISOString(), '2026-11-15T05:00:00.000Z');
});

test('zonedToUtc rejects a time skipped by spring-forward and bad input', () => {
  assert.equal(zonedToUtc('2026-03-08', '02:30', NY), null);
  assert.equal(zonedToUtc('2026-02-30', '12:00', NY), null);
  assert.equal(zonedToUtc('2026-11-14', '24:00', NY), null);
  assert.equal(zonedToUtc('11/14/2026', '18:00', NY), null);
});

test('zonedToUtc resolves a repeated fall-back time to the first one', () => {
  assert.equal(zonedToUtc('2026-11-01', '01:30', NY).toISOString(), '2026-11-01T05:30:00.000Z');
  assert.equal(zonedToUtc('2026-03-08', '03:00', NY).toISOString(), '2026-03-08T07:00:00.000Z');
});

test('wallClockAt and todayIn use the New York date, not UTC', () => {
  assert.deepEqual(wallClockAt(Date.parse('2026-11-21T03:00:00Z'), NY), { date: '2026-11-20', time: '22:00', second: 0 });
  assert.equal(todayIn(NY, new Date('2026-11-21T04:59:00Z')), '2026-11-20');
  assert.equal(todayIn(NY, new Date('2026-11-21T05:00:00Z')), '2026-11-21');
});

// --- Shared fields --------------------------------------------------------

test('a valid event becomes a publishEvent input', () => {
  const result = prepareListing(eventDraft({ categoryIds: [TALKS, ARTS], listingUrl: ' https://example.com ' }), ids, now);
  assert.equal(result.ok, true);
  assert.deepEqual(result.submission, {
    type: 'event',
    input: {
      organizerId: 'org-1',
      requestKey: 'key-1',
      title: 'Author reading and book signing',
      description: 'Meet a local author and get your copy signed.',
      listingUrl: 'https://example.com/',
      location: { venueId: null, streetAddress: '1 Main St, Amherst' },
      categoryIds: [TALKS, ARTS],
      startsAt: '2026-12-05T23:00:00.000Z',
      endsAt: null,
      timezone: NY,
    },
  });
});

test('title is required and 1 to 120 characters after trimming', () => {
  assert.equal(validateListing(eventDraft({ title: '   ' }), now).title, 'Add a title.');
  assert.equal(validateListing(eventDraft({ title: 'a'.repeat(120) }), now).title, undefined);
  assert.match(validateListing(eventDraft({ title: 'a'.repeat(121) }), now).title, /120/);
  // Emoji count as one character each, like Postgres char_length.
  assert.equal(charCount('🎉'.repeat(120)), 120);
  assert.equal(validateListing(eventDraft({ title: '🎉'.repeat(120) }), now).title, undefined);
});

test('description is required, up to 1,000 characters', () => {
  assert.equal(validateListing(dealDraft({ description: '' }), now).description, 'Add a description.');
  assert.equal(validateListing(dealDraft({ description: 'x'.repeat(1000) }), now).description, undefined);
  assert.match(validateListing(dealDraft({ description: 'x'.repeat(1001) }), now).description, /1,000/);
});

test('official link is optional and https only', () => {
  assert.equal(validateListing(eventDraft({ listingUrl: '' }), now).listingUrl, undefined);
  for (const ok of ['https://example.com', 'https://www.example.com/events?id=1', 'https://sub.example.org:8443/a#b']) {
    assert.equal(isHttpsUrl(ok), true, ok);
  }
  for (const bad of ['http://example.com', 'example.com', 'https://', 'https://localhost', 'https://exa mple.com', 'javascript:alert(1)']) {
    assert.equal(isHttpsUrl(bad), false, bad);
    assert.ok(validateListing(eventDraft({ listingUrl: bad }), now).listingUrl, bad);
  }
});

test('venue or address is required; a picked venue sends venueId only', () => {
  assert.equal(validateListing(eventDraft({ locationText: '  ' }), now).location, 'Add a venue or address.');
  const picked = pickVenue(eventDraft(), { id: 'venue-1', name: 'Jones Library' });
  const result = prepareListing(picked, ids, now);
  assert.deepEqual(result.submission.input.location, { venueId: 'venue-1', streetAddress: null });
  // Typing again drops the venue, so the text is sent as an address.
  const typed = setLocationText(picked, 'Jones Library side door');
  assert.equal(typed.venueId, null);
  assert.deepEqual(prepareListing(typed, ids, now).submission.input.location, {
    venueId: null,
    streetAddress: 'Jones Library side door',
  });
});

test('venue suggestions show only while typing an unpicked venue', () => {
  assert.equal(venueQuery({ locationText: '  ', venueId: null }), null);
  assert.equal(venueQuery({ locationText: ' jones ', venueId: null }), 'jones');
  assert.equal(venueQuery({ locationText: 'Jones Library', venueId: 'venue-1' }), null);
});

test('events need at least one category; deals need one', () => {
  assert.equal(validateListing(eventDraft({ categoryIds: [] }), now).categoryIds, 'Choose at least one category.');
  assert.equal(validateListing(dealDraft({ categoryIds: [] }), now).categoryIds, 'Choose a category.');
});

test('toggleCategory adds and removes for events, replaces for deals', () => {
  let d = toggleCategory(eventDraft({ categoryIds: [] }), TALKS);
  d = toggleCategory(d, ARTS);
  assert.deepEqual(d.categoryIds, [TALKS, ARTS]);
  assert.deepEqual(toggleCategory(d, TALKS).categoryIds, [ARTS]);
  assert.deepEqual(toggleCategory(dealDraft({ categoryIds: [TALKS] }), ARTS).categoryIds, [ARTS]);
});

test('switching type keeps shared fields; a deal keeps only the first category', () => {
  const event = eventDraft({ categoryIds: [TALKS, ARTS], listingUrl: 'https://example.com' });
  const deal = switchListingType(event, 'deal');
  assert.equal(deal.type, 'deal');
  assert.equal(deal.title, event.title);
  assert.equal(deal.description, event.description);
  assert.equal(deal.locationText, event.locationText);
  assert.equal(deal.listingUrl, event.listingUrl);
  assert.deepEqual(deal.categoryIds, [TALKS]);
  assert.equal(switchListingType(deal, 'deal'), deal);
});

// --- Event times ----------------------------------------------------------

test('event start date and time are both required', () => {
  assert.equal(validateListing(eventDraft({ startDate: null }), now).startsAt, 'Choose a start date and time.');
  assert.equal(validateListing(eventDraft({ startTime: null }), now).startsAt, 'Choose a start date and time.');
});

test('event start must be in the future', () => {
  assert.match(validateListing(eventDraft({ startDate: '2026-11-20', startTime: '10:00' }), now).startsAt, /passed/);
  assert.equal(validateListing(eventDraft({ startDate: '2026-11-20', startTime: '10:01' }), now).startsAt, undefined);
});

test('event start on a skipped DST time is rejected', () => {
  const later = new Date('2026-01-01T00:00:00Z');
  assert.match(validateListing(eventDraft({ startDate: '2027-03-14', startTime: '02:30' }), later).startsAt, /clocks change/);
});

test('event end is optional, needs date and time together, and must be after start', () => {
  assert.equal(validateListing(eventDraft(), now).endsAt, undefined);
  assert.match(validateListing(eventDraft({ endDate: '2026-12-05' }), now).endsAt, /both/);
  assert.match(validateListing(eventDraft({ endTime: '20:00' }), now).endsAt, /both/);
  assert.match(validateListing(eventDraft({ endDate: '2026-12-05', endTime: '18:00' }), now).endsAt, /after the start/);
  const ok = prepareListing(eventDraft({ endDate: '2026-12-05', endTime: '20:00' }), ids, now);
  assert.equal(ok.submission.input.endsAt, '2026-12-06T01:00:00.000Z');
});

// --- Editing an event (currentStartsAt) -----------------------------------

test('an edit may keep a past start, but a plain publish may not', () => {
  // 14:00Z, before `now`; a started event needs a future end.
  const past = eventDraft({ startDate: '2026-11-20', startTime: '09:00', endDate: '2026-11-20', endTime: '12:00' });
  assert.match(validateListing(past, now).startsAt, /passed/);
  const kept = prepareListing(past, ids, now, { currentStartsAt: '2026-11-20T14:00:00Z' });
  assert.equal(kept.ok, true);
  assert.equal(kept.submission.input.startsAt, '2026-11-20T14:00:00.000Z');
});

test('an edit with an unchanged future start, or a new future start, still passes before the event starts', () => {
  const future = { currentStartsAt: '2026-12-05T23:00:00.000Z' };
  assert.equal(prepareListing(eventDraft(), ids, now, future).ok, true);
  assert.equal(prepareListing(eventDraft({ startDate: '2026-12-06' }), ids, now, future).ok, true);
  const earlier = prepareListing(eventDraft({ startDate: '2026-11-19' }), ids, now, future);
  assert.match(earlier.errors.startsAt, /passed/);
});

test('an unchanged start keeps its stored seconds and milliseconds', () => {
  // The form shows 09:00 for a stored 14:00:37.123Z; leaving it alone must
  // send the stored instant back, or the server sees a moved start.
  const running = { currentStartsAt: '2026-11-20T14:00:37.123Z' };
  const base = { startDate: '2026-11-20', startTime: '09:00', endDate: '2026-11-20', endTime: '12:00' };
  const kept = prepareListing(eventDraft(base), ids, now, running);
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.equal(kept.submission.input.startsAt, '2026-11-20T14:00:37.123Z');
  // A different minute is still a move.
  const moved = prepareListing(eventDraft({ ...base, startTime: '09:01' }), ids, now, running);
  assert.equal(moved.errors.startsAt, "This event has started, so its start time can't change.");
  // Before the start, an unchanged start is sent back exactly as well.
  const upcoming = prepareListing(eventDraft(), ids, now, { currentStartsAt: '2026-12-05T23:00:05.500Z' });
  assert.equal(upcoming.submission.input.startsAt, '2026-12-05T23:00:05.500Z');
});

test('validateListing takes the same edit option as prepareListing', () => {
  const running = { currentStartsAt: '2026-11-20T14:00:00.000Z' };
  const draft = eventDraft({ startDate: '2026-11-20', startTime: '09:00', endDate: '2026-11-20', endTime: '12:00' });
  assert.match(validateListing(draft, now).startsAt, /passed/);
  assert.equal(validateListing(draft, now, running).startsAt, undefined);
  assert.deepEqual(validateListing(draft, now, running), {});
  const moved = validateListing(eventDraft({ startDate: '2026-12-05' }), now, running);
  assert.equal(moved.startsAt, "This event has started, so its start time can't change.");
});

test('a running event cannot change its start and needs a future end', () => {
  const running = { currentStartsAt: '2026-11-20T14:00:00.000Z' };
  const moved = prepareListing(eventDraft({ startDate: '2026-12-05' }), ids, now, running);
  assert.equal(moved.errors.startsAt, "This event has started, so its start time can't change.");
  const movedEarlier = prepareListing(eventDraft({ startDate: '2026-11-19' }), ids, now, running);
  assert.equal(movedEarlier.errors.startsAt, "This event has started, so its start time can't change.");

  const base = { startDate: '2026-11-20', startTime: '09:00' };
  const pastEnd = prepareListing(eventDraft({ ...base, endDate: '2026-11-20', endTime: '09:30' }), ids, now, running);
  assert.equal(pastEnd.errors.endsAt, 'The end must be in the future.');
  assert.equal(pastEnd.errors.startsAt, undefined);
  const noEnd = prepareListing(eventDraft(base), ids, now, running);
  assert.equal(noEnd.errors.endsAt, 'An event that has started needs an end time in the future.');
  assert.equal(noEnd.errors.startsAt, undefined);
  assert.equal(
    validateListing(eventDraft(base), now, running).endsAt,
    'An event that has started needs an end time in the future.',
  );
  // Before the start, or when publishing, the end stays optional.
  const upcoming = { currentStartsAt: '2026-12-05T23:00:00.000Z' };
  assert.equal(prepareListing(eventDraft(), ids, now, upcoming).ok, true);
  const futureEnd = prepareListing(eventDraft({ ...base, endDate: '2026-11-20', endTime: '12:00' }), ids, now, running);
  assert.equal(futureEnd.ok, true);
  assert.equal(futureEnd.submission.input.endsAt, '2026-11-20T17:00:00.000Z');
  assert.equal(prepareListing(eventDraft(base), ids, now, running).ok, false);
  // End before start still reports the start rule first.
  const beforeStart = prepareListing(eventDraft({ ...base, endDate: '2026-11-20', endTime: '08:00' }), ids, now, running);
  assert.equal(beforeStart.errors.endsAt, 'The end must be after the start.');
  // Without the option, the end of a new event is not checked against now.
  assert.equal(prepareListing(eventDraft({ endDate: '2026-12-05', endTime: '20:00' }), ids, now).ok, true);
});

// --- Deal dates -----------------------------------------------------------

test('a valid deal with dates only runs from midnight to 11:59 PM New York time', () => {
  const result = prepareListing(dealDraft({ eligibilityNote: '  ' }), ids, now);
  assert.equal(result.ok, true);
  assert.deepEqual(result.submission, {
    type: 'deal',
    input: {
      organizerId: 'org-1',
      requestKey: 'key-1',
      title: '10% off all paperbacks',
      description: 'Show your student ID at the register.',
      listingUrl: null,
      location: { venueId: null, streetAddress: '1 Main St, Amherst' },
      categoryId: ARTS,
      validFrom: '2026-11-20T05:00:00.000Z',
      validUntil: '2026-12-16T04:59:00.000Z',
      terms: '10% off one purchase per customer.',
      eligibilityNote: null,
    },
  });
});

test('deal times are used when given', () => {
  const result = prepareListing(
    dealDraft({ validFromTime: '12:00', validUntilTime: '17:30', eligibilityNote: 'Students with a valid ID' }),
    ids,
    now,
  );
  assert.equal(result.submission.input.validFrom, '2026-11-20T17:00:00.000Z');
  assert.equal(result.submission.input.validUntil, '2026-12-15T22:30:00.000Z');
  assert.equal(result.submission.input.eligibilityNote, 'Students with a valid ID');
});

test('deal dates are required and the start is today or later', () => {
  const errors = validateListing(dealDraft({ validFromDate: null, validUntilDate: null }), now);
  assert.equal(errors.validFrom, 'Choose a start date.');
  assert.equal(errors.validUntil, 'Choose an end date.');
  assert.equal(validateListing(dealDraft({ validFromDate: '2026-11-19' }), now).validFrom, "The deal can't start before today.");
  // Today is fine even though midnight has passed.
  assert.equal(validateListing(dealDraft({ validFromDate: '2026-11-20' }), now).validFrom, undefined);
});

test('deal end must be after the start and in the future', () => {
  assert.match(validateListing(dealDraft({ validUntilDate: '2026-11-20', validUntilTime: '00:00' }), now).validUntil, /after the start/);
  assert.match(validateListing(dealDraft({ validUntilDate: '2026-11-20', validUntilTime: '09:00' }), now).validUntil, /passed/);
  // Same day, no end time: lasts until 11:59 PM.
  assert.equal(validateListing(dealDraft({ validUntilDate: '2026-11-20' }), now).validUntil, undefined);
});

// --- Editing a deal (currentStartsAt is the stored validFrom) -------------

test('a running deal can be edited with its start left as it is', () => {
  // Started yesterday (00:00 New York), still running.
  const running = { currentStartsAt: '2026-11-19T05:00:00.000Z' };
  const draft = dealDraft({ validFromDate: '2026-11-19', title: 'Renamed deal' });
  assert.equal(validateListing(draft, now).validFrom, "The deal can't start before today.");
  const kept = prepareListing(draft, ids, now, running);
  assert.equal(kept.ok, true, JSON.stringify(kept.errors));
  assert.equal(kept.submission.input.validFrom, '2026-11-19T05:00:00.000Z');
  assert.equal(kept.submission.input.title, 'Renamed deal');
  // The end still has to be in the future.
  const ended = prepareListing(dealDraft({ validFromDate: '2026-11-19', validUntilDate: '2026-11-20', validUntilTime: '09:00' }), ids, now, running);
  assert.match(ended.errors.validUntil, /passed/);
  assert.equal(ended.errors.validFrom, undefined);
});

test('an unchanged deal start keeps its stored seconds', () => {
  const running = { currentStartsAt: '2026-11-19T05:00:12.345Z' };
  const kept = prepareListing(dealDraft({ validFromDate: '2026-11-19' }), ids, now, running);
  assert.equal(kept.ok, true, JSON.stringify(kept.errors));
  assert.equal(kept.submission.input.validFrom, '2026-11-19T05:00:12.345Z');
});

test('a deal that has started cannot move its start', () => {
  // Started this morning at 08:00 New York.
  const running = { currentStartsAt: '2026-11-20T13:00:00.000Z' };
  const lockedMessage = "This deal has started, so its start date can't change.";
  const moved = prepareListing(dealDraft({ validFromDate: '2026-11-20', validFromTime: '09:00' }), ids, now, running);
  assert.equal(moved.errors.validFrom, lockedMessage);
  const later = prepareListing(dealDraft({ validFromDate: '2026-11-25' }), ids, now, running);
  assert.equal(later.errors.validFrom, lockedMessage);
  const earlier = prepareListing(dealDraft({ validFromDate: '2026-11-19' }), ids, now, running);
  assert.equal(earlier.errors.validFrom, lockedMessage);
  const unchanged = prepareListing(dealDraft({ validFromDate: '2026-11-20', validFromTime: '08:00' }), ids, now, running);
  assert.equal(unchanged.ok, true, JSON.stringify(unchanged.errors));
});

test('a deal that has not started follows the normal start rule when edited', () => {
  const future = { currentStartsAt: '2026-11-25T05:00:00.000Z' };
  assert.equal(prepareListing(dealDraft({ validFromDate: '2026-11-25' }), ids, now, future).ok, true);
  assert.equal(prepareListing(dealDraft({ validFromDate: '2026-11-22' }), ids, now, future).ok, true);
  assert.equal(
    prepareListing(dealDraft({ validFromDate: '2026-11-19' }), ids, now, future).errors.validFrom,
    "The deal can't start before today.",
  );
});

test('without currentStartsAt a deal keeps the plain publish rule', () => {
  assert.equal(validateListing(dealDraft({ validFromDate: '2026-11-19' }), now).validFrom, "The deal can't start before today.");
  assert.equal(prepareListing(dealDraft({ validFromDate: '2026-11-19' }), ids, now, {}).errors.validFrom, "The deal can't start before today.");
  assert.equal(prepareListing(dealDraft({ validFromDate: '2026-11-19' }), ids, now, { currentStartsAt: 'not a date' }).errors.validFrom,
    "The deal can't start before today.");
});

test('deal terms are required; eligibility note is optional', () => {
  assert.equal(validateListing(dealDraft({ terms: ' ' }), now).terms, 'Add the deal terms.');
  assert.equal(validateListing(dealDraft({ eligibilityNote: '' }), now).eligibilityNote, undefined);
});

test('event-only fields are ignored on deals and deal-only fields on events', () => {
  assert.deepEqual(validateListing(dealDraft({ startDate: null, startTime: null }), now), {});
  assert.deepEqual(validateListing(eventDraft({ terms: '' }), now), {});
});

// --- Publishing -----------------------------------------------------------

test('requestKeyFromBytes makes a v4 UUID', () => {
  const key = requestKeyFromBytes(new Uint8Array(16).fill(0xff));
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.throws(() => requestKeyFromBytes(new Uint8Array(4)));
});

test('server field errors map to form fields', () => {
  assert.deepEqual(fieldErrorsFromServer({ categoryId: 'Bad category', streetAddress: 'Bad address', unknown: 'x' }), {
    categoryIds: 'Bad category',
    location: 'Bad address',
  });
  assert.deepEqual(fieldErrorsFromServer(undefined), {});
});

test('every error code has a user-facing message', () => {
  for (const code of LISTING_ERROR_CODES) {
    assert.ok(publishErrorMessage(code, { weeklyCap: 3 }).length > 10, code);
  }
  assert.match(publishErrorMessage('weekly_cap_reached', { weeklyCap: 0 }), /paused/);
  assert.equal(publishErrorMessage('not_found', null), "We couldn't find that listing. It may have been removed.");
  assert.equal(publishErrorMessage('not_editable', null), "This listing can't be changed anymore.");
});

test('remainingText shows the weekly allowance', () => {
  assert.equal(remainingText({ weeklyCap: 3, remainingThisWeek: 2 }), '2 of 3 listings left this week.');
  assert.equal(remainingText({ weeklyCap: 1, remainingThisWeek: 0 }), '0 of 1 listing left this week.');
  assert.equal(remainingText({ weeklyCap: 0, remainingThisWeek: 0 }), 'Posting is paused for your organization.');
});

// --- More edge cases -------------------------------------------------------

test('parseLocalDate and parseLocalTime reject impossible values', () => {
  assert.deepEqual(parseLocalDate('2028-02-29'), { year: 2028, month: 2, day: 29 });
  assert.equal(parseLocalDate('2026-02-29'), null);
  assert.equal(parseLocalDate('2026-13-01'), null);
  assert.equal(parseLocalDate(''), null);
  assert.deepEqual(parseLocalTime('23:59'), { hour: 23, minute: 59 });
  assert.equal(parseLocalTime('7:00'), null);
  assert.equal(parseLocalTime('12:60'), null);
});

test('picked dates and times display like the mockup', () => {
  assert.equal(formatLocalDate('2026-11-14'), 'Nov 14, 2026');
  assert.equal(formatLocalTime('18:00'), '6:00 PM');
  assert.equal(formatLocalTime('00:05'), '12:05 AM');
  assert.equal(formatLocalTime('12:00'), '12:00 PM');
});

test('picker values are New York instants', () => {
  assert.equal(pickerValue('2026-11-14', '18:30', now).toISOString(), '2026-11-14T23:30:00.000Z');
  assert.deepEqual(pickedToLocal(new Date('2026-11-14T23:30:00Z')), { date: '2026-11-14', time: '18:30' });
  // Missing parts: today in New York, noon.
  assert.deepEqual(pickedToLocal(pickerValue(null, '07:45', now)), { date: '2026-11-20', time: '07:45' });
  assert.deepEqual(pickedToLocal(pickerValue('2026-03-03', null, now)), { date: '2026-03-03', time: '12:00' });
  // A time New York skips falls back to noon that day.
  assert.deepEqual(pickedToLocal(pickerValue('2026-03-08', '02:30', now)), { date: '2026-03-08', time: '12:00' });
});

test('picked times never shift on a phone in another time zone', () => {
  const original = process.env.TZ;
  // Each zone changes its clocks on a date New York doesn't, which used to shift the picked hour.
  const cases = [
    ['Europe/London', '2026-03-29', '01:30'],
    ['Australia/Sydney', '2026-10-04', '02:30'],
    ['America/Los_Angeles', '2026-11-01', '01:30'],
    ['Asia/Kolkata', '2026-11-14', '18:00'],
  ];
  try {
    for (const [zone, date, time] of cases) {
      process.env.TZ = zone;
      assert.deepEqual(pickedToLocal(pickerValue(date, time, now)), { date, time }, zone);
    }
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test('wallClockAt follows New York across both DST changes', () => {
  assert.equal(wallClockAt(Date.parse('2026-03-08T06:59:00Z'), NY).time, '01:59');
  assert.equal(wallClockAt(Date.parse('2026-03-08T07:00:00Z'), NY).time, '03:00');
  assert.equal(wallClockAt(Date.parse('2026-11-01T05:59:00Z'), NY).time, '01:59');
  assert.equal(wallClockAt(Date.parse('2026-11-01T06:00:00Z'), NY).time, '01:00');
});

test('an empty form reports every required field at once', () => {
  assert.deepEqual(Object.keys(validateListing(emptyDraft('event'), now)).sort(), [
    'categoryIds',
    'description',
    'location',
    'startsAt',
    'title',
  ]);
  assert.deepEqual(Object.keys(validateListing(emptyDraft('deal'), now)).sort(), [
    'categoryIds',
    'description',
    'location',
    'terms',
    'title',
    'validFrom',
    'validUntil',
  ]);
});

test('submitted text is trimmed and categories are copied', () => {
  const categoryIds = [TALKS];
  const result = prepareListing(
    eventDraft({ title: '  Jazz night ', description: '\nLive trio.\n', locationText: '  1 Main St ', categoryIds }),
    ids,
    now,
  );
  const { input } = result.submission;
  assert.equal(input.title, 'Jazz night');
  assert.equal(input.description, 'Live trio.');
  assert.equal(input.location.streetAddress, '1 Main St');
  assert.notEqual(input.categoryIds, categoryIds);
  const deal = prepareListing(dealDraft({ terms: '  One per customer. ' }), ids, now);
  assert.equal(deal.submission.input.terms, 'One per customer.');
});

test('title and description limits apply after trimming', () => {
  assert.equal(validateListing(eventDraft({ title: `  ${'a'.repeat(120)}  ` }), now).title, undefined);
  assert.equal(validateListing(eventDraft({ description: ` ${'x'.repeat(1000)} ` }), now).description, undefined);
});

test('links are case-insensitive and capped at 2,048 characters', () => {
  assert.equal(isHttpsUrl('HTTPS://EXAMPLE.COM'), true);
  assert.equal(isHttpsUrl(`https://example.com/${'a'.repeat(2028)}`), true);
  assert.equal(isHttpsUrl(`https://example.com/${'a'.repeat(2029)}`), false);
  assert.equal(isHttpsUrl('https://user@example.com'), false);
});

test('links are normalized with the URL parser before they are sent', () => {
  const sent = (listingUrl) => prepareListing(eventDraft({ categoryIds: [TALKS], listingUrl }), ids, now).submission?.input.listingUrl;
  // International domains become punycode, which is all the server accepts.
  assert.equal(sent('https://例え.jp'), 'https://xn--r8jz45g.jp/');
  assert.equal(sent('https://münchen.example.de/a'), 'https://xn--mnchen-3ya.example.de/a');
  assert.equal(sent('https://Example.com/path?q=1'), 'https://example.com/path?q=1');
  assert.equal(sent('  HTTPS://Example.COM:8443/x#top '), 'https://example.com:8443/x#top');
  assert.equal(sent(''), null);
  assert.equal(normalizeHttpsUrl('http://example.com'), null);
  // The normalized link is held to the same 2,048 limit.
  const longPath = 'a'.repeat(2048 - 'https://example.com/'.length);
  assert.equal(normalizeHttpsUrl(`https://example.com/${longPath}`)?.length, 2048);
  const result = prepareListing(eventDraft({ categoryIds: [TALKS], listingUrl: `https://example.com/${longPath}a` }), ids, now);
  assert.equal(result.ok, false);
  assert.ok(result.errors.listingUrl);
  // The limit applies to the punycode form, which is longer than what was typed.
  const idnPath = 'a'.repeat(2048 - 'https://xn--r8jz45g.jp/'.length);
  assert.equal(sent(`https://例え.jp/${idnPath}`), `https://xn--r8jz45g.jp/${idnPath}`);
  assert.ok(prepareListing(eventDraft({ categoryIds: [TALKS], listingUrl: `https://例え.jp/${idnPath}a` }), ids, now).errors.listingUrl);
});

test('malformed links are rejected by the URL parser', () => {
  for (const bad of [
    'https://example.com:abc',
    'https://example.com:99999',
    'https:example.com',
    'https:/example.com',
    'https://.example.com',
    'https://example.com./a',
    'https://user:pass@example.com',
    'https://example.com/a b',
    'https://exa[mple.com',
  ]) {
    assert.equal(isHttpsUrl(bad), false, bad);
  }
  for (const ok of ['https://example.com:443/a', 'https://example.com:8080', 'https://my-site.co.uk/path?q=a%20b']) {
    assert.equal(isHttpsUrl(ok), true, ok);
  }
});

test('a multi-day event across the fall-back change keeps both offsets', () => {
  const result = prepareListing(
    eventDraft({ startDate: '2026-10-31', startTime: '20:00', endDate: '2026-11-01', endTime: '10:00' }),
    ids,
    new Date('2026-10-01T12:00:00Z'),
  );
  assert.equal(result.submission.input.startsAt, '2026-11-01T00:00:00.000Z'); // EDT
  assert.equal(result.submission.input.endsAt, '2026-11-01T15:00:00.000Z'); // EST
});

test('event end on a skipped DST time is rejected', () => {
  const later = new Date('2027-01-01T00:00:00Z');
  const errors = validateListing(
    eventDraft({ startDate: '2027-03-13', startTime: '20:00', endDate: '2027-03-14', endTime: '02:15' }),
    later,
  );
  assert.match(errors.endsAt, /clocks change/);
});

test('a one-day deal runs all day today', () => {
  const result = prepareListing(dealDraft({ validFromDate: '2026-11-20', validUntilDate: '2026-11-20' }), ids, now);
  assert.equal(result.ok, true);
  assert.equal(result.submission.input.validFrom, '2026-11-20T05:00:00.000Z');
  assert.equal(result.submission.input.validUntil, '2026-11-21T04:59:00.000Z');
});

test('a deal can start earlier today; only the date must not be past', () => {
  assert.equal(validateListing(dealDraft({ validFromDate: '2026-11-20', validFromTime: '08:00' }), now).validFrom, undefined);
});

test('deal times on a skipped DST time are rejected', () => {
  const later = new Date('2027-01-01T00:00:00Z');
  const errors = validateListing(
    dealDraft({ validFromDate: '2027-03-14', validFromTime: '02:30', validUntilDate: '2027-03-15', validUntilTime: '02:30' }),
    later,
  );
  assert.match(errors.validFrom, /clocks change/);
  assert.equal(errors.validUntil, undefined);
  const untilErrors = validateListing(
    dealDraft({ validFromDate: '2027-03-13', validUntilDate: '2027-03-14', validUntilTime: '02:30' }),
    later,
  );
  assert.match(untilErrors.validUntil, /clocks change/);
});

test('switching back from deal to event keeps event times and the one category', () => {
  const event = eventDraft({ categoryIds: [TALKS, ARTS], endDate: '2026-12-05', endTime: '20:00' });
  const back = switchListingType(switchListingType(event, 'deal'), 'event');
  assert.deepEqual(back.categoryIds, [TALKS]);
  assert.equal(back.startTime, '18:00');
  assert.equal(back.endTime, '20:00');
});

test('only network and unknown failures are retryable', () => {
  for (const code of LISTING_ERROR_CODES) {
    assert.equal(isRetryable({ ok: false, code, message: '' }), code === 'network' || code === 'unknown', code);
  }
  assert.equal(isRetryable({ ok: true, listingId: 'x', remainingThisWeek: 1 }), false);
});

test('requestKeyFromBytes is deterministic and sets the version bits', () => {
  const bytes = Uint8Array.from({ length: 16 }, (_, i) => i);
  assert.equal(requestKeyFromBytes(bytes), '00010203-0405-4607-8809-0a0b0c0d0e0f');
  assert.notEqual(requestKeyFromBytes(bytes), requestKeyFromBytes(new Uint8Array(16)));
});

test('server field errors: first message per field wins, blanks are ignored', () => {
  assert.deepEqual(fieldErrorsFromServer({ venueId: 'Unknown venue', streetAddress: 'Too long', title: '' }), {
    location: 'Unknown venue',
  });
});
