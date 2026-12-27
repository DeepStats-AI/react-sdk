# @deepstats/react-sdk

The React client SDK for [Deepstats](https://deepstats.co), an experimentation platform. It assigns users to experiment variants, records exposures, and logs the events your metrics are built from.

- A `<DeepStatsProvider>` plus hooks for React 18+
- Suspense-based loading: components never render a guessed variant
- ESM only, fully typed, no runtime dependencies

## Install

```bash
npm install @deepstats/react-sdk
```

`react` 18 or newer is a peer dependency.

## Quick start

Wrap your app in the provider, then read the variant with `useExperiment`:

```tsx
import { DeepStatsProvider, useExperiment, useLogEvent } from '@deepstats/react-sdk';

export function App() {
  return (
    <DeepStatsProvider
      apiKey={process.env.NEXT_PUBLIC_DEEPSTATS_API_KEY!}
      user={{ id: '123' }}
    >
      <Pricing />
    </DeepStatsProvider>
  );
}

function Pricing() {
  const experiment = useExperiment('pricing_banner');
  const logEvent = useLogEvent();

  return (
    <div className="card">
      {experiment.variantName === 'test' ? <TestBanner /> : <ControlBanner />}

      <button onClick={() => logEvent('upgraded_to_pro')}>
        Upgrade to Pro
      </button>
    </div>
  );
}
```

`useExperiment` suspends until the assignment comes back from the API. While it waits, the provider shows `loadingComponent` if you pass one, or nothing. If the assignment fails (network error, unknown experiment key) or takes longer than `timeoutMs`, the hook falls back to `control` for that visit. Returning visitors don't wait (see [Saved variants](#saved-variants)).

## API

### `<DeepStatsProvider>`

| Prop               | Type                          | Description                                                                           |
| ------------------ | ----------------------------- | ------------------------------------------------------------------------------------- |
| `apiKey`           | `string`                      | Your Deepstats client API key. If it's empty, no client is created.                   |
| `user`             | `User \| null`                | The signed-in user. If omitted, the anonymous device id is used as the user id.       |
| `experimentKey`    | `string`                      | Optional default experiment for `client.initialize()` (see [Client](#client)).      |
| `environment`      | `string`                      | Environment tag for this traffic, e.g. `development` (see [Environments](#environments)). |
| `consent`          | `'accepted' \| 'declined' \| null` | The visitor's cookie choice (see [Cookie consent](#cookie-consent)). Leave it out if your site doesn't ask. |
| `loggingEnabled`   | `'enabled' \| 'disabled'`    | `disabled` records no exposures or events until consent (see [Cookie consent](#cookie-consent)). Default `enabled`. |
| `disableStorage`   | `boolean`                     | `true` keeps the device id in memory only (see [Cookie consent](#cookie-consent)). Default `false`. |
| `timeoutMs`        | `number`                      | How long a visitor with no saved variant waits before seeing `control`, in milliseconds. `0` waits as long as it takes. Default `5000`. |
| `loadingComponent` | `ReactNode`                   | Shown while experiments are loading (see [Server-side rendering](#server-side-rendering)).                             |

You can pass `user` inline (`user={{ id }}`). The client is only rebuilt when its *contents* change, not when a new object is passed on re-render.

### Hooks

| Hook                          | Returns                                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------ |
| `useExperiment(key)`          | `{ variantName, handle, loading }`. `handle.get(field)` reads any experiment parameter.          |
| `useLogEvent()`               | `(event, metadata?) => Promise<void>`                                                            |
| `useDeepStatsClient()`        | The underlying `DeepStatsClient`, or `null` before it is created.                                |
| `useDeepStatsCurrentUserId()` | The user id in use: `user.id` if set, otherwise the anonymous device id.                         |

The hooks must be used inside `<DeepStatsProvider>`.

### Client

`useDeepStatsClient()` returns the client behind the provider. Most apps only need the hooks above; use the client for anything they don't cover.

- `initialize(experimentKey?)`: fetches the assignment for one experiment, or uses the saved one. Throws if there is no saved variant and the key is unknown, the request fails or it takes longer than `timeoutMs`.
- `getExperiment(key)`: returns `{ get(field) }`. Field lookup is case-insensitive. Unknown keys return `control`.
- `logEvent(event, metadata?)`: sends an event. If `metadata.value` is a number, boolean or string, it is also sent as the event's top-level value.
- `getCurrentUserId()`: the user id, or the device id for anonymous users.
- `setConsent('accepted' | 'declined' | null)`: applies a cookie choice (see [Cookie consent](#cookie-consent)).
- `updateRuntimeOptions({ loggingEnabled?, disableStorage? })`: changes logging and storage after start-up (see [Cookie consent](#cookie-consent)).
- `getRuntimeOptions()`: the current `loggingEnabled` and `disableStorage`.

### Exposures

An exposure is recorded in the background once a visitor's variant is ready (the first `useExperiment(key)` render for that experiment). Reading it again with `handle.get()` sends no extra request. A visitor who sees `control` because the API failed or timed out isn't recorded.

### Events

`logEvent` can be called at any time. Events logged before the SDK is ready are sent once it is, and a request already under way finishes even if the visitor leaves the page, so you don't need to wait before following a link:

```tsx
<a href="/pricing" onClick={() => logEvent('get_started_clicked')}>Get started</a>
```

## Saved variants

Each variant is saved in `localStorage` under `deepstats.experiments`. On later visits it's shown straight away, even if the API is slow or down, and the SDK checks for changes in the background. A change is used from the next visit, so the page never changes during one.

A saved variant is only used for the same user, API key and environment. Those are stored as a hash, not as plain text. Nothing is saved without consent, or while `disableStorage` is `true`.

## Environments

Every assignment and event is tagged with an environment. Experiment results only count `production` traffic, so testing on `localhost` doesn't affect your results. You'll still see that traffic in the events view.

The environment is, in order:

1. the `environment` prop
2. `NEXT_PUBLIC_DEEPSTATS_ENVIRONMENT` (or `DEEPSTATS_ENVIRONMENT`)
3. `NODE_ENV`, so `next dev` sends `development`
4. `production`

Names are lower-cased; `prod`, `dev` and `stage` become `production`, `development` and `staging`. A user exposed in development is a separate exposure from the same user in production.

## Cookie consent

If your site asks for consent, pass the visitor's choice. The SDK does the rest:

```tsx
<DeepStatsProvider apiKey={key} consent={consent}>
```

| `consent`    | What the SDK does |
| ------------ | ----------------- |
| `undefined`  | Your site is still reading the saved choice. Experiments wait for it, for up to `timeoutMs`. |
| `null`       | No choice yet. Visitors see their real variant, but nothing is recorded or saved. |
| `'accepted'` | Records exposures and events, and remembers the visitor. |
| `'declined'` | Visitors still see a variant, but nothing is recorded, and anything the SDK saved before is removed. |

The variant on screen never changes when the visitor makes a choice. If they have your site open in several tabs, all of them share one visitor from then on.

Before a choice, exposures and events (up to 100) are held in memory. On accept, they're recorded with their original times, so clicks made before consent count towards the variant the visitor saw. Exposures more than 24 hours old are recorded at the time of consent instead.

For finer control, leave `consent` out and set `loggingEnabled` and `disableStorage` yourself. With those, turning storage on reuses a device id saved on an earlier visit, which can change the variant on screen.

Before consent, the variant request still sends the user id (or an in-memory device id) to the Deepstats API, but nothing is stored on the device or recorded. If your policy is that nothing may be sent before consent, don't render the provider until the visitor accepts.

If the visitor never consents, held exposures and events are discarded when the page closes.

## Server-side rendering

You can put the provider around your whole app. Everything inside it is in the server-rendered HTML except components that call `useExperiment`, because variants are only assigned in the browser. In their place, the HTML has the nearest `<Suspense>` fallback, or `loadingComponent` for the whole provider if there isn't one. Wrap each experiment in its own `<Suspense>` to keep the rest of the page visible:

```tsx
<Suspense fallback={<HeadlinePlaceholder />}>
  <Headline /> {/* calls useExperiment */}
</Suspense>
```

## Data the SDK sends

Each request to the Deepstats API includes:

- the user object you pass (`id`, `custom`)
- a random device id, stored in `localStorage` under `deepstats.device_id`, along with when it was saved (or kept in memory if storage is blocked or `disableStorage` is set)
- the browser's user agent and language
- the environment (see [Environments](#environments))
- for events: the event name, metadata, timestamp and SDK version

**Don't send personal data.** Never put names, email addresses, phone numbers, postal addresses, payment details, or health or other sensitive information in `user.id`, `user.custom` or event metadata. For `user.id`, use an internal ID such as `12345`, not an email address or username.

## Development

```bash
npm install
npm test            # vitest unit tests
npm run typecheck
npm run build       # emits dist/
npm run test:esm    # checks the built package imports cleanly in Node
```

## License

[MIT](./LICENSE)
