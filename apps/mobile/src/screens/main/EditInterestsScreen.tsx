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
import { useNavigation } from '@react-navigation/native';
import { useAuth } from '../../contexts/AuthContext';
import { getProfileRepository } from '../../services/profile';
import { INTERESTS } from '../../constants/interests';

const MAROON = '#881c1c';

export default function EditInterestsScreen() {
  const navigation = useNavigation();
  const { profile, setProfile } = useAuth();
  const [selected, setSelected] = useState<string[]>(profile?.interests ?? []);
  const [saving, setSaving] = useState(false);

  const toggle = (tag: string) => {
    setSelected((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
  };

  const handleSave = async () => {
    if (!profile) return;
    setSaving(true);
    try {
      setProfile(await getProfileRepository().updateInterests(selected));
      navigation.goBack();
    } catch (e: any) {
      Alert.alert('Error', e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={styles.container}>
      <Text style={styles.heading}>Edit Your Interests</Text>
      <Text style={styles.sub}>Tap to add or remove interests</Text>

      <View style={styles.tags}>
        {INTERESTS.map(({ label: tag }) => (
          <TouchableOpacity
            key={tag}
            style={[styles.tag, selected.includes(tag) && styles.tagSelected]}
            onPress={() => toggle(tag)}
          >
            <Text
              style={[
                styles.tagText,
                selected.includes(tag) && styles.tagTextSelected,
              ]}
            >
              {tag}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.primary, saving && { opacity: 0.6 }]}
          onPress={handleSave}
          disabled={saving}
        >
          {saving ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.primaryText}>Save</Text>
          )}
        </TouchableOpacity>
        <TouchableOpacity onPress={() => navigation.goBack()} disabled={saving}>
          <Text style={styles.cancel}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#fff',
    paddingHorizontal: 24,
    paddingTop: 24,
  },
  heading: { fontSize: fontSizes.s24, fontFamily: fonts.bold, marginBottom: 8 },
  sub: { fontSize: fontSizes.s15, color: '#666', marginBottom: 24 },
  tags: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  tag: {
    borderWidth: 1,
    borderColor: '#ddd',
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  tagSelected: { backgroundColor: MAROON, borderColor: MAROON },
  tagText: { fontSize: fontSizes.s14, color: '#333' },
  tagTextSelected: { color: '#fff' },
  actions: { marginTop: 'auto', paddingBottom: 40, gap: 16 },
  primary: {
    backgroundColor: MAROON,
    borderRadius: 10,
    paddingVertical: 16,
    alignItems: 'center',
  },
  primaryText: { color: '#fff', fontSize: fontSizes.s17, fontFamily: fonts.semibold },
  cancel: { textAlign: 'center', color: '#999', fontSize: fontSizes.s15 },
});
