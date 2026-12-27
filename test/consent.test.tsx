import { act, cleanup, render, screen } from '@testing-library/react';
import { StrictMode, Suspense, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DEVICE_ID_STORAGE_KEY,
  DeepStatsClient,
  DeepStatsProvider,
  EXPERIMENTS_STORAGE_KEY,
  useExperiment,
  useLogEvent,
} from '../src/index.js';
import type { Consent } from '../src/index.js';

let calls: { url: string; init: RequestInit; body: any }[];
// Each visitor id gets its own variant, so any change of visitor is visible.
let variantFor: (id: string) => string;
const recorded = () => calls.filter((c) => c.url.endsWith('/v1/assign') && !c.body.skipExposure);
const events = () => calls.filter((c) => c.url.endsWith('/v1/logevent'));
const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  localStorage.clear();
  calls = [];
  variantFor = () => 'test';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, init, body });
    return Response.json({ experiments: { [body.experimentKey]: { variant: variantFor(body.browser.id) } } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const seen: string[] = [];
function Variant() {
  const { variantName } = useExperiment('checkout');
  seen.push(variantName);
  return <p>variant:{variantName}</p>;
}
const App = ({ consent, timeoutMs }: { consent: Consent | null | undefined; timeoutMs?: number }) => (
  <DeepStatsProvider apiKey="k" consent={consent} timeoutMs={timeoutMs} loadingComponent={<p>loading</p>}>
    <Variant />
  </DeepStatsProvider>
);
beforeEach(() => void (seen.length = 0));

describe('consent', () => {
  it('saves and records nothing before a choice, then keeps the variant on accept', async () => {
    const { rerender } = render(<App consent={null} />);
    await screen.findByText('variant:test');
    await act(wait);
    expect(localStorage.length).toBe(0);
    expect(recorded()).toHaveLength(0);

    rerender(<App consent="accepted" />);
    await act(wait);
    expect(new Set(seen)).toEqual(new Set(['test']));
    expect(recorded()).toHaveLength(1);
    expect(localStorage.getItem(DEFAULT_DEVICE_ID_STORAGE_KEY)).toBe(calls[0].body.browser.id);
  });

  it('keeps the variant on accept even when an old id is left over', async () => {
    localStorage.setItem(DEFAULT_DEVICE_ID_STORAGE_KEY, 'old');
    variantFor = (id) => (id === 'old' ? 'control' : 'test');
    const { rerender } = render(<App consent={null} />);
    await screen.findByText('variant:test');
    rerender(<App consent="accepted" />);
    await act(wait);
    expect(new Set(seen)).toEqual(new Set(['test']));
    expect(calls.every((c) => c.body.browser.id !== 'old')).toBe(true);
    expect(localStorage.getItem(DEFAULT_DEVICE_ID_STORAGE_KEY)).not.toBe('old');
  });

  it.each([
    ['control', 0], // a different variant: what this tab showed can't be counted
    ['test', 1],
  ])('joins the visitor another tab has just saved (%s)', async (theirs, exposures) => {
    variantFor = (id) => (id === 'other-tab' ? theirs : 'test');
    const { rerender } = render(<App consent={null} />);
    await screen.findByText('variant:test');
    localStorage.setItem(DEFAULT_DEVICE_ID_STORAGE_KEY, 'other-tab');
    localStorage.setItem(`${DEFAULT_DEVICE_ID_STORAGE_KEY}_saved_at`, String(Date.now()));
    rerender(<App consent="accepted" />);
    await act(wait);
    expect(new Set(seen)).toEqual(new Set(['test'])); // nothing changes on screen
    expect(localStorage.getItem(DEFAULT_DEVICE_ID_STORAGE_KEY)).toBe('other-tab');
    expect(recorded().map((c) => c.body.browser.id)).toEqual(Array(exposures).fill('other-tab'));

    const next = new DeepStatsClient({ apiKey: 'k', consent: 'accepted' });
    await next.initialize('checkout');
    expect(next.getExperiment('checkout').get('variant')).toBe(theirs);
  });

  it('waits while the choice is being read, then uses the saved visitor', async () => {
    localStorage.setItem(DEFAULT_DEVICE_ID_STORAGE_KEY, 'saved');
    variantFor = (id) => (id === 'saved' ? 'test' : 'control');
    const { rerender } = render(<App consent={undefined} />);
    await act(wait);
    expect(screen.getByText('loading')).toBeTruthy();
    expect(calls).toHaveLength(0);
    rerender(<App consent="accepted" />);
    await screen.findByText('variant:test');
    await act(wait);
    expect(new Set(seen)).toEqual(new Set(['test']));
    expect(calls.every((c) => c.body.browser.id === 'saved')).toBe(true);
    expect(recorded()).toHaveLength(1);
  });

  it('stops waiting for the choice after timeoutMs and saves nothing', async () => {
    render(<App consent={undefined} timeoutMs={20} />);
    await screen.findByText('variant:test');
    expect(localStorage.length).toBe(0);
    expect(recorded()).toHaveLength(0);
  });

  it('removes saved data on decline without changing the page', async () => {
    const { rerender } = render(<App consent="accepted" />);
    await screen.findByText('variant:test');
    await act(wait);
    expect(localStorage.length).toBe(3); // the device id, when it was saved, and the variant
    localStorage.setItem('unrelated', '1');
    rerender(<App consent="declined" />);
    await act(wait);
    expect(Object.keys(localStorage)).toEqual(['unrelated']);
    expect(new Set(seen)).toEqual(new Set(['test']));
    expect(recorded()).toHaveLength(1);
  });

  it('removes data left from an earlier visit when the visitor has declined', () => {
    localStorage.setItem(DEFAULT_DEVICE_ID_STORAGE_KEY, 'old');
    localStorage.setItem(EXPERIMENTS_STORAGE_KEY, '{}');
    new DeepStatsClient({ apiKey: 'k', consent: 'declined' });
    expect(localStorage.length).toBe(0);
  });

  it('works in StrictMode', async () => {
    render(<StrictMode><App consent="accepted" /></StrictMode>);
    expect(await screen.findByText('variant:test')).toBeTruthy();
  });
});

describe('events', () => {
  it('lets events and exposures finish after the page closes', async () => {
    const client = new DeepStatsClient({ apiKey: 'k' });
    await client.initialize('checkout');
    await client.logEvent('signup');
    expect(events()[0].init.keepalive).toBe(true);
    expect(recorded()[0].init.keepalive).toBe(true);
    expect(calls[0].init.keepalive).toBe(false); // fetching a variant can be cancelled
    await client.logEvent('huge', { text: 'x'.repeat(70_000) });
    expect(events()[1].init.keepalive).toBe(false); // browsers would refuse it
  });

  it('keeps events logged before the SDK is ready', async () => {
    function LogsOnMount() {
      const logEvent = useLogEvent();
      useEffect(() => void logEvent('early'), []);
      return <p>page</p>;
    }
    const app = (consent?: Consent) => (
      <DeepStatsProvider apiKey="k" consent={consent}><LogsOnMount /></DeepStatsProvider>
    );
    const { rerender } = render(app());
    expect(events()).toHaveLength(0);
    rerender(app('accepted'));
    await act(wait);
    expect(events().map((c) => c.body.event)).toEqual(['early']);
  });
});

it('suspends only the part of the page that uses an experiment', async () => {
  render(
    <DeepStatsProvider apiKey="k">
      <h1>page</h1>
      <Suspense fallback={<p>headline loading</p>}><Variant /></Suspense>
    </DeepStatsProvider>
  );
  expect(screen.getByText('page')).toBeTruthy();
  expect(screen.getByText('headline loading')).toBeTruthy();
  expect(await screen.findByText('variant:test')).toBeTruthy();
});
