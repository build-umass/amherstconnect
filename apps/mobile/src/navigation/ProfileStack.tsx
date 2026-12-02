import { headerTitleStyle, headerBackTitleStyle } from '../constants/typography';
import React from 'react';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import type { ProfileStackParamList } from '../types/navigation';
import ProfileScreen from '../screens/main/ProfileScreen';
import SettingsScreen from '../screens/main/SettingsScreen';
import EditInterestsScreen from '../screens/main/EditInterestsScreen';
import EventDetailScreen from '../screens/main/EventDetailScreen';
import OrganizerApplicationScreen from '../screens/auth/OrganizerApplicationScreen';
import OrganizerApplicationStatusScreen from '../screens/auth/OrganizerApplicationStatusScreen';

const Stack = createNativeStackNavigator<ProfileStackParamList>();

export default function ProfileStack() {
  return (
    <Stack.Navigator screenOptions={{ headerShown: false, headerTitleStyle, headerBackTitleStyle }}>
      <Stack.Screen name="ProfileHome" component={ProfileScreen} />
      <Stack.Screen name="OrganizerApplication" component={OrganizerApplicationScreen} options={{ headerShown: true, title: 'Organizer application' }} />
      <Stack.Screen name="OrganizerApplicationStatus" component={OrganizerApplicationStatusScreen} options={{ headerShown: true, title: 'Application status' }} />
      <Stack.Screen
        name="Settings"
        component={SettingsScreen}
        options={{ headerShown: true, title: 'Settings' }}
      />
      <Stack.Screen
        name="EditInterests"
        component={EditInterestsScreen}
        options={{ headerShown: true, title: 'Edit Interests' }}
      />
      <Stack.Screen name="EventDetail" component={EventDetailScreen} />
    </Stack.Navigator>
  );
}
