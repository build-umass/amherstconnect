import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import ts from 'typescript';
import { MAP_CATEGORY_SLUGS, categoryForSlug } from '../src/services/mapEvents.ts';

// Render the actual screen JSX with native primitives and the E02 hook stubbed.
// Repository, reducer, RLS and native/runtime coverage run separately.
let states, stateIndex, feed, query, navigation, saved;
const react = { ...React,
  useState: initial => {
    const index = stateIndex++;
    if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
    return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
  },
  useCallback: fn => fn,
  useEffect: () => {},
  useRef: initial => ({ current: initial }),
};
const native = Object.fromEntries(['View','Text','ScrollView','FlatList','TouchableOpacity','ActivityIndicator','Image'].map(n => [n,n]));
native.StyleSheet = { create: value => value };
native.Alert = { alert: () => {} };
const component = name => ({ __esModule: true, default: name });
function load(path, imports) {
  const js = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  new Function('require','module','exports',js)(name => {
    if (name === 'react') return react;
    assert.ok(name in imports, `Unexpected screen dependency: ${name}`);
    return imports[name];
  }, module, module.exports);
  return module.exports.default;
}
const auth = { user: { id: 'user-a' }, profile: { displayName: 'Local Reader', role: 'user', interests: ['Music'] } };
const Home = load('../src/screens/HomeScreen.tsx', {
  'react-native': native,
  '../../constants/typography': {
    fonts: { regular: 'OpenSans', semibold: 'OpenSans', bold: 'OpenSans', extrabold: 'OpenSans' },
    fontSizes: new Proxy({}, { get: (_, key) => Number(String(key).slice(1)) }),
  },
  '../constants/typography': {
    fonts: { regular: 'OpenSans', semibold: 'OpenSans', bold: 'OpenSans', extrabold: 'OpenSans' },
    fontSizes: new Proxy({}, { get: (_, key) => Number(String(key).slice(1)) }),
  },
  '../../components/AppText': { Text: 'Text', TextInput: 'TextInput' },
  '../components/AppText': { Text: 'Text', TextInput: 'TextInput' },
  'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
  '@react-navigation/native': { useNavigation: () => navigation },
  '../components/CategoryFilterBar': component('CategoryFilterBar'),
  '../components/EventCard': component('EventCard'),
  '../components/SearchBar': component('SearchBar'),
  '../contexts/AuthContext': { useAuth: () => auth },
  '../hooks/useEventFeed': { useEventFeed: options => { query = options; return feed; } },
  '../services/eventRepository': {},
  '../services/supabase': {},
  '../services/mapEvents': { MAP_CATEGORY_SLUGS, categoryForSlug },
});
const Profile = load('../src/screens/main/ProfileScreen.tsx', {
  '../../constants/typography': {
    fonts: {
      regular: 'OpenSans',
      semibold: 'OpenSans',
      bold: 'OpenSans',
      extrabold: 'OpenSans',
    },
    fontSizes: new Proxy({}, {
      get: (_, key) => Number(String(key).slice(1)),
    }),
  },
  '../../components/AppText': { Text: 'Text', TextInput: 'TextInput' },
  'react-native': native,
  '@react-native-vector-icons/lucide': {
    Lucide: props => React.createElement('Lucide', props),
  },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0 }) },
  '@react-navigation/native': { useNavigation: () => navigation, useFocusEffect: () => {} },
  '../../contexts/AuthContext': { useAuth: () => auth },
  '../../constants/features': { INTERESTS_ENABLED: false },
  '../../hooks/useBookmarks': { useSavedEvents: () => saved },
  '../../components/EventCard': component('EventCard'),
  '../../services/organizerApplications': {},
  '../../hooks/useOrganizerApplication': { useOrganizerApplication: () => ({ application: null, loading: false, stale: false, error: null, refresh: async () => {} }) },
});
function nodes(node) {
  if (!React.isValidElement(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
}
function text(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!React.isValidElement(node)) return '';
  return React.Children.toArray(node.props.children).map(text).join(' ');
}
function renderHome(overrides = {}, initial = []) {
  states = initial; stateIndex = 0;
  const calls = { refresh: 0, more: 0, navigation: [] };
  navigation = { navigate: (...args) => calls.navigation.push(args) };
  feed = { events: [], status: 'empty', error: null, loadingMore: false, loadMoreError: null,
    hasMore: false, refresh: () => calls.refresh++, loadMore: () => calls.more++, ...overrides };
  const screen = Home(); const tree = screen.type(screen.props); const list = nodes(tree).find(n => n.type === 'FlatList');
  return { tree, list, calls };
}

test('Home passes E02 canonical event and selected occurrence IDs into E06 Details', () => {
  const event = { id: '00000000-0000-4000-8000-000000000001', occurrenceId: '00000000-0000-4000-8000-000000000002', title: 'Real event' };
  const { list, calls } = renderHome({ events: [event], status: 'ready' });
  assert.deepEqual(list.props.data, [event]);
  list.props.renderItem({ item: event }).props.onPress();
  assert.deepEqual(calls.navigation, [['EventDetail', { eventId: event.id, occurrenceId: event.occurrenceId, event }]]);
  assert.doesNotMatch(text(list.props.ListHeaderComponent), /SASA|Featured Tonight/);
});

test('Home combines date, organizer, price, category and search in the repository query', () => {
  const organizer = { id: 'org-1', name: 'Campus club' };
  const { list } = renderHome({}, ['Food & Drink', 'tea', false, null, null, [], [organizer]]);
  const buttons = nodes(list.props.ListHeaderComponent);
  for (const label of ['Free only', 'Next 7 days', organizer.name]) {
    buttons.find(n => n.type === 'TouchableOpacity' && text(n) === label).props.onPress();
  }
  stateIndex = 0;
  const next = Home(); next.type(next.props);
  assert.deepEqual(query.categorySlugs, ['food-drink']);
  assert.equal(query.search, 'tea');
  assert.equal(query.isFree, true);
  assert.ok(query.until instanceof Date);
  assert.deepEqual(query.organizationIds, [organizer.id]);
});

test('Home uses the approved category slugs and passes search to E02', () => {
  const { list } = renderHome({}, ['Food & Drink', 'tea']);
  assert.deepEqual(query, { categorySlugs: ['food-drink'], search: 'tea', isFree: null, until: null, organizationIds: [], accountId: 'user-a' });
  const filter = nodes(list.props.ListHeaderComponent).find(n => n.type === 'CategoryFilterBar');
  assert.deepEqual(filter.props.categories, ['All', ...MAP_CATEGORY_SLUGS.map(s => categoryForSlug(s).category)]);
  filter.props.onSelect('Talks & Lectures');
  stateIndex = 0; const next = Home(); next.type(next.props);
  assert.deepEqual(query.categorySlugs, ['talks-lectures']);
});

test('Home loading, genuine empty and backend errors are distinct and retryable', () => {
  let view = renderHome({ status: 'loading' });
  assert.ok(nodes(view.list.props.ListEmptyComponent).some(n => n.type === 'ActivityIndicator'));
  assert.doesNotMatch(text(view.list.props.ListEmptyComponent), /No upcoming/);
  view = renderHome();
  assert.match(text(view.list.props.ListEmptyComponent), /No upcoming events found/);
  view = renderHome({ status: 'error', error: 'Permission denied' });
  assert.match(text(view.list.props.ListEmptyComponent), /Couldn't load events.*Permission denied/);
  assert.doesNotMatch(text(view.list.props.ListEmptyComponent), /No upcoming/);
  nodes(view.list.props.ListEmptyComponent).find(n => n.type === 'TouchableOpacity').props.onPress();
  assert.equal(view.calls.refresh, 1);
});

test('Home labels cached rows as offline and shows missing-cache recovery', () => {
  let view = renderHome({ offline: true, cached: true });
  assert.match(text(view.list.props.ListHeaderComponent), /Offline · Showing saved events/);
  view = renderHome({ offline: true, status: 'error', error: 'No saved results for this feed. Reconnect to load events.' });
  assert.match(text(view.list.props.ListHeaderComponent), /Offline/);
  assert.match(text(view.list.props.ListEmptyComponent), /Reconnect to load events/);
});

test('Home exposes load-more errors/retry and refresh without replacing loaded events', () => {
  const event = { id: 'event-a' };
  const { list, calls } = renderHome({ events: [event], status: 'ready', hasMore: true, loadMoreError: 'Offline' });
  assert.deepEqual(list.props.data, [event]);
  assert.match(text(list.props.ListFooterComponent), /Offline.*Retry loading more/);
  nodes(list.props.ListFooterComponent).find(n => n.type === 'TouchableOpacity').props.onPress();
  list.props.onRefresh();
  assert.equal(calls.more, 1); assert.equal(calls.refresh, 1);
});

test('Home shows the pull-to-refresh spinner only after a pull, never two spinners', () => {
  const loading = renderHome({ status: 'loading' });
  assert.equal(loading.list.props.refreshing, false, 'first load and filter changes use the list spinner');
  assert.ok(nodes(loading.list.props.ListEmptyComponent).some(n => n.type === 'ActivityIndicator'));

  const { list, calls } = renderHome({ events: [{ id: 'event-a' }], status: 'ready' });
  list.props.onRefresh();
  assert.equal(calls.refresh, 1);
  stateIndex = 0; feed = { ...feed, events: [], status: 'loading' };
  const screen = Home(); const pulled = nodes(screen.type(screen.props)).find(n => n.type === 'FlatList');
  assert.equal(pulled.props.refreshing, true);
  assert.ok(!nodes(pulled.props.ListEmptyComponent).some(n => n.type === 'ActivityIndicator'));
});

function renderProfile(savedOverrides = {}, initial = []) {
  states = ['saved', null, false, null];
  initial.forEach((value, index) => { states[index] = value; });
  stateIndex = 0;
  const calls = { refetch: 0, navigation: [] };
  navigation = { navigate: (...args) => calls.navigation.push(args) };
  saved = { savedEvents: [], loadingSaved: false, savedEventsError: null,
    refetchSaved: async () => { calls.refetch++; }, ...savedOverrides };
  return { tree: Profile(), calls };
}

test('Profile Saved Events lists bookmarks and opens E06 Details by canonical ID', () => {
  const event = { id: '00000000-0000-4000-8000-000000000001', title: 'Saved event' };
  const { tree, calls } = renderProfile({ savedEvents: [event] });
  const cards = nodes(tree).filter(n => n.type === 'EventCard');
  assert.equal(cards.length, 1);
  cards[0].props.onPress();
  assert.deepEqual(calls.navigation, [['EventDetail', { eventId: event.id, event }]]);
  // Interests stay hidden until the feed uses them (constants/features).
  assert.doesNotMatch(text(tree), /My Interests|Music/);
});

test('Profile Saved Events separates loading, genuine empty and retryable errors', () => {
  let view = renderProfile({ loadingSaved: true });
  assert.ok(nodes(view.tree).some(n => n.type === 'ActivityIndicator'));
  assert.doesNotMatch(text(view.tree), /No saved events yet/);
  view = renderProfile();
  assert.match(text(view.tree), /No saved events yet/);
  view = renderProfile({ savedEventsError: 'Sign in to manage bookmarks.' });
  assert.match(text(view.tree), /Sign in to manage bookmarks.*Try again/);
  assert.doesNotMatch(text(view.tree), /No saved events yet/);
  nodes(view.tree).find(n => n.type === 'TouchableOpacity' && /Try again/.test(text(n))).props.onPress();
  assert.equal(view.calls.refetch, 1);
});

test('Profile does not pretend the excluded RSVP feature has loaded empty data', () => {
  const { tree } = renderProfile({}, ['rsvps']);
  assert.match(text(tree), /In-app RSVPs are not available/);
  assert.ok(!nodes(tree).some(n => n.type === 'EventCard' || n.type === 'ActivityIndicator'));
});

test('Home opens the notification inbox while the filtered feed is offline', () => {
  const { list, calls } = renderHome({ offline: true, status: 'error' }, ['Food & Drink', 'tea']);
  const inbox = nodes(list.props.ListHeaderComponent).find(node => node.props.accessibilityLabel === 'Notifications');
  assert.ok(inbox);
  inbox.props.onPress();
  assert.deepEqual(calls.navigation, [['Notifications']]);
  assert.deepEqual(query.categorySlugs, ['food-drink']);
});

test('Profile organizer application entry is last and opens the application form', () => {
  const { tree, calls } = renderProfile();
  const scroll = nodes(tree).find(n => n.type === 'ScrollView');
  const sections = nodes(scroll);
  const heading = sections.find(n => n.type === 'Text' && text(n) === 'Want to list your own events or deals?');
  assert.ok(heading);
  assert.match(text(React.Children.toArray(scroll.props.children).at(-1)), /Want to list your own events or deals\?/);
  const buttons = sections.filter(n => n.type === 'TouchableOpacity');
  const apply = buttons.at(-1);
  assert.equal(text(apply), 'Apply to be an organizer');
  assert.ok(text(tree).indexOf('Saved Events') < text(tree).indexOf('Want to list your own events or deals?'));
  apply.props.onPress();
  assert.deepEqual(calls.navigation, [['OrganizerApplication']]);
});
