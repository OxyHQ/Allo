# Allo for web and Android

The single Allo app uses Expo Router, React Native, NativeWind and the React
components from `@oxy.so/bloom`. Install from the workspace root with the Bun
version pinned there. Expo, React and Oxy packages resolve from `bun.lock`.
Oxy Services owns the account dialog, including the Commons QR on desktop.

## Run locally

```sh
bun install --frozen-lockfile
packages/engine/scripts/build-wasm.sh
bun run dev:frontend
```

Metro listens on port 8140. Development uses Allo on `http://localhost:4140`.
Release bundles use `https://api.allo.you`. See [server setup](../backend/README.md).
Build the engine's release wasm before starting Metro. The worker bundle refuses
a test engine. Android needs a native build with the [Expo module](modules/allo-engine/README.md)
and the existing JNI client. The application ID is `you.allo.app`. A build with
`APP_VARIANT=development` uses a separate sandbox and cannot validate upgrades
to an installed release.

## Links from Mention and other apps

Use [the typed helpers](lib/links.ts) as the contract. The
[fixtures](__tests__/links.test.ts) check both URL forms. For another app see
[the migration guide](../../docs/bloom-migration.md). Other clients import these helpers
from `@oxy.so/allo-sdk/links`. Mention web uses [the same screens](../../docs/platform/sdk.md#embed-on-the-web)
through `@oxy.so/allo-sdk/react`. Opening a share destination prepares a draft. Only an explicit user
action sends it.

| Action | Web | App |
| --- | --- | --- |
| Open the inbox | `https://allo.you/` | `allo://` |
| Open a chat by Oxy account or existing conversation ID | `https://allo.you/c/ada_1` | `allo://c/ada_1` |
| Open a chat with a draft | `https://allo.you/c/ada_1?text=Hi%20Ada` | `allo://c/ada_1?text=Hi%20Ada` |
| Pick recipients | `https://allo.you/share?text=Hi%20there` | `allo://share?text=Hi%20there` |
| Suggest recipients | `https://allo.you/share?text=Hi&to=ada_1,luz-2` | `allo://share?text=Hi&to=ada_1,luz-2` |
| Open a message | `https://allo.you/c/thread_1/event_2` | `allo://c/thread_1/event_2` |
| Open a public channel or post | `https://allo.you/ch/lago/test-post` | `allo://ch/lago/test-post` |

`inboxLinks` is a `{ web, app }` pair. The following functions return a pair
or `null` when the destination is invalid.

- `directLinks(id, text?)` opens an account or conversation. Empty text omits
  `?text`.
- `shareLinks(text, ids?)` requires a nonempty draft. It trims recipient IDs,
  discards invalid suggestions, removes duplicates in order and keeps the
  first 20.
- `messageLinks(conversationId, eventId)` opens an existing message.
- `channelLinks(handle, postId?)` opens a channel or one of its posts. It
  trims the handle, removes a leading `@` and lowercases it. The resulting
  handle must match `[a-z0-9_]{3,32}`. Public channel post IDs must be
  8–64 characters long.

IDs are trimmed and must match `[A-Za-z0-9_-]+`. Draft text is trimmed and
limited to 4,096 Unicode code points. Unpaired UTF-16 surrogates become `U+FFFD`.
Pass raw text. The helpers apply `encodeURIComponent` once. Allo receives
the same draft via a web link or its app scheme. The [native intent
handler](app/+native-intent.tsx) keeps query delimiters inside the draft
encoded until Expo parses the route. For example, sharing `A&B + %20` keeps
the literal `%20` and never adds a recipient from the text.
Supply only user-approved share text. URLs may remain in browser history.
Never include credentials, session data or device state.

## Runtime and checks

The React host in `lib/chat` calls the deployed Rust client through the web
worker or native module. The existing account-specific vault and device records
are reopened in place. Preserve storage identifiers, origin, application ID and
signing identity across upgrades. Avoid clearing storage while diagnosing a
device.

From the root, run `bun run typecheck:app` and `bun run test:app`. For the
isolated integration suite use the backend test environment, temporary Postgres,
`ALLO_KT_BIN` and `packages/engine/scripts/build-wasm.sh --test-log`, then run
`bun run test:app:integration`. Rebuild the release wasm before exporting.

```sh
packages/engine/scripts/build-wasm.sh
bun run build:frontend
cd packages/frontend
node scripts/smoke-web.mjs
```

The web build enables Metro tree shaking. Keep the app package's `sideEffects`
declaration so the schema configuration runs before the compiled parsers.
The browser smoke test checks the exported app with Trusted Types enforced.
If the configuration disappears, an otherwise caught Zod code-generation
probe violates the browser policy. Keep that check enabled.

Install Playwright Chromium or set `ALLO_BROWSER_CHANNEL=chrome` for local
Chrome. The smoke test intercepts remote requests and exercises the exported
bundle, Worker headers, storage, Commons dialog, discovery and links.
The web deploy requires a green main commit and the existing `BLOOM_WEB_DEPLOY`
switch. Android CI merges the app manifest and compiles Kotlin. Expo's
`android.allowBackup` stays off even when the audio encoder declares a
different default. To verify the packaged app, run `:app:assembleDebug`
after prebuild and check the APK manifest. Manual dispatch builds a
development APK only. Verify the upgrade with test data on an authorized
device before any store rollout.

## Media and chat organization

Use the attachment preview control to open a photo, video or audio message in
place. The player receives the opened local file only after the existing Rust
client authenticates it. Web previews use short-lived blob URLs. Android uses
a private temporary file removed on close or backgrounding. The next app start
cleans up interrupted previews. Unsupported formats retain an explicit save
action. Voice messages use microphone access on demand. Stop to preview the
recording, then send or discard.

The account's local `allo.inbox.folders` record keeps archived and pinned chat
IDs, pinned event IDs, icon indices and sound preferences in the existing format.
Per-chat mute controls app sounds. Channel push remains a separate setting.
Message text, search queries and unsent drafts stay out of that record. Drafts
are held in memory for the current session.

## Voice and video calls

Open an established private chat or group and use its phone or camera button.
Keep Allo open to receive calls. Accept or decline from the incoming screen.
Minimise an active call to keep chatting. The Calls tab opens `/calls`, which
reads encrypted call summaries from the device's available chat history.
Redial requires a tap. Opening a chat or a share link never starts a call.

The Expo host uses the existing signed `/v1/calls` routes, device socket and
Rust engine. Offers, answers, relay candidates and room keys travel as sealed
`call` events. The React client holds signalling in memory. A completed call
can leave a `call_log` message in its conversation. Closing the call releases
local tracks immediately. The client also closes media when the account
changes, access is withdrawn or group membership changes.

On web, one tab handles an installation's call and consumes its inbox under
the existing device lock. Other tabs reload the owner's saved chat records.
The account-scoped `.callTab` slot contains a random tab label and expiry.
It clears on exit and expires after 30 seconds if the owner disappears.

Direct calls use WebRTC. The relay setting under Privacy applies to calls
that need to hide the caller's IP. A call requiring a relay needs working
TURN credentials. Groups additionally need the deployment's configured
LiveKit service and encrypted media support. The client joins only with a
current room ticket. Browser playback uses the bundled LiveKit worker from
Allo's own origin. The web CSP and Trusted Types checks remain in force.

The Chromium smoke test pairs two browser contexts using synthetic camera
and microphone streams. It checks remote tracks in both directions, video
playback, mute, camera, teardown and the encryption worker. The integration
suite uses a temporary database and identities to check call permissions,
the encrypted signalling path, group tickets and membership changes. Its
media adapter is a test double. Verify microphone routing and camera
permissions separately on an authorized Android development build.
