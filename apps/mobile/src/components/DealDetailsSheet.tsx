import { Text } from './AppText';
import { fonts, fontSizes } from '../constants/typography';
import React, { useEffect, useState } from 'react';
import { Linking, Modal, Pressable, ScrollView, StyleSheet, TouchableOpacity, View } from 'react-native';
import { Lucide } from '@react-native-vector-icons/lucide';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { DealListing } from '../types/listing';
import { dealDetailsView } from '../services/dealFeed';
import { openDirections } from '../utils/openDirections';
import { dealCategoryIcon } from './DealCard';

interface Props {
  /** The deal to show; null hides the sheet. */
  deal: DealListing | null;
  onClose: () => void;
}

/** Bottom sheet with a deal's terms, eligibility note, dates, place and link. */
export default function DealDetailsSheet({ deal, onClose }: Props) {
  const insets = useSafeAreaInsets();
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => setNotice(null), [deal?.dealId]);

  if (!deal) return null;
  const view = dealDetailsView(deal);

  const open = (action: () => Promise<unknown>, failure: string) => {
    setNotice(null);
    Promise.resolve()
      .then(action)
      .catch(() => setNotice(failure));
  };

  return (
    <Modal animationType="slide" transparent visible onRequestClose={onClose}>
      <View style={styles.overlay}>
        <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="Close" />
        <View style={[styles.sheet, { paddingBottom: insets.bottom + 24 }]}>
          <View style={styles.header}>
            <View style={styles.categoryBadge}>
              <Lucide name={dealCategoryIcon(view.categoryName)} size={12} color="#fff" />
              <Text style={styles.categoryText}>{view.categoryName.toUpperCase()}</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeButton} accessibilityRole="button" accessibilityLabel="Close">
              <Lucide name="x" size={22} color="#888" />
            </TouchableOpacity>
          </View>

          <ScrollView showsVerticalScrollIndicator={false}>
            <Text style={styles.title} accessibilityRole="header">
              {view.title}
            </Text>
            <Text style={styles.organizer}>{view.organizerName}</Text>
            <Text style={styles.validity}>{view.validity}</Text>
            <Text style={styles.muted}>{view.validRange} (New York time)</Text>

            <View style={styles.termsBox}>
              <Text style={styles.label}>Terms</Text>
              <Text style={styles.body}>{view.terms}</Text>
              {view.eligibilityNote ? (
                <>
                  <Text style={[styles.label, styles.spaced]}>Who it's for</Text>
                  <Text style={styles.body}>{view.eligibilityNote}</Text>
                </>
              ) : null}
            </View>

            {view.description ? <Text style={styles.body}>{view.description}</Text> : null}

            {view.place ? (
              <View style={styles.row}>
                <Lucide name="map-pin" size={16} color="#8B1A1A" />
                <Text style={[styles.body, styles.flex]}>{view.place}</Text>
                <TouchableOpacity
                  onPress={() => open(() => openDirections(view.place), "Couldn't open directions")}
                  accessibilityRole="link"
                  hitSlop={8}
                >
                  <Text style={styles.link}>Directions</Text>
                </TouchableOpacity>
              </View>
            ) : null}

            {view.listingUrl ? (
              <TouchableOpacity
                style={styles.primary}
                onPress={() => open(() => Linking.openURL(view.listingUrl as string), "Couldn't open the link")}
                accessibilityRole="link"
              >
                <Lucide name="external-link" size={16} color="#fff" />
                <Text style={styles.primaryText}>Open link</Text>
              </TouchableOpacity>
            ) : null}

            {notice ? (
              <Text style={styles.notice} accessibilityRole="alert">
                {notice}
              </Text>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'flex-end',
  },
  backdrop: {
    flex: 1,
  },
  sheet: {
    backgroundColor: '#fff',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 16,
    maxHeight: '85%',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12,
  },
  categoryBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#8B1A1A',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  categoryText: {
    color: '#fff',
    fontSize: fontSizes.s11,
    fontFamily: fonts.extrabold,
  },
  closeButton: {
    padding: 8,
  },
  title: {
    fontSize: fontSizes.s20,
    fontFamily: fonts.bold,
    color: '#1A1A1A',
  },
  organizer: {
    fontSize: fontSizes.s15,
    fontFamily: fonts.semibold,
    color: '#555',
    marginTop: 4,
  },
  validity: {
    fontSize: fontSizes.s14,
    fontFamily: fonts.semibold,
    color: '#8B1A1A',
    marginTop: 10,
  },
  muted: {
    fontSize: fontSizes.s13,
    color: '#888',
    marginTop: 2,
  },
  termsBox: {
    backgroundColor: '#F5F5F5',
    borderRadius: 14,
    padding: 16,
    marginVertical: 16,
  },
  label: {
    fontSize: fontSizes.s13,
    fontFamily: fonts.bold,
    color: '#1A1A1A',
    marginBottom: 4,
  },
  spaced: {
    marginTop: 12,
  },
  body: {
    fontSize: fontSizes.s14,
    color: '#444',
    lineHeight: 20,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 16,
  },
  flex: {
    flex: 1,
  },
  link: {
    fontSize: fontSizes.s14,
    fontFamily: fonts.semibold,
    color: '#8B1A1A',
  },
  primary: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#8B1A1A',
    paddingVertical: 12,
    borderRadius: 10,
    marginTop: 20,
  },
  primaryText: {
    color: '#fff',
    fontSize: fontSizes.s15,
    fontFamily: fonts.bold,
  },
  notice: {
    fontSize: fontSizes.s13,
    color: '#E53935',
    marginTop: 12,
    textAlign: 'center',
  },
});
