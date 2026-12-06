import { Text } from '../../components/AppText';
import { fonts, fontSizes } from '../../constants/typography';
import React, { useState } from 'react';
import {
  View,
  StyleSheet,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { useNavigation, useRoute, type RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { AuthStackParamList } from '../../types/navigation';
import { authService, AuthServiceError } from '../../services/auth';

type Nav = NativeStackNavigationProp<AuthStackParamList, 'ConfirmEmail'>;
type Route = RouteProp<AuthStackParamList, 'ConfirmEmail'>;

// Shown after signup when the project requires email confirmation (no session
// yet) and when login is refused for an unconfirmed email. Opening the link on
// this device signs the user in via the auth callback deep link.
export default function ConfirmEmailScreen() {
  const navigation = useNavigation<Nav>();
  const params = useRoute<Route>().params;
  const { email } = params;
  // From a refused login nothing has been sent yet, so offer to send rather
  // than claim a link is already waiting.
  const [sent, setSent] = useState(params.sent ?? true);
  const [resending, setResending] = useState(false);

  const handleResend = async () => {
    setResending(true);
    try {
      await authService.resendConfirmation(email);
      Alert.alert('Email sent', `We sent ${sent ? 'another' : 'a'} confirmation link to ${email}.`);
      setSent(true);
    } catch (e) {
      Alert.alert('Could not send email', e instanceof AuthServiceError ? e.message : 'Please try again.');
    } finally {
      setResending(false);
    }
  };

  return (
    <View style={styles.container}>
      <Text style={styles.heading}>{sent ? 'Check your email' : 'Confirm your email'}</Text>
      {sent ? (
        <Text style={styles.body}>
          We sent a confirmation link to <Text style={styles.email}>{email}</Text>. Open it on this
          device to finish creating your account.
        </Text>
      ) : (
        <Text style={styles.body}>
          <Text style={styles.email}>{email}</Text> hasn't been confirmed yet. Send a confirmation
          link, then open it on this device to finish creating your account.
        </Text>
      )}
      {sent && <Text style={styles.hint}>Didn't get it? Check your spam folder or send it again.</Text>}

      <TouchableOpacity style={[styles.secondary, !sent && styles.spaced]} onPress={handleResend} disabled={resending}>
        {resending ? (
          <ActivityIndicator color="#881c1c" />
        ) : (
          <Text style={styles.secondaryText}>{sent ? 'Resend email' : 'Send confirmation email'}</Text>
        )}
      </TouchableOpacity>

      <TouchableOpacity style={styles.primary} onPress={() => navigation.navigate('Login', { email })}>
        <Text style={styles.primaryText}>Continue to log in</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 24, paddingTop: 60 },
  heading: { fontSize: fontSizes.s24, fontFamily: fonts.bold, marginBottom: 16, color: '#1a1a1a' },
  body: { fontSize: fontSizes.s16, color: '#333', lineHeight: 23, marginBottom: 12 },
  email: { fontFamily: fonts.bold },
  hint: { fontSize: fontSizes.s14, color: '#777', marginBottom: 32 },
  secondary: { borderWidth: 1, borderColor: '#881c1c', borderRadius: 10, paddingVertical: 14, alignItems: 'center', marginBottom: 12, minHeight: 50, justifyContent: 'center' },
  spaced: { marginTop: 20 },
  secondaryText:{ color: '#881c1c', fontSize: fontSizes.s16, fontFamily: fonts.semibold },
  primary: { backgroundColor: '#881c1c', borderRadius: 10, paddingVertical: 16, alignItems: 'center' },
  primaryText: { color: '#fff', fontSize: fontSizes.s17, fontFamily: fonts.semibold },
});
