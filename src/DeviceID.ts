export const DEFAULT_DEVICE_ID_STORAGE_KEY = 'deepstats.device_id';

const PAGE_LOADED_AT = Date.now();

const savedAtKey = (storageKey: string) => `${storageKey}_saved_at`;

function writeDeviceId(id: string, storageKey: string): void {
  window.localStorage.setItem(savedAtKey(storageKey), String(Date.now()));
  window.localStorage.setItem(storageKey, id);
}

const fallbackSessionCache: Record<string, string> = {};

function randomUUID(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  // RFC4122 v4 fallback
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

function getOrCreateSessionDeviceId(storageKey: string): string {
  if (!fallbackSessionCache[storageKey]) {
    fallbackSessionCache[storageKey] = randomUUID();
  }
  return fallbackSessionCache[storageKey];
}

/**
 * Stable device id for this client (persisted in localStorage when available).
 * With `persist: false` it never touches localStorage and returns an
 * in-memory id instead.
 */
export function getOrCreateDeviceId(
  storageKey: string = DEFAULT_DEVICE_ID_STORAGE_KEY,
  options: { persist?: boolean } = {}
): string {
  if (options.persist !== false && typeof window !== 'undefined') {
    try {
      const existing = window.localStorage.getItem(storageKey);
      const id = existing || randomUUID();
      if (!existing) writeDeviceId(id, storageKey);
      // Kept for this page view, so turning storage off doesn't change the visitor.
      fallbackSessionCache[storageKey] = id;
      return id;
    } catch {
      // localStorage not available (private browsing, blocked storage, etc.)
    }
  }
  return getOrCreateSessionDeviceId(storageKey);
}

/**
 * Saves `id` to localStorage, unless an id is already stored there, in which
 * case that stored id is returned so returning visitors keep their identity.
 * Returns `id` unchanged when storage is unavailable.
 */
export function persistDeviceId(
  id: string,
  storageKey: string = DEFAULT_DEVICE_ID_STORAGE_KEY
): string {
  if (typeof window === 'undefined') return id;
  try {
    const existing = window.localStorage.getItem(storageKey);
    if (existing) return existing;
    writeDeviceId(id, storageKey);
  } catch {
    // storage blocked: keep the in-memory id
  }
  return id;
}

/**
 * Saves `id` for a visitor who has just accepted. An id another tab saved while
 * this page was open is the same visitor, so that one is returned and kept. An
 * older one is left over from an earlier choice, so it is replaced.
 */
export function claimDeviceId(id: string, storageKey: string = DEFAULT_DEVICE_ID_STORAGE_KEY): string {
  try {
    const existing = window.localStorage.getItem(storageKey);
    const savedAt = Number(window.localStorage.getItem(savedAtKey(storageKey)));
    if (existing && savedAt >= PAGE_LOADED_AT) {
      fallbackSessionCache[storageKey] = existing;
      return existing;
    }
    writeDeviceId(id, storageKey);
  } catch {
    // storage blocked: keep the in-memory id
  }
  return id;
}

export function clearDeviceId(storageKey: string = DEFAULT_DEVICE_ID_STORAGE_KEY): void {
  try {
    window.localStorage.removeItem(storageKey);
    window.localStorage.removeItem(savedAtKey(storageKey));
  } catch {}
}
