import { fonts, fontSizes } from '../../constants/typography';
import React, { useCallback, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '../../components/AppText';
import { useFocusEffect, useNavigation, useRoute } from '@react-navigation/native';
import type { RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { AuthStackParamList, OrganizerFlowParamList, ProfileStackParamList } from '../../types/navigation';
import { useAuth } from '../../contexts/AuthContext';
import { INTERESTS_ENABLED } from '../../constants/features';
import {
  ORGANIZER_STATUS_LABELS,
  type OrganizerApplicationRecord,
} from '../../services/organizerApplications';
import {
  loadMyOrganizerApplication,
  withdrawMyOrganizerApplication,
} from '../../services/organizerApplicationRepository';

type Nav = NativeStackNavigationProp<AuthStackParamList, 'OrganizerApplicationStatus'>
  & NativeStackNavigationProp<ProfileStackParamList, 'OrganizerApplicationStatus'>;
type StatusRoute = RouteProp<OrganizerFlowParamList, 'OrganizerApplicationStatus'>;

export default function OrganizerApplicationStatusScreen() {
  const navigation = useNavigation<Nav>();
  const route = useRoute<StatusRoute>();
  const { status: authStatus } = useAuth();
  const [application, setApplication] = useState<OrganizerApplicationRecord>(route.params.application);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const statusLabel = ORGANIZER_STATUS_LABELS[application.status];
  const submittedAt = new Date(application.submittedAt);
  const submittedLabel = Number.isNaN(submittedAt.valueOf())
    ? 'Date unavailable'
    : submittedAt.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const latest = await loadMyOrganizerApplication();
      if (latest) setApplication(latest);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not refresh application status.');
    } finally {
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(useCallback(() => {
    void refresh();
  }, [refresh]));

  function editOrReapply() {
    navigation.navigate('OrganizerApplication', { application });
  }

  function confirmWithdraw() {
    Alert.alert('Withdraw application?', 'Your application will be withdrawn. You can submit a new one later.', [
      { text: 'Keep application', style: 'cancel' },
      {
        text: 'Withdraw',
        style: 'destructive',
        onPress: () => {
          void withdrawMyOrganizerApplication(application.id).then(setApplication).catch(cause => {
            Alert.alert('Could not withdraw application', cause instanceof Error ? cause.message : 'Try again in a moment.');
          });
        },
      },
    ]);
  }

  const body = application.status === 'pending'
    ? 'Your application is with a reviewer. We’ll update this status when a decision is made.'
    : application.status === 'approved'
      ? 'Your organizer application has been approved. You can use the organizer tools available to your account.'
      : application.status === 'rejected'
        ? 'Your application was not approved. Review the note below, update your details, and submit a new application.'
        : application.status === 'withdrawn'
          ? 'You withdrew this application. You can submit a new application.'
          : 'Organizer access was removed and your listings are hidden. Contact Amherst Connect support if you have questions.';

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.card}>
        <Text style={styles.eyebrow}>ORGANIZER APPLICATION</Text>
        <Text style={styles.heading}>{statusLabel}</Text>
        <Text style={styles.organization}>{application.draft.organizationName}</Text>
        <Text style={styles.submitted}>Submitted {submittedLabel}</Text>
        <Text style={styles.body}>{body}</Text>
        {!!application.reviewerNote && (
          <View style={styles.reasonBox}>
            <Text style={styles.reasonTitle}>{application.status === 'revoked' ? 'Revocation note' : 'Reviewer note'}</Text>
            <Text style={styles.reason}>{application.reviewerNote}</Text>
          </View>
        )}
        {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}

        {application.status === 'pending' && (
          <>
            <TouchableOpacity style={styles.primary} onPress={editOrReapply}>
              <Text style={styles.primaryText}>Edit application</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.secondary} onPress={confirmWithdraw}>
              <Text style={styles.secondaryText}>Withdraw application</Text>
            </TouchableOpacity>
          </>
        )}
        {(application.status === 'rejected' || application.status === 'withdrawn') && (
          <TouchableOpacity style={styles.primary} onPress={editOrReapply}>
            <Text style={styles.primaryText}>{application.status === 'rejected' ? 'Edit and reapply' : 'Apply again'}</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity style={styles.refresh} onPress={() => void refresh()} disabled={refreshing}>
          {refreshing ? <ActivityIndicator color="#881c1c" /> : <Text style={styles.refreshText}>Refresh status</Text>}
        </TouchableOpacity>
      </View>

      {authStatus === 'onboarding' && (
        <TouchableOpacity
          style={styles.continueSetup}
          onPress={() => navigation.navigate(INTERESTS_ENABLED ? 'InterestSelection' : 'FinishOnboarding')}
        >
          <Text style={styles.continueSetupText}>Continue account setup</Text>
        </TouchableOpacity>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { backgroundColor: '#fff', flexGrow: 1, padding: 24 },
  card: { backgroundColor: '#fff', borderColor: '#e5e5e5', borderRadius: 16, borderWidth: 1, padding: 20 },
  eyebrow: { color: '#881c1c', fontSize: fontSizes.s12, fontFamily: fonts.bold, letterSpacing: 1, marginBottom: 10 },
  heading: { color: '#1a1a1a', fontSize: fontSizes.s24, fontFamily: fonts.bold, marginBottom: 6 },
  organization: { color: '#444', fontSize: fontSizes.s16, fontFamily: fonts.semibold, marginBottom: 8 },
  submitted: { color: '#777', fontSize: fontSizes.s13, marginBottom: 14 },
  body: { color: '#555', fontSize: fontSizes.s15, lineHeight: 23 },
  reasonBox: { backgroundColor: '#f7f7f7', borderRadius: 10, marginTop: 18, padding: 14 },
  reasonTitle: { color: '#333', fontSize: fontSizes.s14, fontFamily: fonts.bold, marginBottom: 5 },
  reason: { color: '#555', fontSize: fontSizes.s14, lineHeight: 21 },
  error: { color: '#8a1f1f', fontSize: fontSizes.s13, lineHeight: 20, marginTop: 12 },
  primary: { alignItems: 'center', backgroundColor: '#881c1c', borderRadius: 10, marginTop: 22, paddingVertical: 15 },
  primaryText: { color: '#fff', fontSize: fontSizes.s15, fontFamily: fonts.semibold },
  secondary: { alignItems: 'center', borderColor: '#881c1c', borderRadius: 10, borderWidth: 1, marginTop: 10, paddingVertical: 14 },
  secondaryText: { color: '#881c1c', fontSize: fontSizes.s15, fontFamily: fonts.semibold },
  refresh: { alignItems: 'center', marginTop: 18, minHeight: 42, justifyContent: 'center' },
  refreshText: { color: '#881c1c', fontSize: fontSizes.s14, fontFamily: fonts.semibold },
  continueSetup: { alignItems: 'center', backgroundColor: '#f4f4f4', borderRadius: 10, marginTop: 12, paddingVertical: 15 },
  continueSetupText: { color: '#881c1c', fontSize: fontSizes.s15, fontFamily: fonts.semibold },
});
