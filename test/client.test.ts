import { beforeEach, describe, expect, it } from 'vitest';
import { DeepStatsClient, MAX_PENDING_EVENTS, normalizeEnvironment } from '../src/client.js';
import { DEFAULT_DEVICE_ID_STORAGE_KEY } from '../src/DeviceID.js';
import { SDK_VERSION } from '../src/version.js';
import pkg from '../package.json' with { type: 'json' };
import { mockFetch } from './helpers.js';

beforeEach(() => localStorage.clear());

describe('DeepStatsClient', () => {
  it('assigns via /v1/assign with the API key and device id', async () => {
    const { calls } = mockFetch();
    const client = new DeepStatsClient({ apiKey: 'k', experimentKey: 'checkout' });
    await client.initialize();

    // One request for the variant, then one to record that it was shown.
    expect(calls.map((c) => c.body.skipExposure)).toEqual([true, undefined]);
    expect(calls[1].body.exposedAt).toBeTruthy();
    expect(calls[0].url).toBe('https://api.deepstats.co/v1/assign');
    expect(calls[0].headers.Authorization).toBe('Bearer k');
    expect(calls[0].body.experimentKey).toBe('checkout');
    expect(calls[0].body.user.id).toBe(calls[0].body.browser.id);
    expect(client.getExperiment('checkout').get('variant')).toBe('test');
  });

  it('keeps the device id stable across clients', () => {
    const a = new DeepStatsClient({ apiKey: 'k' }).getCurrentUserId();
    const b = new DeepStatsClient({ apiKey: 'k' }).getCurrentUserId();
    expect(a).toBeTruthy();
    expect(a).toBe(b);
  });

  it('prefers the signed-in user id', () => {
    expect(new DeepStatsClient({ apiKey: 'k', user: { id: 'u1' } }).getCurrentUserId()).toBe('u1');
  });

  it('does not send a request when an experiment is read (exposure is recorded by initialize)', async () => {
    const { calls } = mockFetch();
    const client = new DeepStatsClient({ apiKey: 'k' });
    await client.initialize('checkout');
    const sent = calls.length;
    client.getExperiment('checkout');
    client.getExperiment('checkout');
    expect(calls).toHaveLength(sent);
  });

  it('falls back to control for unknown experiments and reads fields case-insensitively', async () => {
    mockFetch({ checkout: { Variant: 'test', Color: 'blue' } });
    const client = new DeepStatsClient({ apiKey: 'k' });
    await client.initialize('checkout');
    expect(client.getExperiment('checkout').get('color')).toBe('blue');
    expect(client.getExperiment('nope').get('variant')).toBe('control');
  });

  it('throws when the experiment is missing or the key is empty', async () => {
    mockFetch({});
    const client = new DeepStatsClient({ apiKey: 'k' });
    await expect(client.initialize('checkout')).rejects.toThrow(/not found/);
    await expect(client.initialize()).rejects.toThrow(/experimentKey is required/);
  });

  it('logs events with metadata.value promoted to a string', async () => {
    const { calls } = mockFetch();
    const client = new DeepStatsClient({ apiKey: 'k' });
    await client.logEvent('purchase', { value: 12.5 });
    await client.logEvent('opted_in', { value: true });

    expect(calls[0].url).toBe('https://api.deepstats.co/v1/logevent');
    expect(calls[0].body).toMatchObject({ event: 'purchase', value: '12.5', sdkVersion: SDK_VERSION, source: 'web' });
    expect(calls[0].body.device_id).toBe(calls[0].body.browser.id);
    expect(calls[1].body.value).toBe('True');
  });

  it('sends the environment on assign and on events', async () => {
    const { calls } = mockFetch();
    const client = new DeepStatsClient({ apiKey: 'k', environment: 'Staging' });
    await client.initialize('checkout');
    await client.logEvent('purchase');
    expect(calls[0].body.environment).toBe('staging');
    expect(calls[1].body.environment).toBe('staging');
  });

  it('defaults the environment to NODE_ENV', async () => {
    const { calls } = mockFetch();
    await new DeepStatsClient({ apiKey: 'k' }).initialize('checkout');
    expect(calls[0].body.environment).toBe('test'); // vitest sets NODE_ENV=test
  });

  it('normalises environment names', () => {
    expect(normalizeEnvironment('dev')).toBe('development');
    expect(normalizeEnvironment(' PROD ')).toBe('production');
    expect(normalizeEnvironment('')).toBe('production');
    expect(normalizeEnvironment(undefined)).toBe('production');
    expect(normalizeEnvironment('not valid!')).toBe('production');
    expect(normalizeEnvironment('qa_eu-1')).toBe('qa_eu-1');
  });

  it('reports the package.json version', () => {
    expect(SDK_VERSION).toBe(pkg.version);
  });

  it('rejects disallowed API hosts', () => {
    expect(() => new DeepStatsClient({ apiKey: 'k', networkConfig: { api: 'https://evil.example.com' } })).toThrow(/not allowed/);
  });
});

