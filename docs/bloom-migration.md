# Move an Allo integration to Expo

Allo runs one React Native app for web and Android. Expo Router owns its
routes, Bloom supplies the React components and Oxy Services handles sign-in.
Mention web mounts [the shared chat screens](./platform/sdk.md#embed-on-the-web)
under its own chat route. Mobile hosts can open Allo by URL. The reader
reviews the recipient and draft and chooses whether to send.

## Choose a destination

| Existing feature in the host app | Expo integration |
| --- | --- |
| Inbox or chat tab | Use the shared web inbox or open `https://allo.you/`. Preserve existing host routes. |
| Message on a profile | Pass the Oxy account ID to `directLinks`. A profile handle can change. |
| Reopen a conversation or message | Use the conversation ID with `directLinks` or the conversation and event IDs with `messageLinks`. |
| Share a post, clip or story | Pass the user-approved permalink to `shareLinks`. Include suggested Oxy account IDs only when the reader selected them. |
| Public channel or post | Use `channelLinks` with the channel handle and optional post ID. |
| Read a managed team's snapshot on a backend | Keep the [server integration](../packages/sdk/README.md). |

The [URL contract](../packages/frontend/README.md#links-from-mention-and-other-apps)
covers both HTTPS and `allo://`. The [TypeScript helpers](../packages/frontend/lib/links.ts)
ship as `@oxy.so/allo-sdk/links`. They share [the app's fixtures](../packages/frontend/__tests__/links.test.ts).
Opening links needs no checkout of Allo, device registration or chat service credentials.

## Update a link-based host

1. Remove the old client library import, local package path, compiler step and
   bundled engine from the host's chat entry point. Keep unrelated app features
   and their dependencies. A backend using `@oxy.so/allo-sdk/server` can keep it.
2. Keep existing routes in the host. Translate each destination to its validated
   ID or handle. Discard unknown query parameters. Only carry text the reader
   explicitly chose to share.
3. Open the HTTPS destination on web. On Android a verified link can open the
   installed app. A host that explicitly tries the `allo://` scheme should offer
   the matching HTTPS destination if no app handles it. Other platforms can
   use the web app.
4. Let Allo resolve its own session. The recipient picker, device access and
   final send belong to Allo. Opening a destination gives the host no delivery
   receipt. Keep the original post or draft available when the reader returns.

Never transfer an Oxy token, session identifier, device record, invitation
secret or encryption key in a URL. Draft text and IDs in a link can be visible
in browser history or logs. Prefer a short permalink to the content itself.
For a private conversation, open it without text and let the reader compose in Allo.

## Verify the handoff

- Verify the generated URLs for an empty draft, emoji, line breaks, `&`, `+`,
  duplicate recipients, invalid IDs and a missing native handler. Check that
  a rejected destination stays in the host.
- With isolated fixtures, open a chat or share link while signed out. Allo
  should ask for sign-in. A public channel can open without signing in.
- Check an existing chat, a new recipient and a link to an unavailable
  conversation. Cancelling or returning to the host must leave messages unsent.
  Exercise account changes with temporary identities only.

From the Allo workspace root run `bun run typecheck:app` and `bun run test:app`.
The [frontend guide](../packages/frontend/README.md#runtime-and-checks) covers
the isolated browser test and upgrade checks. Preserve the existing web
origin, Android application ID, signing identity and account-specific storage
on an Allo upgrade. A development build has a separate sandbox.
