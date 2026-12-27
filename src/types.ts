import type { NetworkConfig } from './ServiceEndpoints.js';

export interface User {
  id: string;
  custom?: Record<string, any>;
}

export interface Browser {
  id: string; // anonymous browser/session stable id
  userAgent?: string;
  locale?: string;
}

/** Whether the SDK sends assignments and events. */
export type LoggingEnabled = 'enabled' | 'disabled';

/** A visitor's answer to a cookie banner. */
export type Consent = 'accepted' | 'declined';

/** Options that can be changed after start-up, e.g. once a visitor accepts cookies. */
export interface RuntimeOptions {
  /**
   * `disabled`: experiments still get their real variant, but no exposure is
   * recorded and no event is sent. Exposures and events (up to 100) are held in
   * memory and sent, with their original times, once logging is enabled.
   * Defaults to `enabled`.
   */
  loggingEnabled?: LoggingEnabled;
  /**
   * `true`: keep the device id in memory only and never touch `localStorage`,
   * so variants aren't saved for the next visit either.
   * Defaults to `false`.
   */
  disableStorage?: boolean;
}

export interface Config extends RuntimeOptions {
  apiKey: string;
  user?: User | null; // optional
  experimentKey?: string;
  /**
   * Optional per-endpoint host overrides. Anything left unset falls back to
   * `NetworkDefault`. Allowed hosts: `api.deepstats.co` (HTTPS) and
   * `localhost` / `127.0.0.1` (HTTP or HTTPS). Set via this prop or
   * `NEXT_PUBLIC_DEEPSTATS_API_HOST`.
   */
  networkConfig?: NetworkConfig;
  /**
   * Environment tag sent with every assignment and event, e.g. `development`,
   * `staging` or `production`. Experiment results only use `production` data.
   * Defaults to `NEXT_PUBLIC_DEEPSTATS_ENVIRONMENT`, then `NODE_ENV`, then `production`.
   */
  environment?: string;
  /**
   * The visitor's cookie choice. When passed, it replaces `loggingEnabled` and
   * `disableStorage`:
   * - `'accepted'`: records exposures and events, and remembers the visitor.
   * - `'declined'`: records nothing and removes anything the SDK saved before.
   * - `null`: no choice made yet. Variants still show, nothing is saved, and
   *   exposures and events are held in memory until the visitor accepts.
   *
   * In `DeepStatsProvider`, passing `undefined` means the choice is still being
   * read. Experiments wait for it, for up to `timeoutMs`.
   */
  consent?: Consent | null;
  /**
   * How long a visitor with no saved variant waits for the API before seeing
   * `control`, in milliseconds. `0` waits as long as it takes. Defaults to 5000.
   */
  timeoutMs?: number;
}

export interface ExperimentResult {
  [key: string]: any;
  variant: string;
}
