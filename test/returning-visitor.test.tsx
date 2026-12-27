import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useState, useSyncExternalStore } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DEVICE_ID_STORAGE_KEY, DeepStatsClient, DeepStatsProvider, useExperiment } from '../src/index.js';

type Call = { url: string; body: any };

/** Assigns `test` to the visitor whose id is already saved, and `control` to everyone else. */
function mockFetchByVisitor({ failSaved = false, delay = 0 } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const saved = body.user.id === 'saved-id';
    if (saved && failSaved) return new Response('down', { status: 500 });
    return Response.json({ experiments: { [body.experimentKey]: { variant: saved ? 'test' : 'control' } } });
  }));
  return { calls, recorded: () => calls.filter((c) => c.url.endsWith('/v1/assign') && !c.body.skipExposure) };
}

const accept = { loggingEnabled: 'enabled', disableStorage: false } as const;
const beforeConsent = { apiKey: 'k', loggingEnabled: 'disabled', disableStorage: true } as const;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(DEFAULT_DEVICE_ID_STORAGE_KEY, 'saved-id');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Variant() {
  const { variantName } = useExperiment('checkout');
  return <p>variant:{variantName}</p>;
}

function App({ consented }: { consented: boolean }) {
  return (
    <DeepStatsProvider
      apiKey="k"
      loggingEnabled={consented ? 'enabled' : 'disabled'}
      disableStorage={!consented}
      loadingComponent={<p>loading</p>}
    >
      <Variant />
    </DeepStatsProvider>
  );
}

describe('returning visitor whose saved consent is read late', () => {
  it('client: switches to the saved visitor and records the variant it returns', async () => {
    const { recorded } = mockFetchByVisitor();
    const client = new DeepStatsClient(beforeConsent);
    await client.initialize('checkout');
    expect(client.getExperiment('checkout').get('variant')).toBe('control');

    await client.updateRuntimeOptions(accept);
    expect(client.getExperiment('checkout').get('variant')).toBe('test');
    expect(recorded()).toHaveLength(1);
    expect(recorded()[0].body.user.id).toBe('saved-id');
  });

  it('client: handles the change while an assignment is in flight', async () => {
    const { recorded } = mockFetchByVisitor({ delay: 10 });
    const client = new DeepStatsClient(beforeConsent);
    const started = client.initialize('checkout');
    await client.updateRuntimeOptions(accept);
    await started;
    expect(client.getExperiment('checkout').get('variant')).toBe('test');
    expect(recorded().map((c) => c.body.user.id)).toEqual(['saved-id']);
  });

  it('client: storage allowed but logging still off updates the variant without recording', async () => {
    const { recorded } = mockFetchByVisitor();
    const client = new DeepStatsClient(beforeConsent);
    await client.initialize('checkout');
    await client.updateRuntimeOptions({ disableStorage: false });
    expect(client.getExperiment('checkout').get('variant')).toBe('test');
    expect(recorded()).toHaveLength(0);
    await client.updateRuntimeOptions({ loggingEnabled: 'enabled' });
    expect(recorded()).toHaveLength(1);
  });

  it('client: records nothing if the saved visitor cannot be assigned', async () => {
    const { calls } = mockFetchByVisitor({ failSaved: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = new DeepStatsClient(beforeConsent);
    await client.initialize('checkout');
    await client.updateRuntimeOptions(accept);
    expect(client.getExperiment('checkout').get('variant')).toBe('control');
    expect(calls).toHaveLength(2); // no second attempt that could record a variant never shown
    warn.mockRestore();
  });

  it('client: keeps the variant for a signed-in user', async () => {
    const { calls } = mockFetchByVisitor();
    const client = new DeepStatsClient({ ...beforeConsent, user: { id: 'u1' } });
    await client.initialize('checkout');
    await client.updateRuntimeOptions(accept);
    expect(calls.map((c) => c.body.user.id)).toEqual(['u1', 'u1']);
    expect(calls[1].body.exposedAt).toBeTruthy();
  });

  it('provider: never asks with a temporary id when consent is read during hydration', async () => {
    const { calls } = mockFetchByVisitor();
    function Site() {
      const consented = useSyncExternalStore(() => () => {}, () => true, () => false);
      return <App consented={consented} />;
    }
    const container = document.createElement('div');
    document.body.append(container);
    container.innerHTML = renderToString(<Site />);
    render(<Site />, { container, hydrate: true });
    expect(await screen.findByText('variant:test')).toBeTruthy();
    expect(calls.map((c) => c.body.user.id)).toEqual(['saved-id', 'saved-id']);
    expect(calls.map((c) => c.body.skipExposure)).toEqual([true, undefined]);
  });

  it('provider: shows the saved visitor\'s variant when consent arrives later', async () => {
    const { recorded } = mockFetchByVisitor();
    let consent = () => {};
    function Site() {
      const [consented, setConsented] = useState(false);
      consent = () => setConsented(true);
      return <App consented={consented} />;
    }
    render(<Site />);
    await screen.findByText('variant:control');
    act(() => consent());
    expect(await screen.findByText('variant:test')).toBeTruthy();
    await waitFor(() => expect(recorded().map((c) => c.body.user.id)).toEqual(['saved-id']));
  });
});

describe('visitor who accepts before the experiment has loaded', () => {
  it('shows the variant without waiting for the exposure to be recorded', async () => {
    localStorage.clear();
    const recorded: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (!body.skipExposure) {
        recorded.push(body);
        return new Promise(() => {}); // recording never finishes
      }
      await new Promise((r) => setTimeout(r, 20));
      return Response.json({ experiments: { checkout: { variant: 'test' } } });
    }));
    let consent = () => {};
    function Site() {
      const [consented, setConsented] = useState(false);
      consent = () => setConsented(true);
      return <App consented={consented} />;
    }
    render(<Site />);
    act(() => consent());
    expect(await screen.findByText('variant:test')).toBeTruthy();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].exposedAt).toBeTruthy();
  });

  it('keeps the variant when a leftover id is cleared before accepting', async () => {
    const { recorded } = mockFetchByVisitor();
    const client = new DeepStatsClient(beforeConsent);
    await client.initialize('checkout');
    localStorage.removeItem(DEFAULT_DEVICE_ID_STORAGE_KEY);
    await client.updateRuntimeOptions(accept);
    expect(client.getExperiment('checkout').get('variant')).toBe('control');
    expect(recorded()).toHaveLength(1);
    expect(recorded()[0].body.user.id).toBe(localStorage.getItem(DEFAULT_DEVICE_ID_STORAGE_KEY));
  });
});
