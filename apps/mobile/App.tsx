import React from 'react';
import { useFonts } from 'expo-font';
import {
  OpenSans_400Regular,
  OpenSans_600SemiBold,
  OpenSans_700Bold,
  OpenSans_800ExtraBold,
} from '@expo-google-fonts/open-sans';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AuthProvider } from './src/contexts/AuthContext';
import { usePushDeviceRegistration } from './src/hooks/usePushDeviceRegistration';
import AppNavigator from './src/navigation/AppNavigator';

// Registers this device for push notifications while a user is signed in.
function PushDeviceRegistration() {
  usePushDeviceRegistration();
  return null;
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts({
    OpenSans_400Regular,
    OpenSans_600SemiBold,
    OpenSans_700Bold,
    OpenSans_800ExtraBold,
  });

  if (fontError) throw fontError;
  if (!fontsLoaded) return null;

  return (
    <SafeAreaProvider>
      <AuthProvider>
        <PushDeviceRegistration />
        <AppNavigator />
      </AuthProvider>
    </SafeAreaProvider>
  );
}
