import { Text } from '../components/AppText';
import { fonts, fontSizes } from '../constants/typography';
import React, { useEffect, useState } from 'react';
import {
  View,
  StyleSheet,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import CategoryFilterBar from '../components/CategoryFilterBar';
import EventCard from '../components/EventCard';
import SearchBar from '../components/SearchBar';
import { useEventFeed } from '../hooks/useEventFeed';
import { createSupabaseEventRepository, type OrganizationOption } from '../services/eventRepository';
import { getSupabase } from '../services/supabase';
import { MAP_CATEGORY_SLUGS, categoryForSlug } from '../services/mapEvents';
import { EventCategory } from '../types/event';
import { useAuth } from '../contexts/AuthContext';
import type { HomeStackParamList } from '../types/navigation';

const HOME_CATEGORIES: EventCategory[] = ['All', ...MAP_CATEGORY_SLUGS.map(slug => categoryForSlug(slug).category)];

function getGreeting(date: Date = new Date()): string {
  const hour = date.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function filterChip(label: string, selected: boolean, onPress: () => void, key?: string) {
  return (
    <TouchableOpacity key={key} accessibilityRole="button" accessibilityState={{ selected }} activeOpacity={0.7}
      style={[styles.filterChip, selected && styles.filterChipActive]} onPress={onPress}>
      <Text style={[styles.filterChipText, selected && styles.filterChipTextActive]}>{label}</Text>
    </TouchableOpacity>
  );
}

export default function HomeScreen() {
  const { user } = useAuth();
  return <AccountHome key={user?.id ?? 'signed-out'} accountId={user?.id} />;
}

function AccountHome({ accountId }: { accountId?: string }) {
  const { profile } = useAuth();
  const navigation = useNavigation<NativeStackNavigationProp<HomeStackParamList>>();
  const [selectedCategory, setSelectedCategory] = useState<EventCategory>('All');
  const [searchQuery, setSearchQuery] = useState('');
  // Only a pull shows the pull-to-refresh spinner; other loads use the list spinner.
  const [pulledToRefresh, setPulledToRefresh] = useState(false);
  const [isFree, setIsFree] = useState<boolean | null>(null);
  const [until, setUntil] = useState<Date | null>(null);
  const [organizerIds, setOrganizerIds] = useState<string[]>([]);
  const [organizers, setOrganizers] = useState<OrganizationOption[]>([]);
  const [organizerError, setOrganizerError] = useState(false);
  const [organizerRetry, setOrganizerRetry] = useState(0);
  useEffect(() => {
    let current = true;
    setOrganizerError(false);
    void Promise.resolve().then(() =>
      createSupabaseEventRepository((name, args) => getSupabase().rpc(name, args)).listOrganizations(),
    ).then(options => {
      if (current) setOrganizers(options);
    }).catch(() => {
      if (current) setOrganizerError(true);
    });
    return () => { current = false; };
  }, [organizerRetry]);

  const categorySlug = MAP_CATEGORY_SLUGS.find(slug => categoryForSlug(slug).category === selectedCategory) ?? null;
  const feed = useEventFeed({
    categorySlugs: categorySlug ? [categorySlug] : [], search: searchQuery, isFree, until, organizationIds: organizerIds, accountId,
  });

  useEffect(() => {
    if (feed.status !== 'loading') setPulledToRefresh(false);
  }, [feed.status]);

  const handlePullToRefresh = () => {
    setPulledToRefresh(true);
    feed.refresh();
  };

  const greeting = getGreeting();
  const avatarInitial = profile?.displayName?.trim()?.[0]?.toUpperCase() ?? '?';

  const ListHeader = (
    <>
      {/* ── Header ── */}
      <View style={styles.header}>
        <View>
          <Text style={styles.greeting}>{greeting} 👋</Text>
          <Text style={styles.appTitle}>
            Amherst <Text style={styles.appTitleAccent}>Connect</Text>
          </Text>
        </View>
        <View style={styles.headerRight}>
          <TouchableOpacity style={styles.iconBtn} accessibilityRole="button" accessibilityLabel="Notifications"
            onPress={() => navigation.navigate('Notifications')}>
            <Text style={styles.iconBtnText}>🔔</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.avatar}>
            <Text style={styles.avatarText}>{avatarInitial}</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* ── Search Bar ── */}
      <SearchBar value={searchQuery} onChange={setSearchQuery} />
      {feed.offline && <Text accessibilityRole="alert" style={styles.emptyText}>
        {feed.cached ? 'Offline · Showing saved events' : 'Offline'}
      </Text>}

      {/* ── Category Filter ── */}
      <CategoryFilterBar categories={HOME_CATEGORIES} selected={selectedCategory} onSelect={setSelectedCategory} />
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterRow}>
        {filterChip('Free only', isFree === true,
          () => setIsFree(value => value === true ? null : true))}
        {filterChip('Paid only', isFree === false,
          () => setIsFree(value => value === false ? null : false))}
        {filterChip('Next 7 days', until !== null,
          () => setUntil(value => value ? null : new Date(Date.now() + 7 * 86400000)))}
        {organizers.map(option => (
          filterChip(option.name, organizerIds.includes(option.id),
          () => setOrganizerIds(ids => ids.includes(option.id) ? ids.filter(id => id !== option.id) : [...ids, option.id]), option.id)
        ))}
      </ScrollView>
      {organizerError && <TouchableOpacity accessibilityRole="button" onPress={() => setOrganizerRetry(value => value + 1)}>
        <Text>Retry loading organizer filters</Text>
      </TouchableOpacity>}

      {/* ── Upcoming events ── */}
      <View style={[styles.sectionHeader, styles.upcomingHeader]}>
        <Text style={styles.sectionTitle}>Upcoming events</Text>
      </View>
    </>
  );

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <FlatList
        data={feed.events}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <EventCard
            event={item}
            onPress={() => navigation.navigate('EventDetail', { eventId: item.id, occurrenceId: item.occurrenceId, event: item })}
          />
        )}
        ListHeaderComponent={ListHeader}
        ListEmptyComponent={
          <View style={styles.emptyState}>
            {feed.status === 'loading' ? (
              pulledToRefresh ? null : <ActivityIndicator accessibilityLabel="Loading events" color="#881c1c" />
            ) : (
              <>
                <Text style={styles.emptyText} accessibilityRole={feed.status === 'error' ? 'alert' : undefined}>
                  {feed.status === 'error' ? "Couldn't load events" : 'No upcoming events found'}
                </Text>
                {feed.status === 'error' && <>
                  <Text style={styles.errorDetail}>{feed.error}</Text>
                  <TouchableOpacity accessibilityRole="button" onPress={feed.refresh} style={styles.retryBtn}>
                    <Text style={styles.retryBtnText}>Try again</Text>
                  </TouchableOpacity>
                </>}
              </>
            )}
          </View>
        }
        ListFooterComponent={
          <View style={styles.footerState}>
            {feed.loadingMore ? <ActivityIndicator accessibilityLabel="Loading more events" color="#881c1c" /> : (
              <>
                {feed.loadMoreError && <Text accessibilityRole="alert" style={styles.errorDetail}>{feed.loadMoreError}</Text>}
                {feed.hasMore && <TouchableOpacity accessibilityRole="button" onPress={feed.loadMore} style={styles.loadMoreBtn}>
                  <Text style={styles.loadMoreText}>{feed.loadMoreError ? 'Retry loading more' : 'Load more events'}</Text>
                </TouchableOpacity>}
              </>
            )}
          </View>
        }
        onRefresh={handlePullToRefresh}
        refreshing={pulledToRefresh}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: '#F2F2F2',
  },
  scrollContent: {
    paddingBottom: 32,
  },

  // Header
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 10,
  },
  greeting: {
    fontSize: fontSizes.s13,
    color: '#888',
    fontFamily: fonts.regular,
    marginBottom: 2,
  },
  appTitle: {
    fontSize: fontSizes.s26,
    fontFamily: fonts.extrabold,
    color: '#1A1A1A',
  },
  appTitleAccent: {
    color: '#8B1A1A',
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.08,
    shadowRadius: 2,
  },
  filterRow: {
    paddingHorizontal: 20,
    paddingVertical: 4,
    gap: 8,
    flexDirection: 'row',
    alignItems: 'center',
  },
  filterChip: {
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: '#D0D0D0',
    backgroundColor: '#fff',
  },
  filterChipActive: {
    backgroundColor: '#8B1A1A',
    borderColor: '#8B1A1A',
  },
  filterChipText: {
    fontSize: fontSizes.s13,
    fontFamily: fonts.semibold,
    color: '#333',
  },
  filterChipTextActive: {
    color: '#fff',
    fontFamily: fonts.bold,
  },
  iconBtnText: {
    fontSize: fontSizes.s17,
  },
  avatar: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#E87722',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    color: '#fff',
    fontSize: fontSizes.s16,
    fontFamily: fonts.bold,
  },

  // Section headers
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    marginBottom: 10,
  },
  upcomingHeader: {
    marginTop: 20,
  },
  sectionTitle: {
    fontSize: fontSizes.s17,
    fontFamily: fonts.extrabold,
    color: '#1A1A1A',
  },
  seeAll: {
    fontSize: fontSizes.s13,
    color: '#8B1A1A',
    fontFamily: fonts.semibold,
  },

  // Empty, error and load-more states
  emptyState: {
    alignItems: 'center',
    paddingVertical: 40,
    paddingHorizontal: 32,
  },
  emptyText: {
    fontSize: fontSizes.s15,
    color: '#aaa',
  },
  errorDetail: {
    fontSize: fontSizes.s13,
    color: '#888',
    textAlign: 'center',
    marginTop: 6,
  },
  retryBtn: {
    marginTop: 14,
    backgroundColor: '#881c1c',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 10,
  },
  retryBtnText: {
    color: '#fff',
    fontFamily: fonts.semibold,
  },
  footerState: {
    alignItems: 'center',
    paddingVertical: 16,
    paddingHorizontal: 32,
  },
  loadMoreBtn: {
    marginTop: 8,
    borderWidth: 1.5,
    borderColor: '#881c1c',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 10,
  },
  loadMoreText: {
    color: '#881c1c',
    fontFamily: fonts.semibold,
  },
});
