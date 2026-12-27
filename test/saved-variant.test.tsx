import { act, cleanup, render, screen } from '@testing-library/react';
import { useCallback, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeepStatsClient,
  DeepStatsProvider,
  EXPERIMENTS_STORAGE_KEY,
  useExperiment,
} from '../src/index.js';

type Api = { variant?: string; delay?: number; status?: number };

let api: Api;
let calls: any[];
const recorded = () => calls.filter((c) => !c.skipExposure);
const flush = () => new Promise((r) => setTimeout(r, 5));
const variantOf = (client: DeepStatsClient) => client.getExperiment('checkout').get('variant');

beforeEach(() => {
  localStorage.clear();
  calls = [];
  api = { variant: 'test' };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const { variant, delay, status = 200 } = api;
    const body = JSON.parse(String(init.body));
    calls.push(body);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (status !== 200) return new Response('no', { status });
    return Response.json({ experiments: { [body.experimentKey]: { variant } } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function firstVisit(options = {}) {
  const client = new DeepStatsClient({ apiKey: 'k', ...options });
  await client.initialize('checkout');
  await flush();
  calls.length = 0;
}

describe('saved variants', () => {
  it('shows a returning visitor their variant at once when the API is down, slow or offline', async () => {
    await firstVisit();
    for (const state of [{ status: 500 }, { variant: 'test', delay: 60_000 }]) {
      api = state;
      const client = new DeepStatsClient({ apiKey: 'k' });
      await client.initialize('checkout');
      expect(variantOf(client)).toBe('test');
    }
  });

  it('records a returning visit with one request', async () => {
    await firstVisit();
    await new DeepStatsClient({ apiKey: 'k' }).initialize('checkout');
    await flush();
    expect(calls).toHaveLength(1);
    expect(recorded()).toHaveLength(1);
  });

  it('keeps the variant for the whole visit and uses a changed one next time', async () => {
    await firstVisit();
    api = { variant: 'control' };
    const client = new DeepStatsClient({ apiKey: 'k' });
    await client.initialize('checkout');
    await flush();
    expect(variantOf(client)).toBe('test');
    const next = new DeepStatsClient({ apiKey: 'k' });
    await next.initialize('checkout');
    expect(variantOf(next)).toBe('control');
  });

  it('never reuses a variant for another user, key or environment', async () => {
    await firstVisit({ user: { id: 'u1' }, environment: 'production' });
    api = { variant: 'control' };
    for (const other of [
      { apiKey: 'k', user: { id: 'u2' }, environment: 'production' },
      { apiKey: 'other', user: { id: 'u1' }, environment: 'production' },
      { apiKey: 'k', user: { id: 'u1' }, environment: 'staging' },
    ]) {
      const client = new DeepStatsClient(other);
      await client.initialize('checkout');
      expect(variantOf(client)).toBe('control');
    }
  });

  it('stores no user id or API key', async () => {
    await firstVisit({ apiKey: 'client-secretish', user: { id: 'user-1234' } });
    const saved = localStorage.getItem(EXPERIMENTS_STORAGE_KEY)!;
    expect(saved).toContain('checkout');
    expect(saved).not.toMatch(/user-1234|client-secretish/);
  });

  it('forgets an experiment that no longer exists', async () => {
    await firstVisit();
    api = { status: 404 };
    await new DeepStatsClient({ apiKey: 'k' }).initialize('checkout');
    await flush();
    await expect(new DeepStatsClient({ apiKey: 'k' }).initialize('checkout')).rejects.toThrow(/404/);
  });

  it('saves nothing before consent, then saves the variant already shown', async () => {
    const client = new DeepStatsClient({ apiKey: 'k', loggingEnabled: 'disabled', disableStorage: true });
    await client.initialize('checkout');
    expect(localStorage.length).toBe(0);
    await client.updateRuntimeOptions({ loggingEnabled: 'enabled', disableStorage: false });
    api = { status: 500 };
    const next = new DeepStatsClient({ apiKey: 'k' });
    await next.initialize('checkout');
    expect(variantOf(next)).toBe('test');
  });

  it('ignores a saved variant while storage is disabled', async () => {
    await firstVisit({ user: { id: 'u1' } });
    api = { variant: 'control' };
    const client = new DeepStatsClient({ apiKey: 'k', user: { id: 'u1' }, disableStorage: true });
    await client.initialize('checkout');
    expect(variantOf(client)).toBe('control');
  });

  it.each(['not json', 'null', '[]', '{"checkout":null}', '{"checkout":{"owner":1}}'])(
    'copes with unreadable saved data: %s',
    async (bad) => {
      localStorage.setItem(EXPERIMENTS_STORAGE_KEY, bad);
      const client = new DeepStatsClient({ apiKey: 'k' });
      await client.initialize('checkout');
      expect(variantOf(client)).toBe('test');
    }
  );
});

describe('timeoutMs', () => {
  // Let slow replies land here, not in the next test's storage.
  afterEach(() => new Promise<void>((r) => setTimeout(r, 60)));

  it('gives up on a slow first visit without recording it, and has the variant next time', async () => {
    api = { variant: 'test', delay: 40 };
    const client = new DeepStatsClient({ apiKey: 'k', timeoutMs: 10 });
    await expect(client.initialize('checkout')).rejects.toThrow(/longer than 10ms/);
    await new Promise((r) => setTimeout(r, 60));
    expect(variantOf(client)).toBe('control');
    expect(recorded()).toHaveLength(0);

    const next = new DeepStatsClient({ apiKey: 'k', timeoutMs: 10 });
    await next.initialize('checkout');
    expect(variantOf(next)).toBe('test');
  });

  it('waits as long as it takes when set to 0', async () => {
    api = { variant: 'test', delay: 40 };
    const client = new DeepStatsClient({ apiKey: 'k', timeoutMs: 0 });
    await client.initialize('checkout');
    expect(variantOf(client)).toBe('test');
  });
});

describe('provider', () => {
  const seen: string[] = [];
  function Variant() {
    const { variantName } = useExperiment('checkout');
    seen.push(variantName);
    return <p>variant:{variantName}</p>;
  }
  const app = (timeoutMs?: number) => (
    <DeepStatsProvider apiKey="k" timeoutMs={timeoutMs} loadingComponent={<p>loading</p>}>
      <Variant />
    </DeepStatsProvider>
  );
  beforeEach(() => void (seen.length = 0));

  it('renders a saved variant without a loading state', async () => {
    await firstVisit();
    api = { status: 500 };
    render(app());
    expect(screen.getByText('variant:test')).toBeTruthy(); // no waiting
    await act(flush);
    expect(screen.getByText('variant:test')).toBeTruthy();
    expect(new Set(seen)).toEqual(new Set(['test']));
  });

  it('records a returning visit once when the page re-renders straight away', async () => {
    await firstVisit();
    function Child({ onReady }: { onReady: () => void }) {
      const { variantName } = useExperiment('checkout');
      useEffect(onReady, [onReady]);
      return <p>variant:{variantName}</p>;
    }
    function Page() {
      const [ready, setReady] = useState(false);
      const onReady = useCallback(() => setReady(true), []);
      return (
        <DeepStatsProvider apiKey="k">
          <Child onReady={onReady} />
          {ready && <Variant />}
        </DeepStatsProvider>
      );
    }
    render(<Page />);
    await act(flush);
    expect(screen.getAllByText('variant:test')).toHaveLength(2);
    await act(flush);
    expect(calls).toHaveLength(1);
  });

  it('stays on control after a timeout, even when the answer arrives later', async () => {
    api = { variant: 'test', delay: 40 };
    render(app(10));
    expect(await screen.findByText('variant:control')).toBeTruthy();
    await act(() => new Promise((r) => setTimeout(r, 60)));
    expect(new Set(seen)).toEqual(new Set(['control']));
    expect(recorded()).toHaveLength(0);
  });
});
