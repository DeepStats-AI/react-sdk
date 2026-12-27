import { vi } from 'vitest';

export interface Call {
  url: string;
  body: any;
  headers: Record<string, string>;
}

/** Mocks global fetch. `/v1/assign` answers with `experiments`; everything else 204s. */
export function mockFetch(experiments: Record<string, any> = { checkout: { variant: 'test' } }) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({
      url,
      body: JSON.parse(String(init.body)),
      headers: init.headers as Record<string, string>,
    });
    if (url.endsWith('/v1/assign')) {
      return new Response(JSON.stringify({ experiments }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fn);
  return { fn, calls };
}
