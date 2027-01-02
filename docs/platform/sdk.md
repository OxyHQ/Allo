# Integrate with Allo

A host can open Allo by URL or embed the Expo chat screens in an approved
first-party web app. Server integrations use a separate entry point.

## Embed on the web

Follow the [SDK example](../../packages/sdk/README.md#embed-a-web-conversation).
The component entry builds directly from [the Expo app](../../packages/frontend/embed.tsx).
The app and the package share inbox, conversation, attachments, reactions, profile,
message grouping and the existing device lifecycle.

1. Verify that the host origin and Oxy client are approved for Allo. The Oxy
   provider supplies its own client ID and current session. Never pass tokens
   or app assertions through URLs or UI properties.
2. Serve the matching worker from the host's public root. Confirm a direct
   JavaScript response and check the production CSP. A strict Trusted Types
   policy can admit that exact same-origin worker path. Keep scripts,
   frames and unrelated worker destinations restricted.
3. Mount the chat provider only when someone opens chat. Navigating between
   the inbox and a thread should keep one provider alive. Use the available
   panel width for the layout, including within a wide desktop window.
   The embedded workspace passes its split threshold to Bloom. Keep the host
   container flexible and let the workspace handle the profile transition.
4. Route the destination and optional message ID back through the host.
   Keep drafts unsent until the reader explicitly sends. If the route is
   invalid, retain a way back to the inbox.
5. Test switching accounts and leaving chat. An embedded web origin has its
   own device. Its history follows the normal synchronization rules.
   Keep account administration, native push and foreground calls in Allo.

## Open Allo from another app

A profile button opens a conversation by Oxy account ID. A share action opens
the recipient picker with a draft. A notification about a specific message
can identify its conversation and event. See the [Expo migration guide](../bloom-migration.md)
for the route mapping and fallback behavior.

For example, sharing the public permalink `https://mention.org/p/p1` produces
`https://allo.you/share?text=https%3A%2F%2Fmention.org%2Fp%2Fp1`. Pass the raw
permalink into the URL builder once. Pre-encoding it would put the escaped
string into the draft.

Use `@oxy.so/allo-sdk/links` for the [same builders](../../packages/frontend/lib/links.ts) as Allo. Each valid destination has `web` and `app` forms. An invalid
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

The public SDK doesn't expose background message sending, host access to
the device vault or a headless inbox. Native hosts open Allo links. Use HTTPS
where a native handler is unavailable.
