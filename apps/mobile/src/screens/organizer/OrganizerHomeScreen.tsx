import { fonts, fontSizes } from '../../constants/typography';
import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text } from '../../components/AppText';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { OrganizerStackParamList } from '../../types/navigation';
import { LISTING_ERROR_CODES, type ListingErrorCode } from '../../types/listing';
import { FIXTURE_ORGANIZER_ID } from '../../services/listingRepository';
import { getFixtureListingRepository, loadOrganizerAccess, setListingSource, type ListingSource } from '../../services/listings';
import { organizerHomeState, type OrganizerAccess, type OrganizerHomeState } from '../../services/organizerAccess';
import { SUPPORT_EMAIL } from '../../services/listingForm';
import { LISTING_COLORS as C } from '../../components/listing/formStyles';

type Nav = NativeStackNavigationProp<OrganizerStackParamList, 'OrganizerHome'>;
type Load = { status: 'loading' } | { status: 'error' } | { status: 'done'; state: OrganizerHomeState };

/** Organizer tab home: what the signed-in account can do as an organizer. */
export default function OrganizerHomeScreen() {
  const navigation = useNavigation<Nav>();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [chosenId, setChosenId] = useState<string | null>(null);
  const request = useRef(0);

  const refresh = useCallback(() => {
    const id = ++request.current;
    loadOrganizerAccess()
      .then((access) => {
        if (id === request.current) setLoad({ status: 'done', state: organizerHomeState(access) });
      })
      .catch(() => {
        if (id === request.current) setLoad({ status: 'error' });
      });
  }, []);

  // Reload on every visit, so an approval or revocation shows without restarting.
  useFocusEffect(refresh);

  const open = (target: 'NewListing' | 'MyListings', organizerId: string, source: ListingSource, revoked = false) => {
    setListingSource(source);
    if (target === 'NewListing') navigation.navigate('NewListing', { organizerId });
    else navigation.navigate('MyListings', { organizerId, revoked });
  };

  const retry = () => {
    setLoad({ status: 'loading' });
    refresh();
  };

  return (
    <ScrollView style={styles.root} contentContainerStyle={styles.content}>
      <Text style={styles.title} accessibilityRole="header">
        Organizer
      </Text>

      {load.status === 'loading' ? (
        <ActivityIndicator color={C.maroon} style={styles.spinner} />
      ) : load.status === 'error' ? (
        <View style={styles.card}>
          <Text style={styles.body}>Couldn't load your organizer account.</Text>
          <Pressable style={styles.secondary} onPress={retry} accessibilityRole="button">
            <Text style={styles.secondaryText}>Try again</Text>
          </Pressable>
        </View>
      ) : (
        <AccessCard
          state={load.state}
          chosenId={chosenId}
          onChoose={setChosenId}
          onOpen={(target, organizerId, revoked) => open(target, organizerId, 'supabase', revoked)}
        />
      )}

      {__DEV__ ? <TestDataCard onOpen={(target) => open(target, FIXTURE_ORGANIZER_ID, 'fixture')} /> : null}
    </ScrollView>
  );
}

