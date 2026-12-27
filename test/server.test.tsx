// @vitest-environment node
import { Suspense } from 'react';
import { renderToPipeableStream } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { DeepStatsProvider, useExperiment, useLogEvent } from '../src/index.js';

function Variant() {
  return <p>variant:{useExperiment('checkout').variantName}</p>;
}
function Page() {
  useLogEvent();
  return <h1>page text</h1>;
}

it('puts the page in the server HTML, with the fallback in place of the experiment', async () => {
  const { PassThrough } = await import('node:stream' as string);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const digests: string[] = [];
  const html = await new Promise<string>((resolve, reject) => {
    let out = '';
    const sink = new PassThrough();
    sink.on('data', (chunk: unknown) => (out += chunk)).on('end', () => resolve(out));
    const { pipe } = renderToPipeableStream(
      <DeepStatsProvider apiKey="k" consent={undefined}>
        <Page />
        <Suspense fallback={<p>waiting</p>}><Variant /></Suspense>
      </DeepStatsProvider>,
      { onAllReady: () => pipe(sink), onShellError: reject, onError: (e: any) => void digests.push(e.digest) }
    );
  });
  expect(html).toContain('page text');
  expect(html).toContain('waiting');
  expect(html).not.toContain('variant:');
  expect(digests).toEqual(['BAILOUT_TO_CLIENT_SIDE_RENDERING']); // so Next.js doesn't report an error
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
