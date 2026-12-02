import { Text } from '../../components/AppText';
import { fonts, fontSizes } from '../../constants/typography';
import { Lucide } from '@react-native-vector-icons/lucide';
import React, { useState, useCallback, useRef } from 'react';
import {
  View,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Image,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useAuth } from '../../contexts/AuthContext';
import { INTERESTS_ENABLED } from '../../constants/features';
import { useSavedEvents } from '../../hooks/useBookmarks';
import EventCard from '../../components/EventCard';
import type { Event } from '../../types/event';
import type { ProfileStackParamList } from '../../types/navigation';
import { ORGANIZER_STATUS_LABELS, type OrganizerApplicationRecord } from '../../services/organizerApplications';
import { loadMyOrganizerApplication } from '../../services/organizerApplicationRepository';

const MAROON = '#881c1c';

type Nav = NativeStackNavigationProp<ProfileStackParamList, 'ProfileHome'>;

const INTEREST_ICONS: Record<string, React.ComponentProps<typeof Lucide>['name']> = {
  Dining: 'utensils',
  Music: 'music',
  Sports: 'trophy',
  Cultural: 'globe',
  RSO: 'megaphone',
  Nightlife: 'moon',
  Outdoors: 'trees',
  Arts: 'palette',
  'Study Spots': 'book-open',
  Shopping: 'shopping-bag',
  Community: 'handshake',
  Fitness: 'dumbbell',
  Tech: 'laptop',
};

const ROLE_LABELS: Record<string, string> = {
  user: 'User',
  organizer: 'Organizer',
};

type ProfileTab = 'saved' | 'rsvps';

