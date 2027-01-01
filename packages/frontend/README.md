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
[fixtures](__tests__/links.test.ts) check both URL forms. The server SDK is
independent of this module. Allo owns sign-in and opens a draft. Only an
explicit user action sends it.

| Action | Web | App |
| --- | --- | --- |
| Open a chat by Oxy account or existing conversation ID | `https://allo.you/c/ada_1` | `allo://c/ada_1` |
| Open a chat with a draft | `https://allo.you/c/ada_1?text=Hi%20Ada` | `allo://c/ada_1?text=Hi%20Ada` |
| Pick recipients | `https://allo.you/share?text=Hi%20there` | `allo://share?text=Hi%20there` |
| Suggest recipients | `https://allo.you/share?text=Hi&to=ada_1,luz-2` | `allo://share?text=Hi&to=ada_1,luz-2` |
| Open a message | `https://allo.you/c/thread_1/event_2` | `allo://c/thread_1/event_2` |
| Open a public channel or post | `https://allo.you/ch/lago/post_1` | `allo://ch/lago/post_1` |

`directLinks(id, text?)` and `shareLinks(text, ids?)` return `{ web, app }`.
IDs match `[A-Za-z0-9_-]+`. The helpers trim IDs, discard invalid recipient
suggestions, remove duplicates in order and keep the first 20. The direct helper
returns `null` for an invalid ID. Text is trimmed, limited to 4096 Unicode code
points and encoded with `encodeURIComponent`. Empty text omits `?text` on a
direct link and yields `null` for a share link. Supply only user-approved
share text. URLs may remain in browser history. Never include credentials,
session data or device state. Omit the final post ID to open a channel.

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

Install Playwright Chromium or set `ALLO_BROWSER_CHANNEL=chrome` for local
Chrome. The smoke test intercepts remote requests and exercises the exported
bundle, Worker headers, storage, Commons dialog, discovery and links.
The web deploy requires a green main commit and the existing `BLOOM_WEB_DEPLOY`
switch. Android CI checks compilation. Manual dispatch builds a development
APK only. Verify the upgrade with test data on an authorized device before
any store rollout.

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
