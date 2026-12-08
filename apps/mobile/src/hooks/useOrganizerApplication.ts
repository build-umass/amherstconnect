import { useCallback, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useAuth } from '../contexts/AuthContext';
import { getSupabase } from '../services/supabase';
import { loadMyOrganizerApplication, withdrawMyOrganizerApplication } from '../services/organizerApplicationRepository';
import { createOrganizerApplicationState, observeOrganizerApplicationStatus } from '../services/organizerApplicationState';

/** Used by both Profile and the status screen; route previews never establish current status. */
export function useOrganizerApplication() {
  const { user } = useAuth();
  const accountId = user?.id ?? null;
  const [store] = useState(() => createOrganizerApplicationState(loadMyOrganizerApplication));
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  useFocusEffect(useCallback(() => {
    store.setAccount(accountId);
    if (!accountId) return;
    return observeOrganizerApplicationStatus(store, accountId, {
      currentAppState: AppState.currentState ?? null,
      onAppStateChange(listener) {
        const subscription = AppState.addEventListener('change', listener);
        return () => subscription.remove();
      },
      onSessionChange(listener) {
        const { data } = getSupabase().auth.onAuthStateChange((event, session) => listener(event, session?.user.id ?? null));
        return () => data.subscription.unsubscribe();
      },
    });
  }, [accountId, store]));

  // Mask old data on the account-change render, before the focus effect runs.
  const current = snapshot.accountId === accountId ? snapshot : {
    accountId, application: null, loading: !!accountId, stale: false, error: null,
  };
  const withdraw = useCallback((applicationId: string) => {
    const state = store.getSnapshot();
    if (state.accountId !== accountId || state.loading || state.stale || state.error || state.application?.id !== applicationId
      || state.application.status !== 'pending') return;
    void store.runAction(id => withdrawMyOrganizerApplication(applicationId, id));
  }, [accountId, store]);

  return { ...current, refresh: store.refresh, withdraw };
}
