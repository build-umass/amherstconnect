import { Text } from './AppText';
import { fonts, fontSizes } from '../constants/typography';
import React from 'react';
import { ScrollView, TouchableOpacity, StyleSheet } from 'react-native';
import type { DealCategoryChip } from '../services/dealFeed';

interface Props {
  chips: DealCategoryChip[];
  /** null is "All". */
  selected: string | null;
  onSelect: (slug: string | null) => void;
}

export default function DealCategoryFilterBar({ chips, selected, onSelect }: Props) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.container}
      style={styles.scrollView}
    >
      {chips.map((chip) => {
        const isActive = selected === chip.slug;
        return (
          <TouchableOpacity
            key={chip.slug ?? 'all'}
            style={[styles.chip, isActive && styles.chipActive]}
            onPress={() => onSelect(chip.slug)}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityState={{ selected: isActive }}
          >
            <Text style={[styles.chipText, isActive && styles.chipTextActive]}>{chip.label}</Text>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 6,
    gap: 8,
    flexDirection: 'row',
    alignItems: 'center',
  },
  scrollView: {
    flexGrow: 0,
    flexShrink: 1,
  },
  chip: {
    paddingHorizontal: 18,
    paddingVertical: 7,
    borderRadius: 20,
    borderWidth: 1.5,
    borderColor: '#E0E0E0',
    backgroundColor: '#fff',
  },
  chipActive: {
    backgroundColor: '#8B1A1A',
    borderColor: '#8B1A1A',
  },
  chipText: {
    fontSize: fontSizes.s14,
    fontFamily: fonts.semibold,
    color: '#444',
  },
  chipTextActive: {
    color: '#fff',
    fontFamily: fonts.bold,
  },
});
