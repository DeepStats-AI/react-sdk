import { createContext, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { DeepStatsClient, DEFAULT_TIMEOUT_MS, MAX_PENDING_EVENTS } from './client.js';
import type { Config } from './types.js';

type ExperimentHandle = ReturnType<DeepStatsClient['getExperiment']>;

export interface ExperimentState {
  handle: ExperimentHandle | null;
  variant: string | null;
  loading: boolean;
  ready: boolean;
  error: Error | null;
}

export interface DeepStatsClientContextValue {
  client: DeepStatsClient | null;
  experiments: Record<string, ExperimentState>;
  ensureExperiment: (experimentKey: string) => Promise<void> | undefined;
  /** Set until the client exists: returns a promise that resolves once it does. */
  waitForClient: (() => Promise<void>) | null;
  logEvent: (event: string, payload?: Record<string, any>) => Promise<void>;
  currentUserId: string | null;
}

function stableKey(value: unknown): string {
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, (_k, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : v
    );
  } catch {
    return String(Math.random()); // unserialisable: fall back to always-new
  }
}

const DeepStatsClientContext = createContext<DeepStatsClientContextValue | undefined>(undefined);

// Starts the client before the browser paints, so a saved variant can show without
// its placeholder first. React 18 warns about layout effects on the server.
const useStartupEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const DEFAULT_EXPERIMENT_STATE: ExperimentState = {
  handle: null,
  variant: null,
  loading: false,
  ready: false,
  error: null,
};

export interface DeepStatsProviderProps extends Config {
  children: ReactNode;
  loadingComponent?: ReactNode;
}

/**
 * Thrown while rendering on the server, where the visitor's variant isn't known.
 * React then puts the nearest <Suspense> fallback in the HTML and renders the
 * children in the browser. The digest is the one Next.js uses for this on
 * purpose, so it isn't reported as an error.
 */
class ClientOnlyError extends Error {
  digest = 'BAILOUT_TO_CLIENT_SIDE_RENDERING';
  constructor() {
    super('DeepStats: experiments are assigned in the browser.');
  }
}

