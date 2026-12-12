import { fonts, fontSizes } from '../../constants/typography';
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text, TextInput } from '../../components/AppText';
import { useNavigation, useRoute } from '@react-navigation/native';
import type { RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { OrganizerFlowParamList } from '../../types/navigation';
import { useAuth } from '../../contexts/AuthContext';
import {
  organizerApplicationDraft,
  ORGANIZER_KINDS,
  POSTING_FREQUENCIES,
  validateOrganizerApplication,
  type OrganizerApplicationDraft,
  type OrganizerApplicationField,
} from '../../services/organizerApplications';
import { loadMyOrganizerApplication, saveMyOrganizerApplication } from '../../services/organizerApplicationRepository';

type Nav = NativeStackNavigationProp<OrganizerFlowParamList, 'OrganizerApplication'>;
type ApplicationRoute = RouteProp<OrganizerFlowParamList, 'OrganizerApplication'>;

export default function OrganizerApplicationScreen() {
  const navigation = useNavigation<Nav>();
  const route = useRoute<ApplicationRoute>();
  const { user } = useAuth();
  const [draft, setDraft] = useState<OrganizerApplicationDraft>(() => organizerApplicationDraft(route.params?.application, user?.id ?? null));
  const session = useRef({ accountId: user?.id, mounted: true });
  session.current.accountId = user?.id;
  useEffect(() => { session.current.mounted = true; return () => { session.current.mounted = false; }; }, []);
  const [errors, setErrors] = useState<Partial<Record<OrganizerApplicationField, string>>>({});
  const [submitting, setSubmitting] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [checkingApplication, setCheckingApplication] = useState(!route.params?.application);

  useEffect(() => {
    setCheckError(null);
    if (route.params?.application?.accountId === user?.id && route.params?.application) {
      setDraft(organizerApplicationDraft(route.params.application, user?.id ?? null));
      setCheckingApplication(false);
      return;
    }
    setCheckingApplication(true);
    setDraft(organizerApplicationDraft(undefined, user?.id ?? null));
    let current = true;
    loadMyOrganizerApplication(user?.id).then(application => {
      if (current && application) navigation.replace('OrganizerApplicationStatus', { application });
    }).catch(error => {
      if (current) setCheckError(error instanceof Error ? error.message : 'Could not check your application. Try again.');
    }).finally(() => {
      if (current) setCheckingApplication(false);
    });
    return () => { current = false; };
  }, [navigation, route.params?.application, user?.id, checkAttempt]);

  function update<K extends OrganizerApplicationField>(field: K, value: OrganizerApplicationDraft[K]) {
    setDraft(current => ({ ...current, [field]: value }));
    setErrors(current => ({ ...current, [field]: undefined }));
  }

  async function submit() {
    if (checkingApplication || checkError || submitting) return;
    if (!user?.email) {
      setErrors({ organizationName: 'Your signed-in account needs an email address to apply.' });
      return;
    }
    const nextErrors = validateOrganizerApplication(draft);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    const accountId = user.id;
    const currentSession = () => session.current.mounted && session.current.accountId === accountId;
    setSubmitting(true);
    try {
      const application = await saveMyOrganizerApplication(draft, route.params?.application, accountId);
      if (currentSession()) navigation.replace('OrganizerApplicationStatus', { application });
    } catch (error) {
      if (currentSession()) Alert.alert('Application not saved', error instanceof Error ? error.message : 'Try again in a moment.');
    } finally {
      if (currentSession()) setSubmitting(false);
    }
  }

  function field(label: string, name: Exclude<OrganizerApplicationField, 'termsAccepted' | 'plansEvents' | 'plansDeals'>, placeholder: string, multiline = false, maxLength?: number, keyboardType?: 'default' | 'url') {
    const value = draft[name];
    return (
      <View style={styles.field} key={name}>
        <Text style={styles.label}>{label}</Text>
        <TextInput
          accessibilityLabel={label}
          style={[styles.input, multiline && styles.multiline, errors[name] && styles.inputError]}
          value={value}
          onChangeText={text => update(name, text)}
          placeholder={placeholder}
          multiline={multiline}
          maxLength={maxLength}
          keyboardType={keyboardType === 'url' ? 'url' : 'default'}
          autoCapitalize={keyboardType === 'url' ? 'none' : 'sentences'}
          autoCorrect={keyboardType !== 'url'}
          textAlignVertical={multiline ? 'top' : 'center'}
        />
        {name === 'about' && <Text style={styles.counter}>{value.length}/500</Text>}
        {!!errors[name] && <Text style={styles.fieldError}>{errors[name]}</Text>}
      </View>
    );
  }

  return (
    <KeyboardAvoidingView style={styles.container} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
      {checkingApplication ? <View style={styles.loading}><ActivityIndicator color="#881c1c" /><Text style={styles.helper}>Checking your application…</Text></View> : null}
      {checkError ? <View style={styles.loading}>
        <Text accessibilityRole="alert">{checkError}</Text>
        <TouchableOpacity accessibilityRole="button" onPress={() => setCheckAttempt(value => value + 1)}>
          <Text style={styles.helper}>Try again</Text>
        </TouchableOpacity>
      </View> : null}
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.heading}>Apply as an organizer</Text>
        <Text style={styles.intro}>Tell us about your organization. We’ll review your application before you can publish listings.</Text>

        <View style={styles.privateContact}>
          <Text style={styles.label}>Private contact email</Text>
          <Text style={styles.privateEmail}>{user?.email ?? 'No email on this account'}</Text>
        </View>

        <Text style={styles.label}>Organization type</Text>
        <View style={styles.options}>
          {ORGANIZER_KINDS.map(option => {
            const selected = draft.organizationType === option.value;
            return (
              <TouchableOpacity
                key={option.value}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                onPress={() => update('organizationType', option.value)}
                style={[styles.option, selected && styles.optionSelected]}
              >
                <Text style={[styles.optionText, selected && styles.optionTextSelected]}>{option.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        {!!errors.organizationType && <Text style={styles.fieldError}>{errors.organizationType}</Text>}

        {field('Organization name', 'organizationName', 'Name of your organization')}
        {field('Contact name', 'contactName', 'Your name')}
        {field('Your role', 'contactRole', 'For example, president or owner')}
        {field('Affiliation link', 'affiliationUrl', 'https://example.edu/organization', false, undefined, 'url')}
        <Text style={styles.helper}>Use a public HTTPS page that helps us verify your affiliation.</Text>
        {field('Amherst address (optional)', 'amherstAddress', 'Street address or Amherst location')}
        {field('About your organization', 'about', 'What should users know about you?', true, 500)}
        <Text style={styles.label}>What do you plan to post?</Text>
        {(['plansEvents', 'plansDeals'] as const).map(name => (
          <TouchableOpacity key={name} accessibilityRole="checkbox" accessibilityLabel={name === 'plansEvents' ? 'Events' : 'Deals'}
            accessibilityState={{ checked: draft[name] }} onPress={() => update(name, !draft[name])}
            style={[styles.option, draft[name] && styles.optionSelected]}>
            <Text>{name === 'plansEvents' ? 'Events' : 'Deals'}{draft[name] ? ' ✓' : ''}</Text>
          </TouchableOpacity>
        ))}
        {!!errors.plansEvents && <Text style={styles.fieldError}>{errors.plansEvents}</Text>}
        <Text style={styles.label}>Estimated posting frequency</Text>
        <View style={styles.options}>
          {POSTING_FREQUENCIES.map(option => (
            <TouchableOpacity key={option.value} accessibilityRole="radio"
              accessibilityState={{ selected: draft.estimatedPostingFrequency === option.value }}
              onPress={() => update('estimatedPostingFrequency', option.value)}
              style={[styles.option, draft.estimatedPostingFrequency === option.value && styles.optionSelected]}>
              <Text>{option.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
        {!!errors.estimatedPostingFrequency && <Text style={styles.fieldError}>{errors.estimatedPostingFrequency}</Text>}

        <TouchableOpacity
          accessibilityRole="checkbox"
          accessibilityState={{ checked: draft.termsAccepted }}
          style={styles.termsRow}
          onPress={() => update('termsAccepted', !draft.termsAccepted)}
        >
          <View style={[styles.checkbox, draft.termsAccepted && styles.checkboxSelected]}>
            {draft.termsAccepted && <Text style={styles.checkmark}>✓</Text>}
          </View>
          <Text style={styles.termsText}>I agree to the organizer terms and confirm this information is accurate.</Text>
        </TouchableOpacity>
        {!!errors.termsAccepted && <Text style={styles.fieldError}>{errors.termsAccepted}</Text>}

        <TouchableOpacity style={styles.primary} onPress={() => void submit()} disabled={submitting || checkingApplication || !!checkError}>
          {submitting ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>{route.params?.application?.status === 'pending' ? 'Save application' : 'Submit application'}</Text>}
        </TouchableOpacity>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  loading: { alignItems: 'center', flexDirection: 'row', gap: 10, justifyContent: 'center', paddingTop: 14 },
  content: { paddingHorizontal: 24, paddingTop: 28, paddingBottom: 36 },
  heading: { color: '#1a1a1a', fontSize: fontSizes.s24, fontFamily: fonts.bold, marginBottom: 8 },
  intro: { color: '#666', fontSize: fontSizes.s15, lineHeight: 22, marginBottom: 24 },
  field: { marginTop: 18 },
  label: { color: '#282828', fontSize: fontSizes.s15, fontFamily: fonts.semibold, marginBottom: 8 },
  input: { borderColor: '#d8d8d8', borderRadius: 10, borderWidth: 1, color: '#222', fontSize: fontSizes.s16, paddingHorizontal: 14, paddingVertical: 12 },
  inputError: { borderColor: '#a51c30' },
  multiline: { minHeight: 92 },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  option: { borderColor: '#d8d8d8', borderRadius: 18, borderWidth: 1, paddingHorizontal: 13, paddingVertical: 9 },
  optionSelected: { backgroundColor: '#fdf2f2', borderColor: '#881c1c' },
  optionText: { color: '#444', fontSize: fontSizes.s14 },
  optionTextSelected: { color: '#881c1c', fontFamily: fonts.semibold },
  helper: { color: '#777', fontSize: fontSizes.s13, marginTop: 6 },
  privateContact: { backgroundColor: '#f7f7f7', borderRadius: 10, marginBottom: 8, padding: 14 },
  privateEmail: { color: '#222', fontSize: fontSizes.s15, fontFamily: fonts.semibold },
  counter: { color: '#777', fontSize: fontSizes.s12, textAlign: 'right', marginTop: 4 },
  fieldError: { color: '#8a1f1f', fontSize: fontSizes.s13, marginTop: 5 },
  termsRow: { alignItems: 'center', flexDirection: 'row', gap: 10, marginTop: 22 },
  checkbox: { alignItems: 'center', borderColor: '#888', borderRadius: 4, borderWidth: 1, height: 22, justifyContent: 'center', width: 22 },
  checkboxSelected: { backgroundColor: '#881c1c', borderColor: '#881c1c' },
  checkmark: { color: '#fff', fontFamily: fonts.bold },
  termsText: { color: '#444', flex: 1, fontSize: fontSizes.s14, lineHeight: 20 },
  primary: { alignItems: 'center', backgroundColor: '#881c1c', borderRadius: 10, marginTop: 24, minHeight: 50, justifyContent: 'center' },
  primaryText: { color: '#fff', fontSize: fontSizes.s16, fontFamily: fonts.semibold },
});
