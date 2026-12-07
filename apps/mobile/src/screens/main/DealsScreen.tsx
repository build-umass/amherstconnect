import { Text, TextInput } from '../../components/AppText';
import { fonts, fontSizes } from '../../constants/typography';
import { Lucide } from '@react-native-vector-icons/lucide';
import React, { useEffect, useState } from 'react';
import {
  View,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  StyleSheet,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import DealCard from '../../components/DealCard';
import DealCategoryFilterBar from '../../components/DealCategoryFilterBar';
import DealDetailsSheet from '../../components/DealDetailsSheet';
import { useDeals } from '../../hooks/useDeals';
import { dealCardView, dealFeedView, type DealCategoryChip } from '../../services/dealFeed';
import type { DealListing } from '../../types/listing';

export default function DealsScreen() {
  const insets = useSafeAreaInsets();
  const [categorySlug, setCategorySlug] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [categoryChips, setCategoryChips] = useState<DealCategoryChip[]>([{ slug: null, label: 'All' }]);
  const [selectedDeal, setSelectedDeal] = useState<DealListing | null>(null);
  const { deals, loadedFilters, loadFailed, refreshing, refresh, retry } = useDeals({ categorySlug, search: debouncedSearch });

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const now = new Date();
  const view = dealFeedView({ deals, loadFailed, filter: { categorySlug, search: searchQuery } }, now);
  const { body } = view;

  useEffect(() => {
    const loadedUnfiltered = loadedFilters !== null && loadedFilters.categorySlug === null && loadedFilters.search === '';
    if (loadedUnfiltered && categorySlug === null && debouncedSearch.trim() === '' && deals !== null) {
      setCategoryChips((current) =>
        current.length === view.chips.length && current.every((chip, index) =>
          chip.slug === view.chips[index].slug && chip.label === view.chips[index].label,
        ) ? current : view.chips,
      );
    }
  }, [categorySlug, debouncedSearch, deals, loadedFilters, view.chips]);

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Deals & Discounts</Text>
      </View>

      {/* Search Bar */}
      <View style={styles.searchContainer}>
        <Lucide name="search" size={18} color="#888888" />
        <TextInput
          style={styles.searchInput}
          placeholder="Search deals..."
          placeholderTextColor="#B0B0B0"
          value={searchQuery}
          onChangeText={setSearchQuery}
          returnKeyType="search"
          clearButtonMode="while-editing"
          accessibilityLabel="Search deals"
        />
      </View>

      {/* Category Filter Bar */}
      <DealCategoryFilterBar chips={categoryChips} selected={view.selectedSlug} onSelect={setCategorySlug} />

      {/* Scroll content*/}
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 24 }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          deals !== null ? <RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor="#8B1A1A" /> : undefined
        }
      >
        {view.notice ? <Text style={styles.notice}>{view.notice}</Text> : null}

        {body.kind === 'loading' ? (
          <View style={styles.centerContainer}>
            <ActivityIndicator color="#F5A623" size="large" />
          </View>
        ) : body.kind === 'error' ? (
          <View style={styles.centerContainer}>
            <Lucide name="circle-alert" size={28} color="#B0B0B0" />
            <Text style={styles.emptyText}>{body.message}</Text>
            <TouchableOpacity style={styles.retryButton} onPress={retry} accessibilityRole="button">
              <Text style={styles.retryText}>Try again</Text>
            </TouchableOpacity>
          </View>
        ) : body.kind === 'empty' ? (
          <View style={styles.centerContainer}>
            <Text style={styles.emptyText}>{body.message}</Text>
          </View>
        ) : (
          body.sections.map((section) => (
            <View key={section.key}>
              <Text style={styles.sectionTitle} accessibilityRole="header">
                {section.title}
              </Text>
              {section.deals.map((deal) => (
                <DealCard key={deal.dealId} deal={dealCardView(deal, now)} onPress={() => setSelectedDeal(deal)} />
              ))}
            </View>
          ))
        )}
      </ScrollView>

      <DealDetailsSheet deal={selectedDeal} onClose={() => setSelectedDeal(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F7F7F7',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 8,
  },
  headerTitle: {
    fontSize: fontSizes.s20,
    fontFamily: fonts.extrabold,
    color: '#1A1A1A',
    letterSpacing: -0.3,
  },
  // Search: no top margin
  searchContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#fff',
    marginHorizontal: 16,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderWidth: 1,
    borderColor: '#EBEBEB',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.04,
    shadowRadius: 4,
    elevation: 2,
  },
  searchIcon: {
    fontSize: fontSizes.s14,
    marginRight: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: fontSizes.s15,
    color: '#1A1A1A',
    paddingVertical: 0,
  },
  sectionTitle: {
    fontSize: fontSizes.s17,
    fontFamily: fonts.bold,
    color: '#1A1A1A',
    marginHorizontal: 16,
    marginBottom: 8,
    marginTop: 4,
  },
  scrollView: {
    flex: 1,
  },

  scrollContent: {
    paddingTop: 0,
  },
  centerContainer: {
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 60,
  },
  emptyText: {
    fontSize: fontSizes.s15,
    color: '#999',
    fontFamily: fonts.semibold,
    textAlign: 'center',
    marginTop: 8,
    paddingHorizontal: 32,
  },
  notice: {
    fontSize: fontSizes.s13,
    color: '#888',
    marginHorizontal: 16,
    marginBottom: 8,
  },
  retryButton: {
    marginTop: 14,
    borderWidth: 1,
    borderColor: '#8B1A1A',
    borderRadius: 10,
    paddingHorizontal: 18,
    paddingVertical: 9,
  },
  retryText: {
    color: '#8B1A1A',
    fontSize: fontSizes.s14,
    fontFamily: fonts.bold,
  },
});