export function DeepStatsProvider(props: DeepStatsProviderProps) {
  const {
    children,
    apiKey,
    user,
    experimentKey,
    networkConfig,
    environment,
    loggingEnabled,
    disableStorage,
    timeoutMs,
    loadingComponent,
    consent,
  } = props;
  // Passing `consent={undefined}` means "still being read". Leaving it out means
  // the site doesn't use it.
  const usesConsent = 'consent' in props;
  const [client, setClient] = useState<DeepStatsClient | null>(null);
  const [experiments, setExperiments] = useState<Record<string, ExperimentState>>({});
  const [consentTimedOut, setConsentTimedOut] = useState(false);
  const consentKnownRef = useRef(false);
  if (!usesConsent || consent !== undefined || consentTimedOut) consentKnownRef.current = true;
  const waitingForConsent = !consentKnownRef.current;
  const clientRef = useRef<DeepStatsClient | null>(null);
  const inflightRef = useRef<Record<string, Promise<void>>>({});
  const experimentsRef = useRef(experiments);
  experimentsRef.current = experiments;

  useStartupEffect(() => {
    clientRef.current = client;
  }, [client]);

  // Lets `useExperiment` suspend until the client exists.
  const clientReadyRef = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null);
  const waitForClient = useCallback((): Promise<void> => {
    if (!clientReadyRef.current) {
      let resolve = () => {};
      const promise = new Promise<void>((r) => (resolve = r));
      clientReadyRef.current = { promise, resolve };
    }
    return clientReadyRef.current.promise;
  }, []);
  // Events logged before the client exists, e.g. a click during start-up.
  const earlyEventsRef = useRef<{ event: string; metadata?: Record<string, any>; timestamp: string }[]>([]);

  useStartupEffect(() => {
    if (!client) return;
    clientReadyRef.current?.resolve();
    clientReadyRef.current = null;
    for (const { event, metadata, timestamp } of earlyEventsRef.current.splice(0)) {
      client.logEvent(event, metadata, timestamp).catch((err) => {
        console.warn(`DeepStats: sending early event "${event}" failed`, err);
      });
    }
  }, [client]);

  // Don't hold experiments back for ever if the site never says what was chosen.
  useEffect(() => {
    if (!waitingForConsent || timeoutMs === 0) return;
    const timer = setTimeout(() => setConsentTimedOut(true), timeoutMs ?? DEFAULT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waitingForConsent, timeoutMs]);

  // Key the client on the *contents* of the object props, not their identity,
  // so `user={{ id }}` written inline doesn't rebuild the client (and re-suspend
  // every experiment) on each parent render.
  const userKey = stableKey(user);
  const networkKey = stableKey(networkConfig);
  const latestProps = useRef({ user, networkConfig, loggingEnabled, disableStorage, usesConsent, consent });
  latestProps.current = { user, networkConfig, loggingEnabled, disableStorage, usesConsent, consent };

  useStartupEffect(() => {
    if (!apiKey) {
      setClient(null);
      setExperiments({});
      return;
    }
    if (waitingForConsent) return;
    const { user, networkConfig, loggingEnabled, disableStorage, usesConsent, consent } = latestProps.current;
    const nextClient = new DeepStatsClient({
      apiKey,
      experimentKey,
      user,
      networkConfig,
      environment,
      loggingEnabled,
      disableStorage,
      timeoutMs,
      ...(usesConsent ? { consent: consent ?? null } : {}),
    });
    setClient(nextClient);
    setExperiments({});
    inflightRef.current = {};
    return () => {
      clientRef.current = null;
      setClient(null);
      setExperiments({});
      inflightRef.current = {};
    };
  }, [apiKey, experimentKey, environment, userKey, networkKey, timeoutMs, waitingForConsent]);

  // Applies the latest consent props to `target`. Consent changes update the
  // existing client rather than rebuilding it, so held events and the in-memory
  // device id carry over. Does nothing if the client already has these options.
  const applyRuntimeOptions = useCallback((target: DeepStatsClient) => {
    const { loggingEnabled, disableStorage, usesConsent, consent } = latestProps.current;
    if (usesConsent) {
      // Never changes the visitor, so the variants on screen stay as they are.
      target.setConsent(consent ?? null).catch((err) => {
        console.warn('DeepStats: applying consent failed', err);
      });
      return;
    }
    const previousUserId = target.getCurrentUserId();
    const updated = target.updateRuntimeOptions({ loggingEnabled, disableStorage });
    const userChanged = target.getCurrentUserId() !== previousUserId;
    updated
      .then(() => {
        if (!userChanged || clientRef.current !== target) return;
        // A saved device id was adopted: show the variants assigned to it.
        setExperiments((prev) =>
          Object.fromEntries(
            Object.entries(prev).map(([key, state]) => {
              if (!state.ready) return [key, state];
              const handle = target.getExperiment(key);
              return [key, { ...state, handle, variant: handle.get('variant') ?? null }];
            })
          )
        );
      })
      .catch((err) => {
        console.warn('DeepStats: updating runtime options failed', err);
      });
  }, []);

  useEffect(() => {
    if (client) applyRuntimeOptions(client);
  }, [client, loggingEnabled, disableStorage, consent, applyRuntimeOptions]);

  // Starts the backend assignment for `key` if needed and returns the in-flight
  // promise while it's pending (so callers can suspend on it). Safe to call
  // during render: it only mutates refs and defers state updates to the promise.
  const ensureExperiment = useCallback(
    (rawKey: string): Promise<void> | undefined => {
      const key = rawKey.trim();
      const currentClient = client;
      if (!currentClient || !key) return undefined;

      const existing = experimentsRef.current[key];
      if (existing?.ready || existing?.error) return undefined;
      // Already loaded, but the state update that says so hasn't been applied yet.
      if (currentClient.hasExperiment(key)) return undefined;

      if (!inflightRef.current[key]) {
        // Consent may have changed since the client was created (saved consent is
        // often read during hydration), and children render before effects run.
        applyRuntimeOptions(currentClient);
        inflightRef.current[key] = currentClient
          .initialize(key)
          .then(() => {
            if (clientRef.current !== currentClient) return;
            const handle = currentClient.getExperiment(key);
            const variant = handle.get('variant') ?? null;
            setExperiments((prev) => ({
              ...prev,
              [key]: { handle, variant, loading: false, ready: true, error: null },
            }));
          })
          .catch((err) => {
            if (clientRef.current !== currentClient) return;
            const error = err instanceof Error ? err : new Error(String(err));
            setExperiments((prev) => ({
              ...prev,
              [key]: { handle: null, variant: null, loading: false, ready: false, error },
            }));
          })
          .finally(() => {
            delete inflightRef.current[key];
          });
      }
      // A saved variant is ready straight away, so there is nothing to wait for.
      return currentClient.hasExperiment(key) ? undefined : inflightRef.current[key];
    },
    [client, applyRuntimeOptions]
  );

  const value = useMemo<DeepStatsClientContextValue>(
    () => ({
      client,
      currentUserId: client?.getCurrentUserId() ?? null,
      experiments,
      ensureExperiment,
      waitForClient: apiKey && !client ? waitForClient : null,
      logEvent: async (event, metadata) => {
        if (!client) {
          if (!apiKey) throw new Error('DeepStatsProvider needs an apiKey to log events.');
          const early = earlyEventsRef.current;
          early.push({ event, metadata, timestamp: new Date().toISOString() });
          if (early.length > MAX_PENDING_EVENTS) early.shift();
          return;
        }
        await client.logEvent(event, metadata);
      },
    }),
    [client, experiments, ensureExperiment, waitForClient, apiKey]
  );

  return (
    <DeepStatsClientContext.Provider value={value}>
      <Suspense fallback={loadingComponent ?? null}>{children}</Suspense>
    </DeepStatsClientContext.Provider>
  );
}