function AccessCard({
  state,
  chosenId,
  onChoose,
  onOpen,
}: {
  state: OrganizerHomeState;
  chosenId: string | null;
  onChoose: (organizerId: string) => void;
  /** `revoked` opens My listings read-only, with live listings shown as hidden. */
  onOpen: (target: 'NewListing' | 'MyListings', organizerId: string, revoked?: boolean) => void;
}) {
  if (state.kind === 'not_organizer') {
    return (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Become an organizer</Text>
        <Text style={styles.body}>
          Approved organizers can post events and deals for students. Apply from the Profile tab. You can post here
          once you're approved.
        </Text>
      </View>
    );
  }

  if (state.kind === 'blocked') {
    const { organizer } = state;
    const revoked = organizer.postingRevokedAt !== null;
    return (
      <View style={styles.card}>
        <Text style={styles.cardTitle}>{organizer.organizerName}</Text>
        <Text style={styles.body}>
          {revoked
            ? "Your organizer access was removed, so you can't post or change listings."
            : "This organizer account isn't active right now, so you can't post."}
          {organizer.postingRevocationReason ? ` Reason: ${organizer.postingRevocationReason}` : ''}
        </Text>
        <Text style={styles.body}>Email {SUPPORT_EMAIL} if you think this is a mistake.</Text>
        {revoked ? (
          <Pressable
            style={styles.secondary}
            onPress={() => onOpen('MyListings', organizer.organizerId, true)}
            accessibilityRole="button"
          >
            <Text style={styles.secondaryText}>View my listings</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  const choices: OrganizerAccess[] = state.kind === 'choose' ? state.organizers : [state.organizer];
  const organizer = choices.find((o) => o.organizerId === chosenId) ?? choices[0];

  return (
    <View style={styles.card}>
      {choices.length > 1 ? (
        <>
          <Text style={styles.label}>Posting as</Text>
          <View style={styles.chips}>
            {choices.map((o) => {
              const selected = o.organizerId === organizer.organizerId;
              return (
                <Pressable
                  key={o.organizerId}
                  onPress={() => onChoose(o.organizerId)}
                  style={[styles.chip, selected && styles.chipSelected]}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                >
                  <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{o.organizerName}</Text>
                </Pressable>
              );
            })}
          </View>
        </>
      ) : (
        <Text style={styles.cardTitle}>{organizer.organizerName}</Text>
      )}
      <Text style={styles.body}>Post events and deals for students. Listings go live at once.</Text>
      <Pressable
        style={styles.primary}
        onPress={() => onOpen('NewListing', organizer.organizerId)}
        accessibilityRole="button"
      >
        <Text style={styles.primaryText}>New listing</Text>
      </Pressable>
      <Pressable
        style={styles.secondary}
        onPress={() => onOpen('MyListings', organizer.organizerId)}
        accessibilityRole="button"
      >
        <Text style={styles.secondaryText}>My listings</Text>
      </Pressable>
    </View>
  );
}

/** Dev builds only: the form and My listings on in-memory data, with simulated server errors. */
function TestDataCard({ onOpen }: { onOpen: (target: 'NewListing' | 'MyListings') => void }) {
  const repo = getFixtureListingRepository();
  const [simulated, setSimulated] = useState<ListingErrorCode | null>(repo.simulatedError);

  const choose = (code: ListingErrorCode | null) => {
    repo.simulateError(code);
    setSimulated(code);
  };

  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>Test data (dev only)</Text>
      <Text style={styles.body}>Kept in memory only and reset when the app restarts.</Text>
      <View style={styles.row}>
        <Pressable style={[styles.secondary, styles.flex]} onPress={() => onOpen('NewListing')} accessibilityRole="button">
          <Text style={styles.secondaryText}>New listing</Text>
        </Pressable>
        <Pressable style={[styles.secondary, styles.flex]} onPress={() => onOpen('MyListings')} accessibilityRole="button">
          <Text style={styles.secondaryText}>My listings</Text>
        </Pressable>
      </View>
      <Text style={styles.label}>Simulate a server error</Text>
      <View style={styles.chips}>
        {[null, ...LISTING_ERROR_CODES].map((code) => {
          const selected = simulated === code;
          return (
            <Pressable
              key={code ?? 'none'}
              onPress={() => choose(code)}
              style={[styles.chip, selected && styles.chipSelected]}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
            >
              <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{code ?? 'none'}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.background },
  content: { padding: 16, gap: 12 },
  title: { fontSize: fontSizes.s24, fontFamily: fonts.bold, color: C.text },
  spinner: { marginTop: 24 },
  card: { backgroundColor: C.surface, borderRadius: 10, borderWidth: 1, borderColor: C.border, padding: 16, gap: 10 },
  cardTitle: { fontSize: fontSizes.s16, fontFamily: fonts.semibold, color: C.text },
  label: { fontSize: fontSizes.s13, fontFamily: fonts.semibold, color: C.muted },
  body: { fontSize: fontSizes.s14, color: C.muted, lineHeight: 20 },
  row: { flexDirection: 'row', gap: 8 },
  flex: { flex: 1 },
  primary: { backgroundColor: C.maroon, borderRadius: 8, paddingVertical: 12, alignItems: 'center' },
  primaryText: { color: '#fff', fontSize: fontSizes.s16, fontFamily: fonts.semibold },
  secondary: { borderWidth: 1, borderColor: C.maroon, borderRadius: 8, paddingVertical: 10, alignItems: 'center' },
  secondaryText: { color: C.maroon, fontSize: fontSizes.s15, fontFamily: fonts.semibold },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: 1, borderColor: C.border, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 5 },
  chipSelected: { backgroundColor: C.maroonTint, borderColor: C.maroon },
  chipText: { fontSize: fontSizes.s13, color: C.text },
  chipTextSelected: { color: C.maroon, fontFamily: fonts.semibold },
});
