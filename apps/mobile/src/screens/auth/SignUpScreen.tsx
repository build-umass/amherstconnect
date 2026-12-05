import { Text, TextInput } from '../../components/AppText';
import { fonts, fontSizes } from '../../constants/typography';
import React, { useState } from 'react';
import {
  View,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { useHeaderHeight } from '@react-navigation/elements';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { AuthStackParamList } from '../../types/navigation';
import { useAuth } from '../../contexts/AuthContext';
import { authService, AuthServiceError, toAuthError } from '../../services/auth';
import GoogleSignInButton from '../../components/GoogleSignInButton';

type Nav = NativeStackNavigationProp<AuthStackParamList, 'SignUp'>;

export default function SignUpScreen() {
  const navigation = useNavigation<Nav>();
  const headerHeight = useHeaderHeight();
  const { setOnboardingSignUp, signInWithGoogle, onboardingData } = useAuth();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError] = useState<AuthServiceError | null>(null);
  const busy = loading || googleLoading;

  // Flag a mismatch once the confirmation diverges from the password, but not
  // while it is still a correct prefix the user is partway through typing.
  const passwordsMatch = password === confirmPassword;
  const showMismatch =
    !!confirmPassword && !passwordsMatch &&
    (!password.startsWith(confirmPassword) || confirmPassword.length >= password.length);

  const canSubmit = !!name.trim() && !!email.trim() && !!password && passwordsMatch && !busy;

  const handleEmailSignUp = async () => {
    if (!canSubmit) return;
    setError(null);
    setLoading(true);
    try {
      setOnboardingSignUp(name.trim(), email);
      const result = await authService.signUp(email, password, name);
      if (result.status === 'confirmation_required') {
        navigation.navigate('ConfirmEmail', { email: result.email });
      }
      // signed_in: AuthContext receives SIGNED_IN, finds no profile, and
      // AppNavigator remounts the stack to finish onboarding.
    } catch (e) {
      setError(toAuthError(e));
    } finally {
      setLoading(false);
    }
  };

  const handleGoogle = async () => {
    setError(null);
    setGoogleLoading(true);
    try {
      // The role from step 1 goes to whichever Google account signs in. A new
      // account finishes onboarding; a returning one enters the app.
      await signInWithGoogle({ keepOnboardingDraft: true });
    } catch (e) {
      setError(toAuthError(e));
    } finally {
      setGoogleLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'android' ? 'height' : 'padding'}
      keyboardVerticalOffset={headerHeight}
    >
      <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">
        <Text style={styles.heading}>Create your account</Text>
        <Text style={styles.accountType}>
          {onboardingData.role === 'organizer'
            ? 'Organizer account — your application follows account creation and remains available from Profile.'
            : 'User account'}
        </Text>

        <TextInput
          style={styles.input}
          placeholder="Name"
          value={name}
          onChangeText={setName}
          autoComplete="name"
          textContentType="name"
          maxLength={100}
          editable={!busy}
        />
        <TextInput
          style={styles.input}
          placeholder="Email"
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
          textContentType="emailAddress"
          editable={!busy}
        />
        <TextInput
          style={styles.input}
          placeholder="Password"
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          autoComplete="new-password"
          textContentType="newPassword"
          editable={!busy}
        />
        <TextInput
          style={[styles.input, showMismatch && styles.inputError]}
          placeholder="Confirm password"
          value={confirmPassword}
          onChangeText={setConfirmPassword}
          secureTextEntry
          autoComplete="new-password"
          textContentType="newPassword"
          editable={!busy}
          onSubmitEditing={handleEmailSignUp}
        />
        {showMismatch && <Text style={styles.fieldError}>Passwords don't match.</Text>}

        {error && (
          <View style={styles.errorBox} accessibilityRole="alert">
            <Text style={styles.errorText}>{error.message}</Text>
          </View>
        )}

        <TouchableOpacity
          style={[styles.primary, !canSubmit && styles.primaryDisabled]}
          onPress={handleEmailSignUp}
          disabled={!canSubmit}
        >
          {loading ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Sign Up</Text>}
        </TouchableOpacity>

        <GoogleSignInButton mode="signUp" onPress={handleGoogle} loading={googleLoading} disabled={busy} />

        <TouchableOpacity onPress={() => navigation.navigate('Login')} style={styles.link} disabled={busy}>
          <Text style={styles.linkText}>Already have an account? Log in</Text>
        </TouchableOpacity>
        </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  form: { paddingHorizontal: 24, paddingTop: 60, paddingBottom: 24 },
  heading: { fontSize: fontSizes.s24, fontFamily: fonts.bold, marginBottom: 24 },
  accountType: { color: '#666', fontSize: fontSizes.s14, lineHeight: 20, marginTop: -14, marginBottom: 18 },
  input: { borderWidth: 1, borderColor: '#ddd', borderRadius: 10, padding: 14, fontSize: fontSizes.s16, marginBottom: 12 },
  inputError: { borderColor: '#c0392b' },
  fieldError: { color: '#8a1f1f', fontSize: fontSizes.s14, marginTop: -6, marginBottom: 12 },
  errorBox: { backgroundColor: '#fdf2f2', borderRadius: 10, padding: 12, marginBottom: 12 },
  errorText: { color: '#8a1f1f', fontSize: fontSizes.s14 },
  primary: { backgroundColor: '#881c1c', borderRadius: 10, paddingVertical: 16, alignItems: 'center', marginTop: 8 },
  primaryDisabled: { opacity: 0.5 },
  primaryText: { color: '#fff', fontSize: fontSizes.s17, fontFamily: fonts.semibold },
  link: { alignItems: 'center', marginTop: 16 },
  linkText: { color: '#881c1c', fontSize: fontSizes.s15 },
});