function useDeepStatsProviderContext(): DeepStatsClientContextValue {
  const value = useContext(DeepStatsClientContext);
  if (!value) {
    throw new Error('DeepStats hooks must be used within <DeepStatsProvider>.');
  }
  return value;
}

export function useDeepStatsClient(): DeepStatsClient | null {
  return useDeepStatsProviderContext().client;
}

export function useDeepStatsCurrentUserId(): string | null {
  return useDeepStatsProviderContext().currentUserId;
}

export function useLogEvent(): (event: string, metadata?: Record<string, any>) => Promise<void> {
  const { logEvent } = useDeepStatsProviderContext();
  return logEvent;
}

export function useExperiment(experimentKey: string) {
  const { client, experiments, ensureExperiment, waitForClient } = useDeepStatsProviderContext();
  const key = (experimentKey ?? '').trim();

  if (key && waitForClient) {
    if (typeof window === 'undefined') throw new ClientOnlyError();
    throw waitForClient();
  }

  const state = experiments[key];
  if (key && !(state?.ready || state?.error)) {
    // Suspend until the backend assignment resolves so children never paint a
    // guessed variant. The provider's <Suspense> shows `loadingComponent`.
    const pending = ensureExperiment(key);
    if (pending) throw pending;
  }

  if (!state && client?.hasExperiment(key)) {
    const handle = client.getExperiment(key);
    return { handle, variantName: handle.get('variant') ?? 'control', loading: false };
  }

  const resolved = state ?? DEFAULT_EXPERIMENT_STATE;
  return {
    handle: resolved.handle,
    variantName: resolved.variant ?? 'control',
    loading: resolved.loading,
  };
}
