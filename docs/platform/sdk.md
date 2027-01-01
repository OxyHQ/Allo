# Integrate with Allo

Use [Allo links](../../packages/frontend/README.md#links-from-mention-and-other-apps)
for user-facing actions. Use the [server SDK](../../packages/sdk/README.md)
for a managed-team snapshot. These integrations have separate responsibilities.

## Open Allo from another app

A profile button opens a conversation by Oxy account ID. A share action opens
the recipient picker with a draft. A notification about a specific message
can identify its conversation and event. See the [Expo migration guide](../bloom-migration.md)
for the route mapping and fallback behavior.

For example, sharing the public permalink `https://mention.org/p/p1` produces
`https://allo.you/share?text=https%3A%2F%2Fmention.org%2Fp%2Fp1`. Pass the raw
permalink into the URL builder once. Pre-encoding it would put the escaped
string into the draft.

The [frontend module](../../packages/frontend/lib/links.ts) is the reference
implementation. Each valid destination has `web` and `app` forms. An invalid
destination returns `null`. The client should keep the reader on the current
screen in that case.

Allo authenticates access to chats and lets the reader decide when to send.
Its [session component](../../packages/frontend/components/Session.tsx) owns
one chat client for the active account. Another app should never register an
Allo device, open the chat socket or read the device vault to render a link.

## Read a managed team on a server

`@oxy.so/allo-sdk` exports the `TeamSnapshot` type. The `/server` entry point
exposes `alloTeamForOxyService` for authorized server workloads. Keep the
team capability and service credentials on the server. See the
[managed-team contract](./managed-teams.md) and the
[server example](../../packages/sdk/README.md#reading-a-team-snapshot).

## What is not built yet

The published package has no React conversation viewer or link-building
subpath. Host apps can expose a link to Allo, but cannot embed its private
history, enumerate its recent chats or send in the background through this
SDK. The app currently targets Android and web. Use HTTPS where a native
handler is unavailable.
