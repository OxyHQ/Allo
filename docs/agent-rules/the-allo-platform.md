# The Allo platform

Binding rules for the chat transport, MLS and key handling. Ask the owner before changing any of them (AGENTS.md). The
decisions are [ADR 0003](../adr/0003-e2e-every-app-key-transparency.md) (its decision log is the newest truth),
[ADR 0004](../adr/0004-channels.md) (channels) and [ADR 0005](../adr/0005-encrypted-attachments.md) (attachments); the
app's shape is [`frontend-architecture.md`](./frontend-architecture.md).

The pieces, from the bottom up:

- **`allo-engine`** (`packages/engine`, Rust, OpenMLS 0.9.2): everything that touches a key. Sans-I/O: it opens no
  socket, file or URL; the host feeds it requests and performs what it returns. One JSON request/reply function
  (`src/api.rs`) reached through three bindings: wasm for the web (`scripts/build-wasm.sh`), a JNI `.so` per ABI for
  Android (`scripts/build-android.sh`), a C ABI static library for iOS (`scripts/build-ios.sh`).
- **`AlloChat`** (`packages/frontend/lib/chat/chat.ts`) drives the existing Rust client through
  the Expo app's web worker or Android module. It owns chat requests, the device socket and local state.
- **The Expo screens** (`packages/frontend/app` and `packages/frontend/components`) handle the inbox,
  conversations, calls, channels, devices and recipient picker. Mention web mounts these same screens
  through the [web SDK](../platform/sdk.md#embed-on-the-web). Each approved web origin owns its
  installation. Link-based clients [open Allo](../bloom-migration.md) without registering a device.
- **The backend** (`packages/backend`): stores and relays ciphertext, keeps the device registry, and runs the Key
  Transparency directory (`allo-kt`, `packages/engine/kt`) as a child process.

## Rules

**Every key lives in the engine, and nowhere else.** The device's Ed25519 signing key, its X25519 transfer key, MLS
group state, request signatures (`signRequest`, `signSocket`), Key Transparency verification, the at-rest sealing of
the device's state (`exportSealed`/`restoreSealed`) and the attachment cipher (`fileKey`/`fileSeal`/`fileOpen`) are
engine operations. Bloom code, a host and the backend never implement any of them. Why: one audited library (OpenMLS,
ADR 0003 §2.1) and one implementation for every app and platform; a second crypto path is a second thing to get wrong.

**`AlloChat` is the only thing that drives the engine.** `packages/frontend/components/Session.tsx`
creates one `AlloChat` for the active account and session, with a `ChatHost` and the account's installation.
The callbacks for the Oxy session token and app assertion check that the account is still current.
Stop the client on a session change. Screens use that client for chats. The originating app passes only
the destination and any draft the reader chose, so credentials never travel with the link.

**One installation is one device, registered by itself and active at once.** The first `start()` makes the keys and
registers with `POST /v1/devices`: the Oxy session plus an Oxy app assertion (`X-Oxy-App-Assertion`, the page's origin)
on the web, or the app's public Oxy client id (`clientId`) on Android, read in Oxy's registry with no attestation (ADR
0003, "B6 without Play Integrity"). An app outside the first-party list (`config/firstPartyDevices.ts`) is refused. There is no pending state,
no approval, no PIN and no recovery phrase. A retry of the same registration is answered with the same device (200).
Why: sign in with Oxy and chat at once (ADR 0003, B1).

**Preserve the existing device and history.** Reopen the account's sealed state and its local record
using the existing vault (`allo.<accountId>`) and platform storage identifiers. Keep the device state
sealed under a fresh data key and that key wrapped by the device's isolated key. Never put key bytes in
the vault. The web worker uses IndexedDB. The web host holds an exclusive per-account lock for writes.
Android uses the existing Keystore and database. Keep all keys out of `localStorage` and cookies.
Never duplicate an installation or silently register a replacement
when the state cannot be opened. A known device with missing sealed history reports `state_missing`
and becomes unavailable. Keep its identifier intact. See
[the device restoration tests](../../packages/frontend/integration/chat.realdb.test.ts) and ADR 0003's decision
of 2026-12-14 on lost web state and duplicate devices.

**The Key Transparency log is the root of trust.** Every registration and revocation is appended to
`device_directory_updates` in the transaction that makes it; `allo-kt` (Meta's `akd`) publishes the queued changes as
epochs whose root hash is signed by Allo's log key (`services/kt/`, the `ktPublisher` worker every 5 s, sooner after a
device change). The engine trusts only Allo's log: its two public keys are compiled in from `packages/engine/kt-log.json`, which comes
from the `kt-public-keys` workflow (derived from the seeds inside the production task, never read from the server). It
trusts a newer epoch only through the append-only proof from the one it holds (`ktTrustEpoch` answers `kt_behind`, then
`ktAudit`), refuses two roots for one epoch, and keeps an account's device list only from a lookup proof at an epoch it
trusts (`ktAcceptLookup`), never rolled back. Every device checks its own account's history proof at start and on
`kt.epoch` (`ktAcceptHistory`). Only a test build (`test-log`) can name another log (`ktUseLog`); every app's build
script refuses such an artifact. It encrypts only to
devices that list holds and admits a joiner only if the list holds it. Never seal to, add or admit a device on the
server's word. Why: the server cannot give someone a reader without publishing it in the log.

**A conversation admits only the accounts its own context names** (engine rule 7). A direct conversation's group names
its two accounts for good; a private channel's names its admins and approved followers. A commit or external join
bringing a device of any other account is refused, whoever signs it. Why: without it a server could bring a third
account's verified device into a 1:1 conversation (#426).

**A device joins a conversation by itself.** Every commit's author uploads the new epoch's GroupInfo with it. A device
that is not in a conversation yet reads it (`GET /v1/conversations/:id/group-info`) and joins by external commit; every
member admits it only against the joiner's verified device list. Nobody has to be online. A device that joins sees
messages from its join onward.

**The log decides removals; the elector commits them.** `DELETE /v1/devices/:id`, with the Oxy session alone (from
any of the person's devices, or from a session with no device left), revokes in one transaction: the row under
`FOR UPDATE`, a `revoked` entry in the directory, the device's leaves marked removed, an `instance_revoked` control
event in each conversation carrying `ktEpoch` (the first epoch whose list can lack the device), and its sockets
disconnected. A member's device acts only once its verified list at `ktEpoch` or later lacks the device; then the
conversation's elector commits the MLS Remove, which re-keys it (`removeRevoked`, #424). Never remove a leaf on the
event alone. Until that Remove lands, the revoked device still holds the current epoch's keys; it no longer receives
events from the server.

**Nothing about devices is said in the chats.** A person's devices are a list in Settings → Devices
(`Devices` in `components/Preferences.tsx`, over `GET /v1/devices`), this one marked and each other one
with Remove. There is no notice in the inbox or a conversation when a device of theirs or a contact's is added. Why:
the owner's call of 2026-12-14, after repeated device notices made the chats unusable.

**Signing out keeps the device.** The Expo settings screen asks a ready device to unregister its push token
(`DELETE /v1/devices/me/push`) while the session can still sign the request, then ends the Oxy session. The sealed state
stays, so signing in again on the same installation reopens the same device. Removing a device (or the device removing
itself) wipes its vault. Why: one installation is one device, for good.

**A chat's push carries no content.** The delivery worker sends "New message" with `{ conversationId, eventId }` and
nothing else. A standard channel's post is public, so its push carries the channel's name and the post's opening words
(`services/channels/channelPush.ts`). A private channel's posts are MLS messages like a chat's. Only an Allo device with
notifications enabled gives a token (`PUT /v1/devices/me/push`, signed by the device). Previews are not
built (ADR 0003 §8.4).

**A message to someone with no device waits on the sender's device.** `AlloChat.send` to an account the log lists no
device for keeps the text, sealed, on the sending device, and records only who waits for whom
(`POST /v1/pending-chats`). When the recipient's first device is published, the sender hears `pending.ready` (or reads
`GET /v1/pending-chats/ready` at start), verifies the new device, creates the 1:1 conversation, posts the waiting
messages and closes the wait. Only that one device holds the text until then.

**Attachments are sealed before they leave the device** (ADR 0005). A photo or video is encoded at the person's upload
quality, sealed in 1 MiB chunks under a fresh AES-256-GCM key (`fileSeal`), and uploaded as a private, encrypted Oxy
file of the sender's (at most 100 MiB). The key, a small JPEG thumbnail and a BlurHash travel only inside the MLS
message.

**Channels are two different things** (ADR 0004). A standard channel is public and not end to end: the server stores
its posts and allo.you serves them. A private channel is an MLS group (`AlloChat.newPrivateChannel`, `privateChannel`) whose
admins publish and whose followers can only react; the engine refuses a follower's post.

**Do not build UI for what is not built.** The Expo client supports group conversations and foreground
calls. The optional backup (ADR 0003 §4.3), secret chats (§6), status client, push previews and iOS app
remain unavailable. Only expose features the device supports. See the
[integration limits](../platform/sdk.md#what-is-not-built-yet).

**What the retired app left on the backend is gone.** The legacy TypeScript stack (`@allo/core` on `ts-mls`,
`@allo/react`) and its enrollment routes (`/v1/instances`) went in #475; the blob store (`/v1/blobs`, `blobs`,
`blob_bytes`, the `blobIds` of events and statuses), the account backup (`/v1/accounts/me/backup`) and history offers
(`/v1/instances/…/history-offers`) went with their tables in `0026_retire_blobs_backups_history_offers`, after 14 days of
production logs showed no caller. A new device's history is the engine's in-group sync (ADR 0003 §4, #465), and every
file a chat or a status carries is an Oxy file of the sender's, sealed on the device (ADR 0005): Allo keeps no store of
its own, so never bring one back. Only the enrollment columns of `client_instances` remain, for rows from before the
switch. The backend's integration suites drive it with the real engine (`packages/backend/src/__tests__/integration/`,
`AlloChat`'s flows), never with a second client.

**A web device is only as safe as its page.** On the web the state's `IsolatedKey` and the vault's wrapping key are
non-extractable `CryptoKey`s, so a script cannot export them, and the engine runs in a worker of its own
(`packages/frontend/worker/device-state.ts`) that makes the data key, seals and opens the state there: never pass a storage key from the
page (the worker refuses it), and never keep a key's bytes in the vault again. But a script
running in the origin can still use the keys while it runs and read what the page shows. Every page of an origin that runs the engine needs a strict Content Security Policy (`script-src` with
`'wasm-unsafe-eval'` for the engine and no `'unsafe-inline'`, `'unsafe-eval'` or third-party script) and Trusted Types
(ADR 0003 §5.3). The response headers are set in `deploy/web/worker.mjs` and covered by `packages/frontend/scripts/smoke-web.mjs`.
