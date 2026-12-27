import type { ExperimentResult } from './types.js';

export const EXPERIMENTS_STORAGE_KEY = 'deepstats.experiments';

interface SavedExperiment {
  /** Hash of who the result is for, so another visitor or key never reuses it. */
  owner: string;
  result: ExperimentResult;
}

/** 53-bit string hash (cyrb53): keeps user ids and API keys out of localStorage. */
function hash(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

export function experimentOwner(apiKey: string, environment: string, userId: string): string {
  return hash(JSON.stringify([apiKey, environment, userId]));
}

function readAll(): Record<string, SavedExperiment> {
  try {
    const saved = JSON.parse(window.localStorage.getItem(EXPERIMENTS_STORAGE_KEY) ?? '{}');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch {
    return {}; // server rendering, blocked storage or unreadable data
  }
}

function writeAll(all: Record<string, SavedExperiment>): void {
  try {
    window.localStorage.setItem(EXPERIMENTS_STORAGE_KEY, JSON.stringify(all));
  } catch {}
}

export function readSavedExperiment(key: string, owner: string): ExperimentResult | null {
  const all = readAll();
  const saved = Object.prototype.hasOwnProperty.call(all, key) ? all[key] : null;
  return saved?.owner === owner && typeof saved.result?.variant === 'string' ? saved.result : null;
}

export function saveExperiment(key: string, owner: string, result: ExperimentResult): void {
  writeAll({ ...readAll(), [key]: { owner, result } });
}

export function clearSavedExperiments(): void {
  try {
    window.localStorage.removeItem(EXPERIMENTS_STORAGE_KEY);
  } catch {}
}

export function removeSavedExperiment(key: string): void {
  const { [key]: _removed, ...rest } = readAll();
  writeAll(rest);
}
