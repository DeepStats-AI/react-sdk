import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeepStatsProvider, useExperiment, useLogEvent } from '../src/index.js';
import { mockFetch } from './helpers.js';

beforeEach(() => localStorage.clear());
afterEach(() => cleanup());

function Variant() {
  const { variantName } = useExperiment('checkout');
  return <p>variant:{variantName}</p>;
}

describe('DeepStatsProvider', () => {
  it('shows the loading component until assignment resolves, then the variant', async () => {
    mockFetch();
    render(
      <DeepStatsProvider apiKey="k" loadingComponent={<p>loading</p>}>
        <Variant />
      </DeepStatsProvider>
    );
    expect(await screen.findByText('variant:test')).toBeTruthy();
  });

  it('falls back to control when assignment fails', async () => {
    mockFetch({});
    render(
      <DeepStatsProvider apiKey="k">
        <Variant />
      </DeepStatsProvider>
    );
    expect(await screen.findByText('variant:control')).toBeTruthy();
  });

  it('does not re-assign when the parent re-renders with an inline user object', async () => {
    const { calls } = mockFetch();
    let bump = () => {};
    function App() {
      const [n, setN] = useState(0);
      bump = () => setN((x) => x + 1);
      return (
        <DeepStatsProvider apiKey="k" user={{ id: 'u1', custom: { plan: 'pro' } }}>
          <span>render:{n}</span>
          <Variant />
        </DeepStatsProvider>
      );
    }
    render(<App />);
    await screen.findByText('variant:test');

    await act(async () => bump());
    await act(async () => bump());
    expect(screen.getByText('render:2')).toBeTruthy();
    expect(screen.getByText('variant:test')).toBeTruthy();
    // One request for the variant, one to record that it was shown.
    expect(calls.filter((c) => c.url.endsWith('/v1/assign'))).toHaveLength(2);
  });

  it('re-assigns when the user actually changes', async () => {
    const { calls } = mockFetch();
    function App({ id }: { id: string }) {
      return (
        <DeepStatsProvider apiKey="k" user={{ id }}>
          <Variant />
        </DeepStatsProvider>
      );
    }
    const { rerender } = render(<App id="u1" />);
    await screen.findByText('variant:test');
    rerender(<App id="u2" />);
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/v1/assign'))).toHaveLength(4));
    expect(calls.map((c) => c.body.user.id)).toEqual(['u1', 'u1', 'u2', 'u2']);
  });

  it('useLogEvent sends events through the client', async () => {
    const { calls } = mockFetch();
    let log: ReturnType<typeof useLogEvent> = async () => {};
    function Logger() {
      log = useLogEvent();
      return <p>ready</p>;
    }
    render(
      <DeepStatsProvider apiKey="k">
        <Logger />
      </DeepStatsProvider>
    );
    await screen.findByText('ready');
    await waitFor(() => expect(log('cta_click')).resolves.toBeUndefined());
    expect(calls.some((c) => c.body.event === 'cta_click')).toBe(true);
  });

  it('shows the real variant before consent and records the exposure on consent', async () => {
    const { calls } = mockFetch();
    let consent = () => {};
    function App() {
      const [enabled, setEnabled] = useState(false);
      consent = () => setEnabled(true);
      return (
        <DeepStatsProvider apiKey="k" loggingEnabled={enabled ? 'enabled' : 'disabled'} disableStorage={!enabled}>
          <Variant />
        </DeepStatsProvider>
      );
    }
    render(<App />);
    expect(await screen.findByText('variant:test')).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0].body.skipExposure).toBe(true);
    expect(localStorage.length).toBe(0);

    act(() => consent());
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body.exposedAt).toBeTruthy();
    expect(screen.getByText('variant:test')).toBeTruthy();
    expect(localStorage.length).toBe(3); // the device id, when it was saved, and the variant
  });

  it('throws a helpful error outside the provider', () => {
    // React and jsdom both report the (expected) render error; keep the output quiet.
    const quiet = (e: ErrorEvent) => e.preventDefault();
    window.addEventListener('error', quiet);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => render(<Variant />)).toThrow(/within <DeepStatsProvider>/);
    } finally {
      window.removeEventListener('error', quiet);
      spy.mockRestore();
    }
  });
});
