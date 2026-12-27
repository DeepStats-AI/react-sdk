export enum Endpoint {
  _api = 'api',
}

export const NetworkDefault = {
  [Endpoint._api]: 'https://api.deepstats.co' as const,
};

export type NetworkConfig = Partial<Record<Endpoint, string>>;

const LOCAL_API_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const REMOTE_API_HOSTS = new Set(['api.deepstats.co']);

function isLocalApiHost(hostname: string): boolean {
  return LOCAL_API_HOSTS.has(hostname.toLowerCase());
}

function isAllowedApiHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return isLocalApiHost(host) || REMOTE_API_HOSTS.has(host);
}

/** Strips trailing slashes from a host URL. */
export function normalizeHost(host: string): string {
  return host.replace(/\/+$/, '');
}

/**
 * Validates and normalizes an API base URL.
 * Allowed remote hosts must use HTTPS. Local hosts may use HTTP.
 */
export function validateApiHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('DeepStats API host cannot be empty');
  }

  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : isLocalApiHost(trimmed.split(':')[0])
      ? `http://${trimmed}`
      : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`Invalid DeepStats API host: ${raw}`);
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Unsupported DeepStats API protocol: ${url.protocol}`);
  }

  if (url.username || url.password) {
    throw new Error('DeepStats API host must not include credentials');
  }

  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('DeepStats API host must not include a path');
  }

  const hostname = url.hostname.toLowerCase();
  if (!isAllowedApiHost(hostname)) {
    throw new Error(`DeepStats API host is not allowed: ${hostname}`);
  }

  const isLocal = isLocalApiHost(hostname);
  if (!isLocal && url.protocol !== 'https:') {
    throw new Error(`DeepStats API host must use HTTPS: ${hostname}`);
  }
  if (isLocal && url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported DeepStats API protocol for local host: ${url.protocol}`);
  }

  return normalizeHost(`${url.protocol}//${url.host}`);
}

/**
 * Resolves the final host map by merging caller overrides on top of
 * `NetworkDefault`. Overrides are validated against an allowlist.
 */
export function resolveNetworkConfig(
  overrides?: NetworkConfig
): Record<Endpoint, string> {
  const merged: Record<Endpoint, string> = { ...NetworkDefault };
  if (overrides) {
    for (const key of Object.keys(overrides) as Endpoint[]) {
      const value = overrides[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        merged[key] = value.trim();
      }
    }
  }
  (Object.keys(merged) as Endpoint[]).forEach((key) => {
    merged[key] = validateApiHost(merged[key]);
  });
  return merged;
}
