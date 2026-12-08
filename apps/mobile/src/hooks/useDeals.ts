import { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import type { DealListing } from '../types/listing';
import { getDealRepository } from '../services/deals';
import { listAllDeals } from '../services/supabaseDealRepository';

export interface UseDealsResult {
  /** null until the first load finishes. */
  deals: DealListing[] | null;
  /** Filters associated with the most recently completed successful load. */
  loadedFilters: { categorySlug: string | null; search: string } | null;
  /** Whether the latest load failed. */
  loadFailed: boolean;
  /** A pull-to-refresh is running. */
  refreshing: boolean;
  /** Pull-to-refresh: keeps the current list while it reloads. */
  refresh: () => void;
  /** From the error state: back to the spinner, then reload. */
  retry: () => void;
}

/**
 * The deals students can see, reloaded on every visit to the tab. Loads the
 * feed with server-side category/search filters, reading every RPC page.
 */
export function useDeals(filters: { categorySlug: string | null; search: string }): UseDealsResult {
  const [deals, setDeals] = useState<DealListing[] | null>(null);
  const [loadedFilters, setLoadedFilters] = useState<UseDealsResult['loadedFilters']>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const request = useRef(0);

  const load = useCallback((pulled: boolean) => {
    const id = ++request.current;
    if (pulled) setRefreshing(true);
    listAllDeals(getDealRepository(), {
      categorySlugs: filters.categorySlug ? [filters.categorySlug] : undefined,
      search: filters.search,
    })
      .then((items) => {
        if (id !== request.current) return;
        setDeals(items);
        setLoadedFilters({ categorySlug: filters.categorySlug, search: filters.search.trim() });
        setLoadFailed(false);
      })
      .catch(() => {
        if (id === request.current) setLoadFailed(true);
      })
      .finally(() => {
        if (id === request.current) setRefreshing(false);
      });
  }, [filters.categorySlug, filters.search]);

  useFocusEffect(useCallback(() => load(false), [load]));

  const refresh = useCallback(() => load(true), [load]);
  const retry = useCallback(() => {
    setLoadFailed(false);
    load(false);
  }, [load]);

  return { deals, loadedFilters, loadFailed, refreshing, refresh, retry };
}

export default useDeals;
