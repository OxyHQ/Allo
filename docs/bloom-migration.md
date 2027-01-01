# Historical migration notes

See [the current Expo app](../packages/frontend/README.md) for the supported setup.

> Historical reference only. The former standalone client and its build instructions below have been retired.

# Allo on Bloom

> **Historical in part.** This is the plan of 2026-12-10. The TypeScript SDK it describes as today's (`@allo/core`,
> `@allo/react`, `packages/core`, `packages/react`) and the Expo app were deleted (#475), and its questions 1 to 3 were
> answered by ADR 0003. The SDK today is AlloSDK: [`platform/sdk.md`](./platform/sdk.md).

Status: plan, 2026-12-10. The app itself is built: [`allo-bloom-app.md`](./allo-bloom-app.md) (2026-12-11). Branch `bloom` (created from `main` on 2026-12-10; Allo keeps only `main` and `bloom`).
Owner decisions this plan follows (binding):

1. Build an Allo SDK so Mention and the other Oxy apps can send posts and stories to people in Allo, and give
   Mention's share sheet Instagram's "Send to" grid of people over its actions row.
2. Move Allo to Bloom using **Gemies as the base**: its Bloom app structure, shell, chat UI and the SDK's chat
   components, not Allo's current frontend (never launched publicly).

Nothing here changes Allo's API, MLS, key handling or chat transport. Each point that would is listed under
[Questions for the owner](#questions-for-the-owner) and waits for an answer.

## What Allo was on 2026-12-10 (main)

| Part | What it is |
| --- | --- |
| `packages/backend` | Express + Postgres (`api.allo.you`), deployed to ECS from `main`. Routes in `docs/platform/api-v1.md`. |
| `packages/core` (`@allo/core`) | The headless client: client instances (one Ed25519 key per installation), **MLS end-to-end encryption** (`ts-mls`, RFC 9420, behind a `CryptoEngine` interface), encrypted local storage, sync, outbox, media (AES-256-GCM blobs), history transfer and backup (HPKE, BIP39), presence, statuses, calls signalling. TypeScript, runs in Node, browsers and React Native. |
| `packages/react` (`@allo/react`) | Provider and hooks over core. |
| `packages/frontend` | Expo / React Native app (`you.allo.app`, `allo.you`), Oxy app id `oxy_dk_7b2f…0f60f`, on the React Bloom (`@oxy.so/bloom`) and the React-target Bloom language. Never launched publicly. |
| `packages/sdk` (`@oxy.so/allo-sdk`) | For other apps: `/links` (`alloDirectMessageLinks`, `alloShareLinks`, `openInAllo`) and `/server` (Homiio's managed-team snapshot). Mention's `main` uses `/links` for "Send in Allo". |
| `packages/contracts`, `packages/shared-types` | The v1 wire contract. |

What a plain Oxy session can do on Allo's backend (no Allo instance): the directory (`/api/directory/*`), profile
settings, blocks, reports, and register / list / revoke instances. **Everything about conversations is
instance-signed** (`X-Allo-Instance`, `X-Allo-Timestamp`, `X-Allo-Signature`, Ed25519 over the request): listing
conversations, members, events, sync, presence, the socket. The server stores ciphertext; it sees members, kinds,
epochs, timestamps and sizes, never a body, a group name, a receipt or a typing event. Message kinds (`appMessage.ts`):
text, edit, delete, reaction, read, delivered, media (image, video, audio, voice, file), conversation, poll,
poll_vote, location, contact, sticker, pin, call, call_log, clear_history, typing. A shared post is a text message
holding its permalink; there is no link-preview or post-card kind. Calls: 1:1 WebRTC (P2P/TURN) and group LiveKit
with per-sender keys; native ringing exists, coturn is not live.

## Sending from another app (phase 1)

Because a message can only be encrypted by an enrolled Allo device that is a member of the conversation's MLS
group, another app cannot "send to Allo" with an API call. What is built now uses only the existing contract:

- **`AlloSDK`**, a Bloom library in `packages/sdk/bloom` (beside the TypeScript `@oxy.so/allo-sdk`, never replacing
  it), depending only on Bloom and BloomUI:
  - `AlloLinks` (`lib/allo-links`): the links into Allo (the TypeScript `@oxy.so/allo-sdk/links` it replaced was
    removed in 2.0.0), plus
    `alloSendLinks(text, to:)` and `openInAllo` (the app's `allo://` link first on Android/iOS, the web app
    otherwise). One additive link parameter: `/share?text=…&to=<id>,<id>` names the people already chosen.
  - `AlloShare` (`state/allo-share`): who a share can go to, read **from Oxy, never from Allo**: the people the
    reader sent to lately (kept on the device, per account), then the people they follow (`GET /users/:id/following`),
    or Oxy's directory while searching (`GET /profiles/search`). Allo's own rule for who may be messaged
    (`lib/people/directorySearch.ts`): no federated, agent or automated accounts, never the reader. The host hands in
    its session as functions (`AlloPeople`): the SDK holds no token.
  - `AlloSendSheet` (`components/allo-send-sheet`): the grid (Bloom `Search`, `Grid`, plain `Card` tiles, `Avatar`,
    BloomUI's `AvatarSelectionMark`, skeleton, empty state), the host's actions row under it, and with somebody
    chosen a message line and Send. Send hands the share to Allo: one person opens their conversation with the text
    as a draft (`/c/<id>?text=`), several open Allo's picker with them chosen (`/share?text=&to=`). **The reader
    presses Send in Allo**; a link never sends by itself.
- **Mention** (`bloom`): the send plane and Share of a post open one share sheet (signed in): "Send to" over Add to
  your story (where stories are made), Copy link and Share (the system's sheet). Signed out they behave as before.

This was a hand-off, not Instagram's in-place send. **In-place send (ADR 0003, milestone 3, step 4)**: the host
passes `AlloSendSheet` an `AlloDirect` (its `AlloChat`, a device of the reader's chats registered silently on first
use) and Send goes to each person at once (`AlloSendModel.sendDirect`); the link hand-off stays only for whoever has no
device yet, or for every person when the host gives no `AlloDirect` (a signed-out reader). Mention's web is a device
of its own like its phones (ADR 0003, 2026-12-11: no frame). A
person a send failed for stays chosen, with "Couldn't send. Try again.".

Still to do for phase 1:
- Allo's picker (`share.tsx` on `main` today, the Bloom app later) reads `to=` and shows those people chosen.
  Additive; until then the picker opens with nobody chosen.
- Allo renders a mention.org permalink in a message as a post card (client-side unfurl from Mention's public post
  read): no new message kind, so every client stays able to read every message.

## Allo on Bloom, from Gemies (phase 3)

### What Gemies gives

| From | Reused as | Notes |
| --- | --- | --- |
| `Gemies/packages/native` | The app's shape (Bloom ADR 0012): `bloom.json`, `app/` routes, `components/`, `lib/`, `state/`, `locales/`, `assets/`; the Oxy session (`OxyAccount` over OxyCore/OxyHost, `OxyAccountSheet` sign-in); the shell (`AiChatShell` + `NavigationStack` tabs + drawer on BloomUI's `Sidebar`); CI (`android-kotlin-bloom.yml`, `deploy-web-beta.yml`, `native-purity.yml`), `check-bloom-against-origin.sh` and the pre-push hook. | Copied as a pattern (each app owns its app), not as code. |
| `Gemies/packages/sdk/bloom`, generic parts | Conversation list rows (`gemie-sidebar`: `SidebarRow`, avatar slot, unread, typing, selection), the thread (`gemie-thread`: `ThreadBubble`, `ThreadRows`, `ThreadStatus` typing dots), `chat-timeline` (windowing, date breaks, selection, find), `chat-transcript`, `message-bubble-group`, `chat-attachments` (contact, location, poll), `composer-suggestions`, `group-welcome`, `gemie-call-body`, `exchange-presentation`, ChatKit's `Attachment`/`ChatDraft`/`ChatSelection`/`ChatMedia`/`PlainText`/`ConversationExport`, `Search`. | **Extracted, never copied** (below). |
| `Gemies/packages/sdk/bloom`, Gemies parts | Not used: `gemie-chat` (`ChatHost` → `TurnAccess` → api.gemies.ai), ChatKit's store/turns/power/streaming, Ask Alia, gemie marks, questions, welcome deck. | |
| `Bloom/ui` | `ChatComposer` (`PortableComposer`, `ComposerBar`, `RecordingMeter`), `ChatIndicators` (`TypingWave`), `MediaParts`, `EmojiPicker`, `ActionMenu`, `SettingsDialog`, `AvatarSelectionMark`. Bloom's built-in `MessageBubble`, `TypingBubble`, `Composer`, `ImageMessage`, `Avatar` draw on Kotlin and the DOM. | `MessageList`, `ConversationRow`, `PersonRow`, `ChatInfoPanel`, `VoiceMessage`, `VoiceRecorder`, `ReactionPicker` are spec entries with no Kotlin/DOM emitter yet: Bloom gaps to close in Bloom. |
| `Bloom/stdlib` | `SocketIOClient.shared` (one connection, namespaces, auth per namespace, backoff, rooms), `LiveList`, `LivePresence`, `HTTPClient`, `KeyValueStore`, `SecureStore`, `FileStore`, `SecureRandom`, `AudioRecorder`, `CameraController`. | Allo's socket is namespace `/v1` with an instance-signed handshake. |

### One implementation per concept

The generic chat pieces move out of `GemiesSDK` into a shared package both apps use, in this order of preference:

1. **BloomUI** (`Bloom/ui/Sources/Chat…`) for what any Bloom app draws: conversation rows, the thread bubble and its
   rows, timeline windowing and date breaks, transcript pill, attachments (contact, location, poll), the call body,
   the avatar selection mark (done: `AvatarSelectionMark`; GemiesSDK's own copy moves onto it next).
2. A **`ChatKit` `.bloom` package** (in Bloom, as `ui/chat`, an optional package like `ui/social`) for the data
   side that is not Gemies': drafts, attachments, selection, reply target, media parts, export.

`GemiesSDK` then imports them and keeps only what is Gemies' (turns, streaming, tools, Ask Alia). Allo's app imports
the same.

Done for the conversation (2026-12-12): BloomUI's `Conversation` module (Bloom `docs/conversation.mdx`) holds the thread's list,
bubble, day labels, long-press menu, messaging bar and toolbar; GemiesSDK and AlloSDK's `AlloConversationScreen` both draw it. Each move is its own commit in Bloom plus the matching commit in Gemies, with Gemies' parity screenshots
unchanged.

### The blocker: end-to-end encryption on Bloom

A Bloom app compiles to Kotlin/Compose (no JavaScript engine: Gemies' APK purity gate) and to the DOM. `@allo/core`
is TypeScript over `ts-mls`, `@noble/*` and `@hpke/*`. Bloom has no Ed25519, X25519, HPKE, AES-GCM or MLS today, and
its web `SecureStore` is `localStorage`, which Allo's rules forbid for keys (`lib/allo/secrets.web.ts`). So the
Allo Bloom app cannot read or send a message until the client engine exists in Bloom. Options (owner decides,
[question 1](#questions-for-the-owner)):

| Option | What | Cost | Note |
| --- | --- | --- | --- |
| A. One Rust engine | MLS via OpenMLS or `mls-rs` (the roadmap's pending comparison) + the instance/sync/outbox logic in Rust; a Bloom native module (JNI `.so` on Android, wasm on the web, Swift later). `@allo/core` stays the reference and the conformance tests run against both. | Large; one audited crypto core for every platform. | The `.so` goes on the APK purity allowlist with its reason. |
| B. Port `@allo/core` to Bloom | The SDK in `.bloom`; crypto primitives as Bloom stdlib externs (Android: platform JCA/Tink; web: WebCrypto + vendored noble), MLS ported. | Largest; a second MLS implementation. | Not recommended: hand-written crypto twice. |
| C. Web first on `@allo/core` | The Bloom DOM app calls `@allo/core` through a JS module boundary; Android waits for A. | Small for web; Android blocked. | Breaks "one engine" on Android until A. |

Recommended: **A**, with C as the web bridge while A is built. Either way Bloom needs an asynchronous, non-extractable
secret store on the web (IndexedDB + WebCrypto non-extractable keys) — a Bloom addition.

### Phases of the app

1. **Scaffold** (no messaging): `packages/native` with Gemies' shape, Oxy sign-in (Allo's app id), the shell (Chats,
   Updates, Calls tabs; settings dialog), the people directory (`/api/directory`), profile `/@handle`, settings that
   need no instance (privacy, blocked). CI: `bloom check`, `bloom test`, Android Kotlin compile, APK purity. Beta web
   deploy only where infra exists (none for a Bloom Allo web today; nothing is created without asking).
2. **Engine** (after question 1): instance enrollment and approval gate, devices, conversations list, thread,
   composer, receipts, typing and presence over `SocketIOClient` (`/v1`, instance-signed handshake), media and voice
   notes, history transfer and backup, the post card.
3. **Calls** on the existing backend once the engine carries `call` messages.
4. **Parity and switch**: side-by-side with the Expo app's screens where they exist, then `bloom` → `main`.

## Questions for the owner

Questions 1 to 3 are answered by [ADR 0003](./adr/0003-e2e-every-app-key-transparency.md), accepted 2026-12-10: one Rust
OpenMLS engine (`packages/engine`, its Bloom wrapper `packages/engine/bloom`); every first-party app a device the moment
the person signs in with Oxy, Key Transparency instead of approvals; Mention a full inbox with direct send.

1. **Engine (E2E)**: A (Rust OpenMLS/mls-rs as a Bloom native module), B (port to `.bloom`) or C (web on
   `@allo/core` first)? And may Bloom gain an IndexedDB/WebCrypto secret store for the web?
2. **In-place send from Mention (E2E)**: keep the hand-off (built), or let Mention send itself? That means Mention
   enrolling an Allo instance per installation: Allo's designed-not-built ConversationBinding (`concepts.md` §3) or
   an `allo`-space instance inside Mention. Note today's rules: a first instance on an account with no active device
   becomes the account's root (approved by nobody), and the backend does not yet check an instance's `appId` against
   a conversation's.
3. **Recent conversations in Mention's grid**: today the grid's "lately" is what the reader sent from that device.
   Showing Allo's real recent conversations to another app needs either that app's instance (question 2) or an
   additive, Oxy-session endpoint returning conversation partners by activity — metadata the server holds, but a new
   exposure to other apps. Wanted?
4. **`to=` in Allo's picker on `main`** (additive, frontend only) now, or only in the Bloom app?
5. **Post card**: unfurl mention.org permalinks client-side (no contract change), or a new `share` message kind
   (older clients would show it as unreadable)?

## Done in this change

- `bloom` branch on OxyHQ/Allo (from `main`).
- `packages/sdk/bloom` (`AlloSDK`): `AlloLinks`, `AlloShare`, `AlloSendSheet`, en/es strings, 16 tests over a
  faked Oxy (no network).
- BloomUI `AvatarSelectionMark`.
- Mention `main`: the share sheet on Allo's grid; `check-bloom-against-origin.sh` and the Bloom workflows check out
  OxyHQ/Allo's `main` beside the app.
- The shared Allo checkout (`OxyHQ/Allo` beside the others) is a read-only mirror of `main`, which Mention reads the SDK
  from by path; Bloom's `scripts/update-mirrors.sh` (a LaunchAgent) fast-forwards it every minute.

Other branches on OxyHQ/Allo (left as they are; Allo keeps only `main`): `autobump/oxy-packages`,
`chore/bloom-chat-header-back-navigation`, `chore/oxy-platforms-copyright`, `codex/bloom-empty-state-coverage`,
`dependabot/bun/oxy-platform-831a4617fc`, `feat/pre-push-hook`, `perf/immutable-static-assets`.
