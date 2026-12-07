import { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import type { DealListing } from '../types/listing';
import { getDealRepository } from '../services/deals';
import { MAX_DEAL_LIMIT } from '../services/supabaseDealRepository';

export interface UseDealsResult {
  /** null until the first load finishes. */
  deals: DealListing[] | null;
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
 * whole feed (up to MAX_DEAL_LIMIT); dealFeedView filters it on the phone.
 */
export function useDeals(): UseDealsResult {
  const [deals, setDeals] = useState<DealListing[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const request = useRef(0);

  const load = useCallback((pulled: boolean) => {
    const id = ++request.current;
    if (pulled) setRefreshing(true);
    getDealRepository()
      .listDeals({ limit: MAX_DEAL_LIMIT })
      .then((items) => {
        if (id !== request.current) return;
        setDeals(items);
        setLoadFailed(false);
      })
      .catch(() => {
        if (id === request.current) setLoadFailed(true);
      })
      .finally(() => {
        if (id === request.current) setRefreshing(false);
      });
  }, []);

  useFocusEffect(useCallback(() => load(false), [load]));

  const refresh = useCallback(() => load(true), [load]);
  const retry = useCallback(() => {
    setLoadFailed(false);
    load(false);
  }, [load]);

  return { deals, loadFailed, refreshing, refresh, retry };
}

export default useDeals;
