import { headerTitleStyle, headerBackTitleStyle } from '../constants/typography';
import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { OrganizerStackParamList } from '../types/navigation';
import OrganizerHomeScreen from '../screens/organizer/OrganizerHomeScreen';
import NewListingScreen from '../screens/organizer/NewListingScreen';

const Stack = createNativeStackNavigator<OrganizerStackParamList>();

/** Organizer tab: home, then the New listing form. */
export default function OrganizerStack() {
  return (
    <Stack.Navigator screenOptions={{ headerTitleStyle, headerBackTitleStyle }}>
      <Stack.Screen name="OrganizerHome" component={OrganizerHomeScreen} options={{ headerShown: false }} />
      <Stack.Screen name="NewListing" component={NewListingScreen} options={{ title: '', headerShadowVisible: false }} />
    </Stack.Navigator>
  );
}
