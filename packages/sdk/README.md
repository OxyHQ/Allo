# Allo SDK

- `@oxy.so/allo-sdk/server`: the managed-team snapshot read, for backends.
  Requires `@oxy.so/core >=7 <8` (an optional peer: the root entry never loads it).

The root entry re-exports the `TeamSnapshot` type. Links into Allo (start a direct conversation, hand Allo something to
send) are AlloSDK's Bloom module `AlloLinks` (`bloom/lib/allo-links`), whose every link opens a route of Allo's app; the
TypeScript copy (`@oxy.so/allo-sdk/links`, 1.x) was removed in 2.0.0, unused and diverging.

## AlloSDK for Bloom (`bloom/`)

The Bloom library other Oxy apps take as a path dependency (Mention), and Allo's own app (`packages/frontend`) hosts. Its chat
screens are written once here and every app shows the same ones (ADR 0003, milestone 3).

The rules it keeps:

1. **Three layers, each usable alone**: the engine (`AlloEngine`, no UI) under `AlloChat` (the device's logic:
   registration, sealing, sync) under the screens. A view draws plain values; a screen feeds them from its
   `AlloChat`.
2. **The host owns navigation and theme**: no screen knows a route. They take callbacks (open a conversation, open a
   person, back) and inherit the host's theme as any view does; nothing paints a background of its own.
3. **No app-specific branches**: nothing says "if Mention". What differs between hosts is an option or a callback the
   host fills (`invitation`, `onProfile`).
4. **A small, stable public API**. The screens and the rule:
   - `AlloInboxScreen(chat:people:onOpen:invitation:root:leading:channels:onOpenChannel:)`: the recent chats, New message,
     and given `channels` the channels the reader follows or runs as rows of the same list (nothing about devices: they are
     `AlloDevicesList`, in the host's settings); `root` and
     `leading` for a host whose first screen it is (Allo's app: its shell's menu, no Back), as `AlloChannelsScreen` takes them.
   - `AlloDevicesList(chat:)`: the account's devices (`AlloChat.devices()`), this one marked and each other one with Remove
     (`AlloChat.removeDevice`), plain content for a host's settings page (Allo's Settings → Devices).
   - `AlloConversationScreen(chat:people:conversationId:onProfile:)`: the messages, the messaging bar.
   - `AlloConversationView(mode:)`: the same conversation for a chat (`.chat`) or a channel (`.channel(channels, handle)`),
     whose posts are its messages; the composer only for the channel's admins, Follow and its notifications for the rest.
   - `AlloChatsInAlloScreen(conversationId:)`: the card that says the chats are in Allo, opening Allo at once.
   - `alloChatPlaceHere()` / `alloChatPlace(web:alloInstalled:)`: where the chats go, decided once: the web
     always in the page (`.web`, the screens over the page's own device, as X Chat is part of x.com); a phone
     with Allo installed opens Allo at the same place; without it the screens run in the app with a quiet "Get Allo".
     `alloChatNotifiesHere()`: an app beside an installed Allo takes no chat notifications.
   - `AlloSendSheet`: "Send to" in a share sheet. It always sends directly from the app, Allo installed or not.
5. **Loaded only when needed**: an app imports the chat screens only where the chats are shown, and the engine
   starts on the first `start()`, when the chats open or the share sheet sends. On the web its wasm (and its glue)
   runs in a worker of its own whose script (`worker-<hash>.js`) loads only then, never with the app's first page and
   never on its thread; a web build of the host needs the
   engine built first (`packages/engine/scripts/build-wasm.sh`), and its pages need `'wasm-unsafe-eval'` in
   `script-src`.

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