describe('DeepStatsClient consent options', () => {
  it('before consent gets the real variant without recording it, and stores nothing', async () => {
    const { calls } = mockFetch();
    const client = new DeepStatsClient({ apiKey: 'k', loggingEnabled: 'disabled', disableStorage: true });
    await client.initialize('checkout');
    await client.logEvent('cta_click');

    expect(calls.map((c) => c.url)).toEqual(['https://api.deepstats.co/v1/assign']);
    expect(calls[0].body.skipExposure).toBe(true);
    expect(calls[0].body.exposedAt).toBeUndefined();
    expect(client.getExperiment('checkout').get('variant')).toBe('test');
    expect(localStorage.getItem(DEFAULT_DEVICE_ID_STORAGE_KEY)).toBeNull();
  });

  it('on consent saves the device id, records held exposures with their time, then sends held events', async () => {
    const { calls } = mockFetch();
    const client = new DeepStatsClient({ apiKey: 'k', loggingEnabled: 'disabled', disableStorage: true });
    const deviceId = client.getCurrentUserId();
    const before = Date.now();
    await client.initialize('checkout');
    await client.initialize('checkout'); // seen twice: still one exposure, first time kept
    await client.logEvent('cta_click', { value: 3 });
    calls.length = 0;

    await client.updateRuntimeOptions({ loggingEnabled: 'enabled', disableStorage: false });

    expect(localStorage.getItem(DEFAULT_DEVICE_ID_STORAGE_KEY)).toBe(deviceId);
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.deepstats.co/v1/assign',
      'https://api.deepstats.co/v1/logevent',
    ]);
    expect(calls[0].body.skipExposure).toBeUndefined();
    const exposedAt = Date.parse(calls[0].body.exposedAt);
    expect(exposedAt).toBeGreaterThanOrEqual(before);
    expect(exposedAt).toBeLessThanOrEqual(Date.parse(calls[1].body.timestamp));
    expect(calls[1].body.event).toBe('cta_click');
    expect(calls[1].body.value).toBe('3');
  });

  it('records normally once logging is enabled', async () => {
    const { calls } = mockFetch();
    const client = new DeepStatsClient({ apiKey: 'k', loggingEnabled: 'disabled' });
    await client.updateRuntimeOptions({ loggingEnabled: 'enabled' });
    await client.initialize('checkout');
    expect(calls.filter((c) => !c.body.skipExposure)).toHaveLength(1);
  });

  it('adopts a device id already stored from an earlier visit', async () => {
    localStorage.setItem(DEFAULT_DEVICE_ID_STORAGE_KEY, 'returning-device');
    const client = new DeepStatsClient({ apiKey: 'k', disableStorage: true });
    expect(client.getCurrentUserId()).not.toBe('returning-device');
    await client.updateRuntimeOptions({ disableStorage: false });
    expect(client.getCurrentUserId()).toBe('returning-device');
  });

  it(`holds at most ${MAX_PENDING_EVENTS} events, dropping the oldest`, async () => {
    const { calls } = mockFetch();
    const client = new DeepStatsClient({ apiKey: 'k', loggingEnabled: 'disabled' });
    for (let i = 0; i < MAX_PENDING_EVENTS + 5; i++) await client.logEvent(`e${i}`);
    await client.updateRuntimeOptions({ loggingEnabled: 'enabled' });
    expect(calls).toHaveLength(MAX_PENDING_EVENTS);
    expect(calls[0].body.event).toBe('e5');
  });
});
