import type { OrganizerApplicationRecord } from './organizerApplications';

export interface ApplicationSnapshot {
  accountId: string | null;
  application: OrganizerApplicationRecord | null;
  loading: boolean;
  stale: boolean;
  error: string | null;
}

/** Account-scoped status; late reads/actions cannot replace a newer session or request. */
export function createOrganizerApplicationState(load: (accountId: string) => Promise<OrganizerApplicationRecord | null>) {
  let state: ApplicationSnapshot = { accountId: null, application: null, loading: false, stale: false, error: null };
  let generation = 0;
  const listeners = new Set<() => void>();
  const emit = (next: ApplicationSnapshot) => { state = next; listeners.forEach(listener => listener()); };
  const setAccount = (accountId: string | null) => {
    if (accountId === state.accountId) return;
    generation++;
    emit({ accountId, application: null, loading: !!accountId, stale: false, error: null });
  };
  const invalidate = () => {
    generation++;
    emit({ ...state, loading: false, stale: !!state.application });
  };
  async function request(operation: (accountId: string) => Promise<OrganizerApplicationRecord | null>) {
    const accountId = state.accountId;
    if (!accountId) return;
    const ticket = ++generation;
    emit({ ...state, loading: true, error: null, stale: !!state.application });
    try {
      const application = await operation(accountId);
      if (generation !== ticket || state.accountId !== accountId) return;
      if (application && application.accountId !== accountId) throw new Error('The application belongs to another account. Refresh to try again.');
      emit({ accountId, application, loading: false, stale: false, error: null });
    } catch (error) {
      if (generation !== ticket || state.accountId !== accountId) return;
      emit({ ...state, loading: false, stale: !!state.application,
        error: error instanceof Error ? error.message : 'Could not refresh your application. Try again.' });
    }
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setAccount,
    invalidate,
    refresh: () => request(load),
    runAction: request,
  };
}

export type OrganizerApplicationState = ReturnType<typeof createOrganizerApplicationState>;

interface StatusObservers {
  currentAppState: string | null;
  onAppStateChange(listener: (state: string) => void): () => void;
  onSessionChange(listener: (event: string, accountId: string | null) => void): () => void;
}

/** Attach only while the screen is focused. Supabase callbacks must not await Auth calls. */
export function observeOrganizerApplicationStatus(store: OrganizerApplicationState, accountId: string, observers: StatusObservers) {
  let active = true;
  let foreground = observers.currentAppState === null || observers.currentAppState === 'active';
  store.setAccount(accountId);
  if (foreground) void store.refresh();
  const removeAppState = observers.onAppStateChange(next => {
    if (!active) return;
    const wasForeground = foreground;
    foreground = next === 'active';
    if (!foreground) store.invalidate();
    else if (!wasForeground) void store.refresh();
  });
  const removeSession = observers.onSessionChange((event, nextAccountId) => {
    if (!active) return;
    const sameAccount = store.getSnapshot().accountId === nextAccountId;
    store.setAccount(nextAccountId);
    if (event === 'INITIAL_SESSION' && sameAccount) return;
    store.invalidate();
    // Defer network/Auth work until Supabase releases its session lock.
    queueMicrotask(() => { if (active && foreground) void store.refresh(); });
  });
  return () => {
    active = false;
    removeAppState();
    removeSession();
    store.invalidate();
  };
}
