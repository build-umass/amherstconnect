import { Text } from './AppText';
import { fonts, fontSizes } from '../constants/typography';
import React from 'react';
import {
  ScrollView,
  TouchableOpacity,
  StyleSheet,
} from 'react-native';
import { EventCategory } from '../types/event';

interface Props {
  /** The chips to show, e.g. 'All' plus the agreed categories from mapEvents. */
  categories: EventCategory[];
  selected: EventCategory;
  onSelect: (category: EventCategory) => void;
}

export default function CategoryFilterBar({ selected, onSelect, categories }: Props) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.container}
    >
      {categories.map((category) => {
        const isActive = selected === category;
        return (
          <TouchableOpacity
            key={category}
            style={[styles.chip, isActive && styles.chipActive]}
            onPress={() => onSelect(category)}
            activeOpacity={0.7}
          >
            <Text style={[styles.chipText, isActive && styles.chipTextActive]}>
              {category}
            </Text>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: 20,
    paddingVertical: 4,
    gap: 8,
    flexDirection: 'row',
    alignItems: 'center',
  },
  chip: {
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: '#D0D0D0',
    backgroundColor: '#fff',
  },
  chipActive: {
    backgroundColor: '#8B1A1A',
    borderColor: '#8B1A1A',
  },
  chipText: {
    fontSize: fontSizes.s13,
    fontFamily: fonts.semibold,
    color: '#333',
  },
  chipTextActive: {
    color: '#fff',
    fontFamily: fonts.bold,
  },
});
