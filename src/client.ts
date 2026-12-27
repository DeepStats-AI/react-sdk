import { Config, Consent, User, Browser, ExperimentResult, LoggingEnabled, RuntimeOptions } from './types.js';
import { Endpoint, NetworkConfig, normalizeHost, resolveNetworkConfig } from './ServiceEndpoints.js';
import { claimDeviceId, clearDeviceId, getOrCreateDeviceId, persistDeviceId } from './DeviceID.js';
import {
  clearSavedExperiments,
  experimentOwner,
  readSavedExperiment,
  removeSavedExperiment,
  saveExperiment,
} from './ExperimentStore.js';
import { SDK_VERSION } from './version.js';

// `process` may not exist at runtime (plain browser builds). Each read below is
// written as a literal `process.env.NAME` so bundlers that inline env vars
// (Next.js, webpack DefinePlugin, Vite `define`) can replace it at build time,
// and wrapped so a missing `process` is treated as "not set".
declare const process: { env: Record<string, string | undefined> };

function clean(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Reads an optional host override from env vars. Returns `undefined` when no
 * override is set so the explicit `networkConfig` (or `NetworkDefault`) wins.
 */
function envApiHost(): string | undefined {
  let host: string | undefined;
  try { host = clean(process.env.NEXT_PUBLIC_DEEPSTATS_API_HOST); } catch {}
  if (!host) {
    try { host = clean(process.env.DEEPSTATS_API_HOST); } catch {}
  }
  return host ? normalizeHost(host) : undefined;
}

const ENVIRONMENT_ALIASES: Record<string, string> = {
  prod: 'production',
  dev: 'development',
  stage: 'staging',
};

/**
 * Lower-cases and validates an environment name. `prod` / `dev` / `stage` map to
 * their long forms. Anything unusable falls back to `production`, matching the API.
 */
export function normalizeEnvironment(value: unknown): string {
  const raw = clean(value)?.toLowerCase();
  if (!raw) return 'production';
  const env = ENVIRONMENT_ALIASES[raw] ?? raw;
  return /^[a-z0-9_-]{1,32}$/.test(env) ? env : 'production';
}

function envEnvironment(): string | undefined {
  let env: string | undefined;
  try { env = clean(process.env.NEXT_PUBLIC_DEEPSTATS_ENVIRONMENT); } catch {}
  if (!env) {
    try { env = clean(process.env.DEEPSTATS_ENVIRONMENT); } catch {}
  }
  if (!env) {
    try { env = clean(process.env.NODE_ENV); } catch {}
  }
  if (!env) {
    try { env = clean(process.env.NEXT_PUBLIC_NODE_ENV); } catch {}
  }
  return env;
}

/** Most events held in memory while logging is disabled; older ones are dropped. */
export const MAX_PENDING_EVENTS = 100;

/** How long a first-time visitor waits for a variant, unless `timeoutMs` says otherwise. */
export const DEFAULT_TIMEOUT_MS = 5000;

/** Browsers refuse `keepalive` requests with more than 64 KiB in flight. */
const MAX_KEEPALIVE_LENGTH = 15_000;

interface PendingEvent {
  eventName: string;
  metadata?: Record<string, any>;
  timestamp: string;
}

function normalizeTimeout(value: unknown): number {
  return typeof value === 'number' && value >= 0 && Number.isFinite(value) ? value : DEFAULT_TIMEOUT_MS;
}

function normalizeLoggingEnabled(value: unknown): LoggingEnabled {
  return value === 'disabled' ? 'disabled' : 'enabled';
}

export class DeepStatsClient {
  private apiKey: string;
  private user: User | null;
  private experiments: Record<string, ExperimentResult> = {};
  private browser: Browser;
  private defaultExperimentKey: string | null;
  private hosts: Record<Endpoint, string>;
  private environment: string;
  private loggingEnabled: LoggingEnabled;
  private disableStorage: boolean;
  private timeoutMs: number;
  private consent: Consent | null | undefined;
  private pendingEvents: PendingEvent[] = [];
  /** Exposures seen while logging was disabled, keyed by experiment, with the time first seen. */
  private pendingExposures = new Map<string, string>();

  constructor({
    apiKey,
    user,
    experimentKey,
    networkConfig,
    environment,
    loggingEnabled,
    disableStorage,
    timeoutMs,
    consent,
  }: Config) {
    this.apiKey = apiKey;
    // Precedence (highest first): explicit `environment` > env vars > NODE_ENV > `production`.
    this.environment = normalizeEnvironment(environment ?? envEnvironment());
    this.consent = consent;
    if (consent === undefined) {
      this.loggingEnabled = normalizeLoggingEnabled(loggingEnabled);
      this.disableStorage = disableStorage === true;
    } else {
      this.loggingEnabled = consent === 'accepted' ? 'enabled' : 'disabled';
      this.disableStorage = consent !== 'accepted';
      if (consent === 'declined') this.clearSavedData();
    }
    this.timeoutMs = normalizeTimeout(timeoutMs);
    this.user = user ?? null;
    // Precedence (highest first): explicit `networkConfig` > env vars > `NetworkDefault`.
    const envHost = envApiHost();
    const envOverride: NetworkConfig | undefined = envHost
      ? { [Endpoint._api]: envHost }
      : undefined;
    this.hosts = resolveNetworkConfig({ ...envOverride, ...networkConfig });
    // Stable device id (per client); browser.id and log payloads use device_id with the same value.
    const deviceId = getOrCreateDeviceId(undefined, { persist: !this.disableStorage });
    this.browser = { id: deviceId } as Browser;
    if (typeof navigator !== 'undefined') {
      try {
        this.browser.userAgent = navigator.userAgent;
        this.browser.locale = navigator.language || undefined;
      } catch {}
    }
    const trimmed = (experimentKey || '').trim();
    this.defaultExperimentKey = trimmed.length > 0 ? trimmed : null;
  }

  getEnvironment(): string {
    return this.environment;
  }

  getRuntimeOptions(): Required<RuntimeOptions> {
    return { loggingEnabled: this.loggingEnabled, disableStorage: this.disableStorage };
  }

  /**
   * Applies the visitor's cookie choice. Accepting saves the visitor as they are
   * now, so the variant on screen stays the same, then records what was held.
   * Declining stops recording and removes everything the SDK saved.
   */
  async setConsent(consent: Consent | null): Promise<void> {
    if (consent === this.consent) return;
    this.consent = consent;
    if (consent !== 'accepted') {
      this.loggingEnabled = 'disabled';
      this.disableStorage = true;
      if (consent === 'declined') this.clearSavedData();
      return;
    }
    if (this.disableStorage) {
      this.disableStorage = false;
      const previousUserId = this.getCurrentUserId();
      const ownDeviceId = this.browser.id;
      this.browser.id = claimDeviceId(ownDeviceId);
      if (this.browser.id === ownDeviceId) clearSavedExperiments(); // left over from an earlier choice
      if (this.getCurrentUserId() !== previousUserId) {
        await this.matchExposuresToVisitor();
      } else {
        for (const [key, result] of Object.entries(this.experiments)) this.save(key, result);
      }
    }
    if (this.loggingEnabled === 'disabled') {
      this.loggingEnabled = 'enabled';
      await this.flushAfterConsent();
    }
  }

  /**
   * Another tab saved this visitor under a different id. What is on screen stays,
   * but it only counts as an exposure if that id gets the same variant. Their own
   * variant is saved for the next visit.
   */
  private async matchExposuresToVisitor(): Promise<void> {
    await Promise.all(
      Object.entries(this.experiments).map(async ([key, shown]) => {
        const own = await this.fetchAssignment(key).catch(() => null);
        if (own?.[key]?.variant !== shown.variant) this.pendingExposures.delete(key);
      })
    );
  }

  private clearSavedData(): void {
    clearDeviceId();
    clearSavedExperiments();
  }

  /**
   * Changes logging and storage after start-up, typically once a visitor
   * accepts cookies. Turning storage on saves the device id (or adopts one
   * already stored). If that changes who the visitor is, their experiments are
   * assigned again. Turning logging on records the held exposures with the time
   * each was first seen, then sends the held events.
   */
  async updateRuntimeOptions(options: RuntimeOptions): Promise<void> {
    const previousUserId = this.getCurrentUserId();
    const wasLogging = this.loggingEnabled;
    const wasStorageDisabled = this.disableStorage;
    if (options.disableStorage !== undefined) {
      const disable = options.disableStorage === true;
      if (this.disableStorage && !disable) {
        this.browser.id = persistDeviceId(this.browser.id);
      }
      this.disableStorage = disable;
    }
    if (options.loggingEnabled !== undefined) {
      this.loggingEnabled = normalizeLoggingEnabled(options.loggingEnabled);
    }
    if (this.getCurrentUserId() !== previousUserId) {
      await this.reassignExperiments();
    } else if (wasStorageDisabled && !this.disableStorage) {
      for (const [key, result] of Object.entries(this.experiments)) this.save(key, result);
    }
    if (wasLogging === 'disabled' && this.loggingEnabled === 'enabled') {
      await this.flushAfterConsent();
    }
  }

  /**
   * Fetches every experiment again for the current visitor, so the variant shown
   * always matches the one recorded. Held exposures belonged to the previous id,
   * so they are dropped and the new variant counts as first seen now.
   */
  private async reassignExperiments(): Promise<void> {
    const keys = Object.keys(this.experiments);
    for (const key of keys) this.pendingExposures.delete(key);
    await Promise.all(
      keys.map((key) =>
        this.initialize(key).catch((err) => {
          console.warn(`DeepStats: re-assigning "${key}" failed`, err);
        })
      )
    );
  }

  private async flushAfterConsent(): Promise<void> {
    // Exposures first, so they are recorded before the events that follow them.
    const exposures = [...this.pendingExposures];
    this.pendingExposures.clear();
    for (const [key, exposedAt] of exposures) {
      await this.sendExposure(key, exposedAt);
    }

    const pending = this.pendingEvents;
    this.pendingEvents = [];
    for (const e of pending) {
      try {
        await this.sendEvent(e.eventName, e.metadata, e.timestamp);
      } catch (err) {
        console.warn(`DeepStats: sending held event "${e.eventName}" failed`, err);
      }
    }
  }

  getCurrentUserId(): string | null {
    if (this.user?.id) return this.user.id;
    if (this.browser?.id) return this.browser.id;
    return null;
  }

  /**
   * Assigns the experiment, then records the exposure in the background. A
   * returning visitor gets their saved variant at once. Otherwise this rejects if
   * the API fails or takes longer than `timeoutMs`. While logging is disabled the
   * exposure is held (with the time it happened) and recorded once it is enabled.
   */
  async initialize(experimentKey?: string): Promise<void> {
    const key = (experimentKey ?? this.defaultExperimentKey ?? '').trim();
    if (!key) {
      throw new Error('experimentKey is required before calling initialize()');
    }

    const saved = this.readSaved(key);
    if (saved) {
      // Show the saved variant at once, however slow the API is. Any change the
      // API reports is saved for the next visit, so nothing changes in this one.
      this.experiments = { ...this.experiments, [key]: saved };
      this.recordExposure(key, new Date().toISOString());
      return;
    }

    const experiments = await this.withTimeout(this.fetchAssignment(key), key);
    this.experiments = { ...this.experiments, ...experiments };
    // Recorded only now, so a visitor who timed out and saw the fallback is never
    // counted as having seen a variant.
    this.recordExposure(key, new Date().toISOString());
  }

  /** Whether a variant for `key` is ready to read. */
  hasExperiment(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.experiments, key.trim());
  }

  /** Gets the current visitor's variant without recording an exposure, and saves it. */
  private async fetchAssignment(key: string): Promise<Record<string, ExperimentResult>> {
    let userId: string | null;
    let experiments: Record<string, ExperimentResult>;
    do {
      userId = this.getCurrentUserId();
      experiments = await this.postAssign(key, { skipExposure: true });
      // A saved device id can be adopted while the request is in flight, which
      // makes this answer someone else's. Ask again for the current visitor.
    } while (this.getCurrentUserId() !== userId);
    if (!experiments[key]) {
      throw new Error(`Experiment "${key}" was not found for the provided API key.`);
    }
    this.save(key, experiments[key]);
    return experiments;
  }

  /** Rejects after `timeoutMs`. The request carries on, so its answer is saved for next time. */
  private withTimeout<T>(request: Promise<T>, key: string): Promise<T> {
    if (!this.timeoutMs) return request;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Experiment "${key}" took longer than ${this.timeoutMs}ms.`)),
        this.timeoutMs
      );
      request.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  }

  /** Records that the visitor saw `key` at `exposedAt`, or holds it while logging is disabled. */
  private recordExposure(key: string, exposedAt: string): void {
    if (this.loggingEnabled === 'disabled') {
      if (!this.pendingExposures.has(key)) this.pendingExposures.set(key, exposedAt);
      return;
    }
    void this.sendExposure(key, exposedAt);
  }

  private async sendExposure(key: string, exposedAt: string): Promise<void> {
    const userId = this.getCurrentUserId();
    try {
      const experiments = await this.postAssign(key, { exposedAt });
      if (experiments[key] && this.getCurrentUserId() === userId) this.save(key, experiments[key]);
    } catch (err) {
      // The experiment no longer exists: stop showing its saved variant next time.
      if ((err as { status?: number }).status === 404 && !this.disableStorage) removeSavedExperiment(key);
      console.warn(`DeepStats: recording the exposure for "${key}" failed`, err);
    }
  }

  private owner(): string {
    return experimentOwner(this.apiKey, this.environment, this.getCurrentUserId() ?? '');
  }

  private readSaved(key: string): ExperimentResult | null {
    return this.disableStorage ? null : readSavedExperiment(key, this.owner());
  }

  private save(key: string, result: ExperimentResult): void {
    if (!this.disableStorage) saveExperiment(key, this.owner(), result);
  }

  private async postAssign(
    key: string,
    options: { skipExposure?: boolean; exposedAt?: string }
  ): Promise<Record<string, ExperimentResult>> {
    const payload: any = {
      browser: this.browser,
      experimentKey: key,
      environment: this.environment,
      ...options,
    };
    const resolvedUser = this.resolveUser();
    if (resolvedUser) payload.user = resolvedUser;

    const res = await this.post('/v1/assign', payload, !options.skipExposure);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const error = new Error(`Assign failed: ${res.status} ${res.statusText} ${text}`);
      throw Object.assign(error, { status: res.status });
    }

    const data = await res.json();
    return data.experiments || {};
  }

  /**
   * Returns the assigned experiment. Exposure is recorded server-side by the
   * `initialize()` (assign) call, so reading an experiment sends no request.
   * Unknown keys fall back to `{ variant: 'control' }`.
   */
  getExperiment(key: string): { get: (field: string) => any } {
    const normalizedKey = key.trim();
    const experiment = this.experiments[normalizedKey] || { variant: 'control' };
    const variant = (experiment as any).variant ?? (experiment as any).Variant ?? 'control';

    return {
      // case-insensitive field getter: finds "Variant" when you ask for "variant"
      get: (field: string) => {
        const e = experiment as any;
        if (e[field] !== undefined) return e[field];
        const match = Object.keys(e).find(k => k.toLowerCase() === field.toLowerCase());
        return match ? e[match] : undefined;
      },
    };
  }

  /** Sends an event. While logging is disabled it is held in memory instead. */
  async logEvent(
    eventName: string,
    metadata?: Record<string, any>,
    timestamp: string = new Date().toISOString()
  ): Promise<void> {
    if (this.loggingEnabled === 'disabled') {
      this.pendingEvents.push({ eventName, metadata, timestamp });
      if (this.pendingEvents.length > MAX_PENDING_EVENTS) this.pendingEvents.shift();
      return;
    }
    await this.sendEvent(eventName, metadata, timestamp);
  }

  private async sendEvent(
    eventName: string,
    metadata: Record<string, any> | undefined,
    timestamp: string
  ): Promise<void> {
    const payload: any = {
      event: eventName,
      browser: this.browser,
      metadata,
      timestamp,
      environment: this.environment,
      sdkVersion: SDK_VERSION,
      source: 'web',
    };
    // device_id is the stable client id (same as browser.id).
    if (this.browser?.id) {
      payload.device_id = this.browser.id;
    }

    // Promote metadata.value to top-level `value` for API ingestion
    if (metadata && (metadata as any).value !== undefined) {
      const v = (metadata as any).value;
      if (typeof v === 'boolean') {
        payload.value = v ? 'True' : 'False';
      } else if (typeof v === 'number') {
        payload.value = String(v);
      } else if (typeof v === 'string') {
        payload.value = v;
      } else {
        try { payload.value = JSON.stringify(v); } catch { payload.value = String(v); }
      }
    }
    const resolvedUser = this.resolveUser();
    if (resolvedUser) payload.user = resolvedUser;

    const res = await this.post('/v1/logevent', payload, true);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.warn(`logEvent failed: ${res.status} ${res.statusText} ${text}`);
    }
  }

  /** `keepalive` lets the request finish after the visitor leaves the page. */
  private post(path: string, payload: unknown, keepalive: boolean): Promise<Response> {
    const body = JSON.stringify(payload);
    return this.ensureFetch()(`${this.hosts[Endpoint._api]}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`,
      },
      body,
      keepalive: keepalive && body.length <= MAX_KEEPALIVE_LENGTH,
    });
  }

  private resolveUser(): User | null {
    if (this.user && this.user.id) {
      return this.user;
    }
    if (this.browser?.id) {
      return { id: this.browser.id };
    }
    return null;
  }

  private ensureFetch(): typeof fetch {
    if (typeof fetch === 'undefined') {
      throw new Error(
        'DeepStatsClient requires fetch(). Provide a global fetch polyfill or call initialize()/logEvent() in an environment where fetch is available.'
      );
    }
    return fetch;
  }
}
