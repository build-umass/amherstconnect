import { Text } from '../AppText';
import { fonts, fontSizes } from '../../constants/typography';
import { Lucide } from '@react-native-vector-icons/lucide';
import React from 'react';
import {
  Alert,
  View,
  TouchableOpacity,
  StyleSheet,
} from 'react-native';
import type { Event } from '../../types/event';
import { openDirections } from '../../utils/openDirections';

export interface EventPreviewSheetProps {
  event: Event;
  walkLabel: string;
  onClose: () => void;
  onExpand: (eventId: string) => void;
}

export default function EventPreviewSheet({
  event,
  walkLabel,
  onClose,
  onExpand,
}: EventPreviewSheetProps) {
  return (
    <View style={styles.card}>
      <View style={styles.handle} />

      <View style={styles.topRow}>
        <Text style={styles.category}>{event.category}</Text>
        <TouchableOpacity
          onPress={onClose}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
        >
          <Lucide name="x" size={18} color="#aaa" />
        </TouchableOpacity>
      </View>

      <Text style={styles.title}>{event.title}</Text>

      <View style={{ gap: 6, marginBottom: 16 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Lucide name="clock" size={14} color="#555" />
          <Text style={styles.meta}>{event.time}</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Lucide name="map-pin" size={14} color="#555" />
          <Text style={styles.meta}>{event.location}</Text>
        </View>
        {walkLabel ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Lucide name="footprints" size={14} color="#555" />
            <Text style={styles.meta}>{walkLabel}</Text>
          </View>
        ) : null}
      </View>

      <View style={styles.actions}>
        <TouchableOpacity
          style={styles.outlineBtn}
          onPress={() => { void openDirections(event.location).catch(() => Alert.alert("Couldn't open directions")); }}
        >
          <Text style={styles.outlineBtnText}>Get Directions</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.solidBtn}
          onPress={() => onExpand(event.id)}
        >
          <Text style={styles.solidBtnText}>View Event →</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const MAROON = '#8B1A1A';

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#fff',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingBottom: 32,
    paddingTop: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.08,
    shadowRadius: 12,
    elevation: 10,
  },
  handle: {
    width: 40,
    height: 4,
    backgroundColor: '#e5e5e5',
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 16,
  },
  topRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  category: {
    fontSize: fontSizes.s11,
    fontFamily: fonts.bold,
    color: MAROON,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  closeBtn:  { fontSize: fontSizes.s18, color: '#aaa' },
  title:     { fontSize: fontSizes.s19, fontFamily: fonts.extrabold, color: '#1A1A1A', marginBottom: 8 },
  meta:      { fontSize: fontSizes.s12, color: '#555', marginBottom: 16, lineHeight: 18 },
  actions:   { flexDirection: 'row', gap: 12 },
  outlineBtn:     { flex: 1, borderWidth: 1.5, borderColor: MAROON, borderRadius: 14, paddingVertical: 13, alignItems: 'center' },
  outlineBtnText: { color: MAROON, fontFamily: fonts.bold, fontSize: fontSizes.s14 },
  solidBtn:       { flex: 1, backgroundColor: MAROON, borderRadius: 14, paddingVertical: 13, alignItems: 'center' },
  solidBtnText:   { color: '#fff', fontFamily: fonts.bold, fontSize: fontSizes.s14 },
});