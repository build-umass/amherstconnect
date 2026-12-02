import { headerTitleStyle, headerBackTitleStyle } from '../constants/typography';
import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { AuthStackParamList } from '../types/navigation';
import WelcomeScreen from '../screens/auth/WelcomeScreen';
import RoleSelectionScreen from '../screens/auth/RoleSelectionScreen';
import SignUpScreen from '../screens/auth/SignUpScreen';
import LoginScreen from '../screens/auth/LoginScreen';
import InterestSelectionScreen from '../screens/auth/InterestSelectionScreen';
import ConfirmEmailScreen from '../screens/auth/ConfirmEmailScreen';
import FinishOnboardingScreen from '../screens/auth/FinishOnboardingScreen';
import OrganizerApplicationScreen from '../screens/auth/OrganizerApplicationScreen';
import OrganizerApplicationStatusScreen from '../screens/auth/OrganizerApplicationStatusScreen';
import { INTERESTS_ENABLED } from '../constants/features';

const Stack = createNativeStackNavigator<AuthStackParamList>();
const STEPS = INTERESTS_ENABLED ? 3 : 2;

export default function AuthStack({ initialRoute }: { initialRoute?: keyof AuthStackParamList }) {
  return (
    <Stack.Navigator initialRouteName={initialRoute ?? 'Welcome'} screenOptions={{ headerShown: false, headerTitleStyle, headerBackTitleStyle }}>
      <Stack.Screen name="Welcome" component={WelcomeScreen} />
      <Stack.Screen name="RoleSelection" component={RoleSelectionScreen} options={{ headerShown: true, title: `Step 1 of ${STEPS}` }} />
      <Stack.Screen name="SignUp" component={SignUpScreen} options={{ headerShown: true, title: `Step 2 of ${STEPS}` }} />
      <Stack.Screen name="Login" component={LoginScreen} options={{ headerShown: true, title: 'Log In' }} />
      <Stack.Screen name="ConfirmEmail" component={ConfirmEmailScreen} options={{ headerShown: true, title: 'Confirm Email' }} />
      <Stack.Screen name="FinishOnboarding" component={FinishOnboardingScreen} />
      <Stack.Screen name="OrganizerApplication" component={OrganizerApplicationScreen} options={{ headerShown: true, title: 'Organizer application' }} />
      <Stack.Screen name="OrganizerApplicationStatus" component={OrganizerApplicationStatusScreen} options={{ headerShown: true, title: 'Application status' }} />
      <Stack.Screen name="InterestSelection" component={InterestSelectionScreen} options={{ headerShown: true, title: 'Step 3 of 3' }} />
    </Stack.Navigator>
  );
}
