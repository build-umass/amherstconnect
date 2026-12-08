import { fonts, fontSizes } from '../../constants/typography';
import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text } from '../../components/AppText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Lucide } from '@react-native-vector-icons/lucide';
import type { OrganizerStackParamList } from '../../types/navigation';
import type { OrganizerListing, PublishResult } from '../../types/listing';
import { getListingRepository } from '../../services/listings';
import { publishErrorMessage } from '../../services/listingForm';
import { REVOKED_LISTINGS_NOTICE, summarizeListing, withdrawConfirmText } from '../../services/myListings';
import { LISTING_COLORS as C } from '../../components/listing/formStyles';

type Route = RouteProp<OrganizerStackParamList, 'MyListings'>;
type Nav = NativeStackNavigationProp<OrganizerStackParamList, 'MyListings'>;
type Banner = { kind: 'error' | 'success'; text: string };

/** The organizer's own listings, live ones first, with edit and withdraw (read-only when revoked). */
export default function MyListingsScreen() {
  const { organizerId, revoked = false } = useRoute<Route>().params;
  const navigation = useNavigation<Nav>();
  const insets = useSafeAreaInsets();
  const repo = getListingRepository();
  const [listings, setListings] = useState<OrganizerListing[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const request = useRef(0);

  const refresh = useCallback(() => {
    const id = ++request.current;
    repo
      .listMyListings(organizerId)
      .then((items) => {
        if (id !== request.current) return;
        setListings(items);
        setLoadFailed(false);
      })
      .catch(() => {
        if (id === request.current) setLoadFailed(true);
      });
  }, [repo, organizerId]);

  // Reload on every visit, so edits made in the form show here.
  useFocusEffect(refresh);

  const withdraw = async (listing: OrganizerListing) => {
    if (busyId) return;
    setBusyId(listing.listingId);
    let result: PublishResult;
    try {
      result = await repo.withdrawListing({ organizerId, listingType: listing.listingType, listingId: listing.listingId });
    } catch {
      result = { ok: false, code: 'network', message: 'Request failed' };
    }
    setBusyId(null);
    setConfirmingId(null);
    setBanner(
      result.ok
        ? { kind: 'success', text: `Your ${listing.listingType} was withdrawn. Students no longer see it.` }
        : { kind: 'error', text: publishErrorMessage(result.code, null) },
    );
    refresh();
  };

  if (listings === null) {
    return (
      <View style={[styles.root, styles.center]}>
        {loadFailed ? (
          <>
            <Text style={styles.loadError}>Couldn't load your listings.</Text>
            <Pressable style={styles.secondary} onPress={refresh} accessibilityRole="button">
              <Text style={styles.secondaryText}>Try again</Text>
            </Pressable>
          </>
        ) : (
          <ActivityIndicator color={C.maroon} />
        )}
      </View>
    );
  }

  return (
    <ScrollView style={styles.root} contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}>
      <Text style={styles.title} accessibilityRole="header">
        My listings
      </Text>

      {revoked ? (
        <View style={[styles.banner, styles.bannerError]} accessibilityRole="alert">
          <Lucide name="eye-off" size={18} color={C.error} />
          <Text style={[styles.bannerText, { color: C.error }]}>{REVOKED_LISTINGS_NOTICE}</Text>
        </View>
      ) : null}

      {banner ? (
        <View
          style={[styles.banner, banner.kind === 'error' ? styles.bannerError : styles.bannerSuccess]}
          accessibilityRole="alert"
        >
          <Lucide
            name={banner.kind === 'error' ? 'circle-alert' : 'check'}
            size={18}
            color={banner.kind === 'error' ? C.error : C.success}
          />
          <Text style={[styles.bannerText, { color: banner.kind === 'error' ? C.error : C.success }]}>{banner.text}</Text>
        </View>
      ) : null}

      {loadFailed ? <Text style={styles.note}>Couldn't refresh. Showing the last list loaded.</Text> : null}

      {listings.length === 0 ? (
        <Text style={styles.note}>No listings yet. Listings you post show up here.</Text>
      ) : (
        listings.map((listing) => {
          const summary = summarizeListing(listing, { hidden: revoked });
          const confirming = confirmingId === listing.listingId;
          const busy = busyId === listing.listingId;
          return (
            <View key={listing.listingId} style={styles.card}>
              <Text style={[styles.badge, listing.status === 'live' && !revoked && styles.badgeLive]}>{summary.badge}</Text>
              <Text style={styles.cardTitle}>{listing.title}</Text>
              {summary.when ? <Text style={styles.meta}>{summary.when}</Text> : null}
              {summary.place ? <Text style={styles.meta}>{summary.place}</Text> : null}
              {summary.saves ? <Text style={styles.meta}>{summary.saves}</Text> : null}
              {summary.removal ? <Text style={styles.removal}>{summary.removal}</Text> : null}

              {confirming ? (
                <View style={styles.confirm}>
                  <Text style={styles.body}>{withdrawConfirmText(listing)}</Text>
                  <View style={styles.row}>
                    <Pressable
                      style={[styles.secondary, styles.flex]}
                      onPress={() => setConfirmingId(null)}
                      disabled={busy}
                      accessibilityRole="button"
                    >
                      <Text style={styles.secondaryText}>Cancel</Text>
                    </Pressable>
                    <Pressable
                      style={[styles.danger, styles.flex, busy && styles.disabled]}
                      onPress={() => withdraw(listing)}
                      disabled={busy}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: busy, busy }}
                    >
                      {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.dangerText}>Withdraw</Text>}
                    </Pressable>
                  </View>
                </View>
              ) : !revoked && (listing.canEdit || listing.canWithdraw) ? (
                <View style={styles.row}>
                  {listing.canEdit ? (
                    <Pressable
                      style={[styles.secondary, styles.flex]}
                      onPress={() => {
                        setBanner(null);
                        navigation.navigate('NewListing', { organizerId, editListing: listing });
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`Edit ${listing.title}`}
                    >
                      <Text style={styles.secondaryText}>Edit</Text>
                    </Pressable>
                  ) : null}
                  {listing.canWithdraw ? (
                    <Pressable
                      style={[styles.secondary, styles.flex]}
                      onPress={() => setConfirmingId(listing.listingId)}
                      accessibilityRole="button"
                      accessibilityLabel={`Withdraw ${listing.title}`}
                    >
                      <Text style={styles.secondaryText}>Withdraw</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        })
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.background },
  center: { alignItems: 'center', justifyContent: 'center', padding: 24 },
  content: { padding: 16, gap: 12 },
  title: { fontSize: fontSizes.s24, fontFamily: fonts.bold, color: C.text },
  card: { backgroundColor: C.surface, borderRadius: 10, borderWidth: 1, borderColor: C.border, padding: 16, gap: 6 },
  badge: { fontSize: fontSizes.s13, fontFamily: fonts.semibold, color: C.muted },
  badgeLive: { color: C.success },
  cardTitle: { fontSize: fontSizes.s16, fontFamily: fonts.semibold, color: C.text },
  meta: { fontSize: fontSizes.s14, color: C.muted },
  removal: { fontSize: fontSizes.s14, color: C.error },
  body: { fontSize: fontSizes.s14, color: C.text, lineHeight: 20 },
  note: { fontSize: fontSizes.s14, color: C.muted },
  confirm: { gap: 10, marginTop: 6 },
  row: { flexDirection: 'row', gap: 8, marginTop: 6 },
  flex: { flex: 1 },
  secondary: { borderWidth: 1, borderColor: C.maroon, borderRadius: 8, paddingVertical: 10, paddingHorizontal: 16, alignItems: 'center' },
  secondaryText: { color: C.maroon, fontSize: fontSizes.s15, fontFamily: fonts.semibold },
  danger: { backgroundColor: C.error, borderRadius: 8, paddingVertical: 10, alignItems: 'center' },
  dangerText: { color: '#fff', fontSize: fontSizes.s15, fontFamily: fonts.semibold },
  disabled: { opacity: 0.5 },
  banner: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, padding: 12, borderRadius: 8 },
  bannerError: { backgroundColor: C.errorTint },
  bannerSuccess: { backgroundColor: C.successTint },
  bannerText: { flex: 1, fontSize: fontSizes.s14, lineHeight: 20 },
  loadError: { fontSize: fontSizes.s15, color: C.text, marginBottom: 12 },
});
