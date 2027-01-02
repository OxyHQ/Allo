# Allo SDK

The root entry exports the `TeamSnapshot` type. Choose an entry point for the
work you need.

- `@oxy.so/allo-sdk/react` exports the Expo inbox, conversation, recipient picker,
  public channel and account-scoped provider for approved first-party web apps.
- `@oxy.so/allo-sdk/links` builds HTTPS and app links. It runs without React.
- `@oxy.so/allo-sdk/copy-worker` installs the packaged web worker at build time.
- `@oxy.so/allo-sdk/server` reads managed-team snapshots on a backend. This
  entry needs `@oxy.so/core >=7 <8`. Web and Expo peers are optional for servers.

## Embed a web conversation

Install the Expo and React peers listed in the package manifest in your host.
Use the host's existing Bloom theme, Oxy provider and NativeWind pipeline.
Include the SDK's `dist/react/components/*.mjs` in Tailwind's source scan.
In a Node build step before Metro starts or exports, install the worker from
the same version of the SDK.

```js
import { copyAlloWorker } from '@oxy.so/allo-sdk/copy-worker';

await copyAlloWorker('public');
```

Serve `/allo-engine.js` directly as JavaScript on the host origin, including
on deep links. Exclude it from HTML fallback and service worker caches. Keep
the host's worker policy scoped to its own origin. See the
[host checklist](../../docs/platform/sdk.md#embed-on-the-web).

Keep the provider on the parent route while its child screens change. Load that
route on demand. The host maps typed destinations to its router.

Give the chat a bounded, flexible container. Bloom measures the space inside
the panel, so an embed can show one pane on a wide desktop. With Bloom
24.12.2 or later the profile slides away without rewrapping messages or
displacing the reader. Test resizing with a profile open, then return to
the same draft and scroll position.

The group inspector and contact profiles reuse the workspace's account list.
Opening a profile or returning through a shared group keeps resolved names
visible even when directory access drops. The list belongs to the active
session and follows the same supervision rules as the inbox.

```tsx
import {
  AlloChatProvider, AlloConversationScreen, AlloInboxScreen, type AlloNavigate,
} from '@oxy.so/allo-sdk/react';

export function Chats({ id, language, navigate }: {
  id?: string;
  language: string;
  navigate: AlloNavigate;
}) {
  return (
    <AlloChatProvider deviceName="Example web" language={language} navigate={navigate}>
      {id ? <AlloConversationScreen id={id} /> : <AlloInboxScreen />}
    </AlloChatProvider>
  );
}
```

For URL drafts, pass `onDraftAccepted` to the conversation or compose screen to
remove `text` and `to` from the active route. The callback runs when the signed-in
session receives the draft. Keep the route mounted and give each new navigation
a separate screen key. No action is sent on receipt.

Use `AlloComposeScreen` for a draft and optional suggested recipients, and
`AlloChannelScreen` for a channel handle and optional post ID. `onClose` hands
exit back to the host. `onCall` lets it open Allo for a call. The reader
confirms the action in Allo. The SDK never starts a call or sends a draft
because a route loaded.

## Reading a team snapshot

```ts
import { alloTeamForOxyService } from '@oxy.so/allo-sdk/server';

const team = alloTeamForOxyService(oxy); // the process's one OxyServer
const snapshot = await team.snapshot(capability); // TeamSnapshot | null
```

Every request carries two things, and neither replaces the other:

- **The caller's Oxy service token** — transport identity. It is minted by
  `OxyServer.createServiceClient` for Allo's audience (`SERVICE_AUDIENCE`,
  `oxy-service:<Allo's application id>`) from the process's attested workload
  identity (Oxy ADR 0026/0049). No API key, internal scope or app consent is
  involved.
- **The team's capability** (`x-allo-team-capability`) — the resource grant.
  Membership and operation checks are Allo's, whoever the caller is.

`snapshot` answers `null` when the capability names no team, and throws for
any other refusal (a missing or inactive service identity, an outage), so an
authentication failure is never read as "no team".

`createServiceClient` mints from workload identity only, so the read is open to
Oxy-attested workloads. An `OxyServer` configured only with `serviceAuth` (an
external application's API key pair) has no workload identity to mint from, so
its snapshot reads fail; there is no second, key-based path.

## 1.0.0 — the snapshot read always authenticates

0.x exported `AlloTeamAccessClient`, whose default constructor called the
snapshot route with bare `fetch` and no token. That client is gone, so Allo can
require a service token on the route.

- Removed: the `AlloTeamAccessClient` class and its root export. Its shape
  survives as the `AlloTeamAccessClient` interface in `/server`.
- Unchanged: `alloTeamForOxyService(oxy)`, `SERVICE_AUDIENCE`, the
  `TeamSnapshot` type and everything in `/links`.

A backend that already used `alloTeamForOxyService` only bumps the version.
