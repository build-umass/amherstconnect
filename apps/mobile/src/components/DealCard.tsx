import { Text } from './AppText';
import { fonts, fontSizes } from '../constants/typography';

import React from 'react';
import { View, TouchableOpacity, StyleSheet } from 'react-native';
import { Lucide } from '@react-native-vector-icons/lucide';
import type { DealCardView } from '../services/dealFeed';

interface Props {
  deal: DealCardView;
  onPress: () => void;
}

/** Icons by category name: the event categories and the older seed names. */
const CATEGORY_ICONS = {
  'Food & Drink': 'utensils',
  'Arts & Culture': 'palette',
  'Sports & Recreation': 'trophy',
  'Talks & Lectures': 'mic',
  'Academic & Talks': 'mic',
  'Workshops & Classes': 'book-open',
  'Career & Networking': 'briefcase-business',
  Career: 'briefcase-business',
  'Health & Wellness': 'heart-pulse',
  Wellness: 'heart-pulse',
  'Social & Community': 'users',
  Community: 'users',
  Music: 'music',
} as const;

export function dealCategoryIcon(categoryName: string) {
  return CATEGORY_ICONS[categoryName as keyof typeof CATEGORY_ICONS] ?? 'tag';
}

const ACCENTS = {
  expiring: { color: '#F5A623', tint: '#FFF8EE' },
  upcoming: { color: '#6B6B6B', tint: '#F2F2F2' },
  current: { color: '#8B1A1A', tint: '#FFF0F0' },
};

export default function DealCard({ deal, onPress }: Props) {
  const accent = deal.expiringSoon ? ACCENTS.expiring : deal.upcoming ? ACCENTS.upcoming : ACCENTS.current;
  const byline = deal.place ? `${deal.organizerName} · ${deal.place}` : deal.organizerName;

  return (
    <TouchableOpacity
      style={[styles.card, { borderLeftColor: accent.color }]}
      onPress={onPress}
      activeOpacity={0.88}
      accessibilityRole="button"
      accessibilityLabel={`${deal.title}, ${deal.organizerName}, ${deal.validity}`}
      accessibilityHint="Shows the terms"
    >
      <View style={[styles.iconWrap, { backgroundColor: accent.tint }]}>
        <Lucide name={dealCategoryIcon(deal.categoryName)} size={22} color={accent.color} />
      </View>

      <View style={styles.content}>
        <View style={styles.topRow}>
          <Text style={[styles.categoryLabel, { color: accent.color }]}>{deal.categoryName.toUpperCase()}</Text>
          <View style={styles.expiry}>
            {deal.expiringSoon ? <Lucide name="alarm-clock" size={12} color="#E53935" /> : null}
            <Text style={deal.expiringSoon ? styles.expiryText : styles.endsText}>{deal.validity}</Text>
          </View>
        </View>

        <Text style={styles.title}>{deal.title}</Text>
        <Text style={styles.byline} numberOfLines={1}>
          {byline}
        </Text>
      </View>

      <Lucide name="chevron-right" size={20} color="#B0B0B0" />
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: '#fff',
    borderRadius: 16,
    marginHorizontal: 16,
    marginBottom: 10,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingRight: 10,
    paddingLeft: 13,
    borderLeftWidth: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
  },
  iconWrap: {
    width: 44,
    height: 44,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
    flexShrink: 0,
  },
  content: {
    flex: 1,
    marginRight: 6,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 3,
    flexWrap: 'wrap',
  },
  categoryLabel: {
    fontSize: fontSizes.s11,
    fontFamily: fonts.bold,
    letterSpacing: 0.5,
  },
  expiry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  expiryText: {
    fontSize: fontSizes.s11,
    fontFamily: fonts.semibold,
    color: '#E53935',
  },
  endsText: {
    fontSize: fontSizes.s11,
    color: '#888',
    fontFamily: fonts.semibold,
  },
  title: {
    fontSize: fontSizes.s15,
    fontFamily: fonts.bold,
    color: '#1A1A1A',
    lineHeight: 20,
  },
  byline: {
    fontSize: fontSizes.s13,
    color: '#888',
    marginTop: 2,
  },
});