export default function ProfileScreen() {
  const { profile } = useAuth();
  const navigation = useNavigation<Nav>();
  const insets = useSafeAreaInsets();

  const { savedEvents, loadingSaved, savedEventsError, refetchSaved } = useSavedEvents();
  const initialSavedFocus = useRef(true);

  const [activeTab, setActiveTab] = useState<ProfileTab>('saved');
  const [organizerApplication, setOrganizerApplication] = useState<OrganizerApplicationRecord | null>(null);
  const [loadingOrganizerApplication, setLoadingOrganizerApplication] = useState(true);
  const [organizerApplicationError, setOrganizerApplicationError] = useState<string | null>(null);
  const initial = (profile?.displayName ?? 'U').charAt(0).toUpperCase();
  const interests = profile?.interests ?? [];

  useFocusEffect(
    useCallback(() => {
      if (initialSavedFocus.current) {
        initialSavedFocus.current = false;
        return;
      }
      void refetchSaved();
    }, [refetchSaved]),
  );

  const refreshOrganizerApplication = useCallback(async () => {
    setLoadingOrganizerApplication(true);
    setOrganizerApplicationError(null);
    try {
      setOrganizerApplication(await loadMyOrganizerApplication());
    } catch (error) {
      setOrganizerApplicationError(error instanceof Error ? error.message : 'Could not load organizer application.');
    } finally {
      setLoadingOrganizerApplication(false);
    }
  }, []);

  useFocusEffect(useCallback(() => {
    void refreshOrganizerApplication();
  }, [refreshOrganizerApplication]));

  const handleEventPress = (event: Event) => {
    navigation.navigate('EventDetail', { eventId: event.id, event });
  };

  return (
    <View style={styles.root}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={{ paddingBottom: 40 }}
        showsVerticalScrollIndicator={false}
      >
        {/* ── Dark header + profile card ── */}
        <View style={[styles.headerSection, { paddingTop: insets.top + 12 }]}>
          {/* Top bar */}
          <View style={styles.topBar}>
            <Text style={styles.topBarTitle}>My Profile</Text>
            <TouchableOpacity
              onPress={() => navigation.navigate('Settings')}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            >
              <Text style={styles.gearIcon}>⚙️</Text>
            </TouchableOpacity>
          </View>

          {/* Avatar */}
          <View style={styles.avatarContainer}>
            {profile?.avatarUrl ? (
              <Image source={{ uri: profile.avatarUrl }} style={styles.avatarImage} />
            ) : (
              <View style={styles.avatarFallback}>
                <Text style={styles.avatarLetter}>{initial}</Text>
              </View>
            )}
            <View style={styles.cameraOverlay}>
              <Lucide name="camera" size={20} color="#fff" />
            </View>
          </View>

          {/* Name + role */}
          <Text style={styles.displayName}>{profile?.displayName ?? 'User'}</Text>
          <View style={styles.roleBadge}>
            <Text style={styles.roleBadgeText}>
              {ROLE_LABELS[profile?.role ?? ''] ?? profile?.role}
            </Text>
          </View>
        </View>

        {/* ── Stats row ── */}
        <View style={styles.statsRow}>
          <View style={styles.statCell}>
            <Lucide name="calendar-days" size={23} color={MAROON} />
            <Text style={styles.statNumber}>—</Text>
            <Text style={styles.statLabel}>Events</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statCell}>
            <Lucide name="users" size={23} color={MAROON} />
            <Text style={styles.statNumber}>0</Text>
            <Text style={styles.statLabel}>Following</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statCell}>
            <Lucide name="heart" size={23} color={MAROON} />
            <Text style={styles.statNumber}>—</Text>
            <Text style={styles.statLabel}>Saved</Text>
          </View>
        </View>

        {/* ── My Interests (hidden until interest matching alg, constants/features) ── */}
        {INTERESTS_ENABLED && <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>My Interests</Text>
            <TouchableOpacity
              onPress={() => navigation.navigate('EditInterests')}
            >
              <Text style={styles.editLink}>Edit</Text>
            </TouchableOpacity>
          </View>

          {interests.length === 0 ? (
            <Text style={styles.emptyHint}>
              No interests selected yet. Tap Edit to add some!
            </Text>
          ) : (
            <View style={styles.chipRow}>
              {interests.map((tag) => (
                <View key={tag} style={[styles.chip, { flexDirection: "row", alignItems: "center", gap: 5 }]}>
                  <Lucide
                    name={INTEREST_ICONS[tag] ?? 'sparkles'}
                    size={15}
                    color={MAROON}
                  />
                  <Text style={styles.chipText}>{tag}</Text>
                </View>
              ))}
            </View>
          )}
        </View>}

        {/* ── Saved Events / My RSVPs tabs ── */}
        <View style={styles.section}>
          <View style={styles.tabRow}>
            <TouchableOpacity
              style={[styles.tab, activeTab === 'saved' && styles.tabActive]}
              onPress={() => setActiveTab('saved')}
            >
              <Text
                style={[
                  styles.tabText,
                  activeTab === 'saved' && styles.tabTextActive,
                ]}
              >
                Saved Events
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.tab, activeTab === 'rsvps' && styles.tabActive]}
              onPress={() => setActiveTab('rsvps')}
            >
              <Text
                style={[
                  styles.tabText,
                  activeTab === 'rsvps' && styles.tabTextActive,
                ]}
              >
                My RSVPs
              </Text>
            </TouchableOpacity>
          </View>

          {activeTab === 'rsvps' ? (
            <View style={styles.emptyTab} accessibilityRole="alert">
              <Text style={styles.emptyTabText}>
                In-app RSVPs are not available. Use the event's registration link.
              </Text>
            </View>
          ) : savedEventsError ? (
            <View style={styles.emptyTab} accessibilityRole="alert">
              <Text style={styles.emptyTabText}>{savedEventsError}</Text>
              <TouchableOpacity onPress={() => void refetchSaved()}>
                <Text style={styles.editLink}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : loadingSaved ? (
            <ActivityIndicator
              color={MAROON}
              size="large"
              style={{ marginVertical: 40 }}
            />
          ) : savedEvents.length === 0 ? (
            <View style={styles.emptyTab}>
              <Text style={styles.emptyTabText}>
                No saved events yet. Browse events and bookmark the ones you like!
              </Text>
            </View>
          ) : (
            savedEvents.map((event) => (
              <EventCard
                key={event.id}
                event={event}
                onPress={() => handleEventPress(event)}
              />
            ))
          )}
        </View>
        <View style={styles.organizerSection}>
          <Text style={styles.organizerTitle}>{organizerApplication ? 'Organizer application' : 'Want to list your own events or deals?'}</Text>
          <Text style={styles.organizerDescription}>
            {organizerApplication
              ? `${organizerApplication.draft.organizationName} · ${ORGANIZER_STATUS_LABELS[organizerApplication.status]}`
              : 'Apply to share your organization’s events and deals. Your account email is used privately for review.'}
          </Text>
          {loadingOrganizerApplication ? <ActivityIndicator color={MAROON} /> : organizerApplicationError ? (
            <View>
              <Text style={styles.organizerDescription} accessibilityRole="alert">{organizerApplicationError}</Text>
              <TouchableOpacity accessibilityRole="button" onPress={() => void refreshOrganizerApplication()}>
                <Text style={styles.editLink}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => organizerApplication
                ? navigation.navigate('OrganizerApplicationStatus', { application: organizerApplication })
                : navigation.navigate('OrganizerApplication')}
              style={styles.organizerButton}
            >
              <Text style={styles.organizerButtonText}>{organizerApplication ? 'View application status' : 'Apply to be an organizer'}</Text>
            </TouchableOpacity>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#F2F2F2',
  },
  scroll: {
    flex: 1,
  },

  /* ── Header / profile card (dark maroon bg) ── */
  headerSection: {
    backgroundColor: MAROON,
    alignItems: 'center',
    paddingBottom: 28,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    width: '100%',
    paddingHorizontal: 20,
    marginBottom: 18,
  },
  topBarTitle: {
    color: '#fff',
    fontSize: fontSizes.s18,
    fontFamily: fonts.bold,
  },
  gearIcon: {
    fontSize: fontSizes.s22,
  },

  /* Avatar */
  avatarContainer: {
    marginBottom: 14,
  },
  avatarImage: {
    width: 88,
    height: 88,
    borderRadius: 44,
    borderWidth: 3,
    borderColor: 'rgba(255,255,255,0.3)',
  },
  avatarFallback: {
    width: 88,
    height: 88,
    borderRadius: 44,
    backgroundColor: 'rgba(255,255,255,0.15)',
    borderWidth: 3,
    borderColor: 'rgba(255,255,255,0.3)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarLetter: {
    color: '#fff',
    fontSize: fontSizes.s36,
    fontFamily: fonts.bold,
  },
  cameraOverlay: {
    position: 'absolute',
    bottom: 0,
    right: -2,
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#E8A838',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: MAROON,
  },
  cameraIcon: {
    fontSize: fontSizes.s14,
  },

  /* Name & role */
  displayName: {
    color: '#fff',
    fontSize: fontSizes.s22,
    fontFamily: fonts.bold,
    marginBottom: 8,
  },
  roleBadge: {
    backgroundColor: 'rgba(255,255,255,0.18)',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
  },
  roleBadgeText: {
    color: '#fff',
    fontSize: fontSizes.s13,
    fontFamily: fonts.semibold,
  },

  /* ── Stats row ── */
  statsRow: {
    flexDirection: 'row',
    backgroundColor: '#fff',
    marginHorizontal: 20,
    marginTop: -1,
    borderRadius: 16,
    paddingVertical: 16,
    elevation: 2,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 6,
    transform: [{ translateY: -14 }],
  },
  organizerSection: {
    backgroundColor: '#fff',
    borderRadius: 14,
    marginHorizontal: 20,
    marginTop: 2,
    marginBottom: 20,
    padding: 18,
  },
  organizerTitle: { color: '#1A1A1A', fontSize: fontSizes.s16, fontFamily: fonts.bold },
  organizerDescription: { color: '#666', fontSize: fontSizes.s14, lineHeight: 20, marginTop: 6 },
  organizerButton: {
    alignSelf: 'flex-start',
    backgroundColor: MAROON,
    borderRadius: 9,
    marginTop: 13,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  organizerButtonText: { color: '#fff', fontSize: fontSizes.s14, fontFamily: fonts.semibold },
  statCell: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
  },
  statEmoji: {
    fontSize: fontSizes.s18,
    marginBottom: 2,
  },
  statNumber: {
    fontSize: fontSizes.s20,
    fontFamily: fonts.bold,
    color: '#1A1A1A',
  },
  statLabel: {
    fontSize: fontSizes.s12,
    color: '#888',
    fontFamily: fonts.semibold,
  },
  statDivider: {
    width: 1,
    backgroundColor: '#E8E8E8',
    marginVertical: 4,
  },

  /* ── Shared section ── */
  section: {
    paddingHorizontal: 20,
    marginBottom: 6,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  sectionTitle: {
    fontSize: fontSizes.s17,
    fontFamily: fonts.extrabold,
    color: '#1A1A1A',
  },
  editLink: {
    fontSize: fontSizes.s14,
    fontFamily: fonts.semibold,
    color: MAROON,
  },
  emptyHint: {
    fontSize: fontSizes.s14,
    color: '#999',
    marginBottom: 8,
  },

  /* ── Interest chips ── */
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 8,
  },
  chip: {
    backgroundColor: '#fff',
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: '#E8E8E8',
  },
  chipText: {
    fontSize: fontSizes.s13,
    fontFamily: fonts.semibold,
    color: '#1A1A1A',
  },

  /* ── Tab bar ── */
  tabRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: '#E8E8E8',
    marginBottom: 14,
  },
  tab: {
    paddingVertical: 10,
    paddingHorizontal: 4,
    marginRight: 24,
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  tabActive: {
    borderBottomColor: MAROON,
  },
  tabText: {
    fontSize: fontSizes.s14,
    fontFamily: fonts.semibold,
    color: '#999',
  },
  tabTextActive: {
    color: '#1A1A1A',
  },
  tabBadge: {
    fontSize: fontSizes.s12,
    fontFamily: fonts.bold,
    color: MAROON,
  },

  /* ── Empty tab state ── */
  emptyTab: {
    alignItems: 'center',
    paddingVertical: 40,
    paddingHorizontal: 20,
  },
  emptyTabText: {
    fontSize: fontSizes.s14,
    color: '#aaa',
    textAlign: 'center',
    lineHeight: 20,
  },
});
