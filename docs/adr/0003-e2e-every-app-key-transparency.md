# ADR 0003: Every chat end to end in every first-party app: a device per app, Key Transparency, history from your own devices

Status: Accepted. The owner's final model, 2026-12-11 (it replaces the PIN vault of the first draft; see the
[decision log](#14-decision-log)). Phase 0 done, phase 1 started, phase 2 starting. Branch `bloom`.

The model is iMessage's and WhatsApp's: every app installation is its own device, created and registered by itself at
sign-in; who a person's devices are is published in a **Key Transparency** log that anyone can check, so the server
cannot add a reader silently; every other device of the person is told when one appears; and a new device receives
the history from the person's other devices automatically. Chat works the moment a person signs in with Oxy, in
Allo and in Mention, with no PIN, no approval step and no passkey, at no extra cost.

## Resumen para el dueño

1. Abres Allo o Mention, entras con tu cuenta de Oxy y ya chateas. Sin PIN, sin "¿eres tú?", sin passkeys.
2. Cada app en cada aparato es "un dispositivo tuyo": crea su propia llave y se registra sola.
3. Todo va cifrado de extremo a extremo: ni Oxy puede leer los chats. Se manda cada mensaje a todos los
   dispositivos de cada persona.
4. La lista de dispositivos de cada cuenta está en un registro público que no se puede reescribir (Key Transparency,
   como WhatsApp). Si alguien, incluso Oxy, añadiera un dispositivo a escondidas, se vería.
5. Entrar en un aparato simplemente funciona: ningún aviso en los chats. Tus dispositivos están en Ajustes →
   Dispositivos (en Allo, y en Mention en Privacidad → Chat), donde puedes quitar cualquiera. Cada app en cada aparato
   es un solo dispositivo, siempre el mismo (decisión del dueño, 2026-12-14).
6. El historial llega solo al dispositivo nuevo desde tus otros dispositivos. Si no hay ninguno encendido, llega
   cuando se encienda uno.
7. Mention manda un post a alguien al instante, como Instagram Direct.
8. Chats secretos solo en Allo móvil: viven en ese aparato y nunca se sincronizan.
9. Coste extra: cero. Todo corre en el backend y la base de datos que Allo ya tiene.
10. Lo que no se defiende del todo, dicho claro: un Oxy totalmente comprometido podría añadir un dispositivo, pero
    quedaría en el registro público y en la lista de dispositivos de Ajustes.

## 1. What changes and what stays

| Area | Today (`main`, retired at the switch) | With this ADR |
| --- | --- | --- |
| Engine | MLS per conversation, `ts-mls` in TypeScript (`@allo/core`) | MLS, OpenMLS in Rust (`allo-engine`) for Android, the web and iOS (2) |
| Who is a device | Any client posting the `appId` it chooses | Every installation of a **first-party** app, registered by itself with the Oxy session and an app assertion (3.1) |
| Root of trust | The first instance, active at once (TOFU), then chains of approvals | The **Key Transparency** log of each account's devices (3.2); no approvals |
| A new device | `pending` until another device approves it | Active at once; every other device is alerted (3.3) |
| History on a new device | Transfer from one device, or a 12-word phrase backup | Sent automatically by the person's other devices (4) |
| Backup after losing every device | The phrase backup | None by default; an optional encrypted backup later (4.3) |
| Secret chats | None | Allo mobile only, one device each side, never synced (6) |
| Secrets on the device | expo-secure-store; IndexedDB on the web | Bloom `SecretVault` (7) |
| One inbox | Designed per app (AppSpace) | Every first-party app is a device of the same conversations (5) |

Unchanged in spirit: the server stores ciphertext and the metadata `threat-model.md` §5 lists; requests are signed by
the device; push carries no content; media is AES-256-GCM blobs with the key inside the message.

## 2. The crypto engine

### 2.1 OpenMLS or mls-rs

| | OpenMLS | mls-rs (AWS Labs) |
| --- | --- | --- |
| RFC 9420 | Feature-complete with two small documented exceptions; interop-tested | Claims full conformance, validated against the RFC's test vectors |
| Independent audit | **Yes**: SRLabs, funded by the Sovereign Tech Agency; eight findings, one high, fixed in the releases that followed | **None** per its own README ("has not yet received a full security audit by a 3rd party") |
| Use in the field | Wire's `core-crypto` is built on it | Vendored in Firefox's and AOSP's Rust crates |
| What Allo needs | Ciphersuite 1 (`MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`), basic credentials, ratchet-tree extension, GroupInfo with `external_pub`, external commits with one self-Remove (resync), a staged commit we can inspect **before** merging (our admission rule, `crypto.md` §5) | Same list; admission through its `IdentityProvider` trait |
| Crypto provider | `openmls_rust_crypto` (RustCrypto) or libcrux (formally verified primitives) | rustcrypto, aws-lc, openssl, webcrypto providers |
| WASM | Builds to `wasm32-unknown-unknown` with the RustCrypto provider | Builds; the webcrypto provider makes it async |
| Android / iOS bindings | None official: our own thin FFI (we write one anyway) | `mls-rs-uniffi`, one unstable 0.1 release |
| State persistence | Pluggable `StorageProvider` (we own the encrypted store) | Pluggable storage traits |

**Decision (owner, 2026-12-10): OpenMLS**, with the libcrux or RustCrypto provider chosen by measurement. The audit decides
it: Allo's own docs list "`ts-mls` is unaudited" as a known gap, and swapping one unaudited library for another closes
nothing. OpenMLS's `StagedCommit` lets the admission check of an external joiner run on the parsed commit before
`merge_staged_commit`, which is cleaner than the wire peek `@allo/core` needs around `ts-mls`. The FFI is ours in any
case (a narrow bytes-in/bytes-out API, 2.2), so mls-rs's uniffi wrapper is no advantage. mls-rs stays the fallback if
the phase-0 spike finds OpenMLS's WASM too large or too slow on a mid-range Android (budgets in 2.3).

### 2.2 What the engine is

One Rust crate, `allo-engine` (`packages/engine`), is everything that touches a key, in every app.

- **Inside**: MLS (OpenMLS): groups, epoch gating, pending commits, and the admission of a joining device against the
  **verified device list** of its account (3.2); the device's Ed25519 signing key and request signatures; the Key
  Transparency client (`akd_core`'s verifier: lookup, history and audit proofs); HPKE for history transfer (4); the
  at-rest encryption of its own store; sync, outbox and the electors; the local search index (8.6).
- **Sans-I/O.** The engine opens no socket, file or URL. The host feeds it events (an HTTP response, a socket frame, a
  timer, a user intent) and performs the effects it returns. Bloom owns HTTP, the socket, storage and the Oxy session.
- **One boundary**: a JSON request/reply function per platform (`src/api.rs`); views cross as JSON.
- **New system only**: nothing in it reads or writes the old groups.

Wire choices: RFC 9420 ciphersuite 1 (`MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`); a basic credential
`accountId:deviceId` signed by the device's long-lived key; commits and messages as `PrivateMessage`, external commits
as `PublicMessage`; the ratchet tree in every Welcome and GroupInfo; padding to 256-byte multiples. A post-quantum
suite is a later, per-group choice.

### 2.3 Bindings and budgets

| Platform | How | Budget | Measured (phase 0) |
| --- | --- | --- | --- |
| Android | JNI `liballo_engine.so` per ABI, a Bloom `extern native` module | `.so` ≤ 3 MB per ABI; open + decrypt 100 ≤ 150 ms on a mid-range phone | 1.1–1.8 MB; 15 ms on a Pixel 10 Pro |
| Web | wasm-bindgen; the engine's glue and bytes a chunk of the page's own, loaded when the first engine is made (never with the first page) | ≤ 1.2 MB gzip; first decrypt ≤ 400 ms | 502 KB gzip; 3–11 ms |
| iOS | Static `xcframework` over a C ABI, linked by `bloom build ios`; the same library in the Notification Service Extension | Fits the extension's memory with one conversation | Builds and runs in CI |

Bloom gains, in Bloom (phase 2): a native module that ships a prebuilt `.so` per ABI, a prebuilt static library for
iOS, and a `.wasm` asset with its loader on the DOM target; `SocketIOClient` auth recomputed per reconnect.

### 2.4 No migration: a clean cut

The existing chats are the owner's tests. At the switch, with his approval at that moment, every old group, key
package, instance, GroupInfo, message, backup and transfer is deleted; every account starts in the new system. No
migration, no re-key, no compatibility code.

## 3. Devices and trust

### 3.1 A device registers itself

- On the first sign-in of an app installation (Allo, Mention, a web origin), the engine makes the device's keys in
  `SecretVault`: an Ed25519 signing key, an X25519 transfer key (for history, 4) and key packages.
- It registers with `POST /v1/devices`, vouched by **the Oxy session** (the account) as one of Oxy's own apps: on the
  web by **an Oxy app assertion** (`verifyAppAssertion`, oxy ADR 0045: the page's origin, verified), on Android by **the
  app's public Oxy client id** (`clientId`), read in Oxy's registry, with no attestation (B6, Telegram's model). Which
  apps are Oxy's own is Oxy's word, never a list in Allo: the assertion's signed `authority` (`first_party`), or the
  client's application's trust fields (`isTrustedApplication`), both from Oxy's code registry (oxy ADR 0066). The
  server writes the device into the account's entry of the Key Transparency log (3.2) and answers with the log's
  receipt (the epoch it lands in).
- The device is **active at once**: it can fetch key packages, open and create conversations, and send. It joins each
  existing conversation of the account by external commit; every member admits the joiner only if it is in the
  account's verified device list and its account is one the conversation admits (the engine's admission rule): the
  group's context names them, a direct conversation's two accounts for good and a private channel's admins and approved
  members, so no server can bring another account's device in. Every commit names the leaves and accounts it changes.
- Senders put every device of every member in the group (MLS leaves), so each message is readable by exactly the
  devices the log lists.
- A device is one installation of one app: it carries its app (`client_application_id`, verified), platform, a device
  name, `notify` (5.2) and its keys. A third-party app is never a device.
- **One installation is one device, for good** (the owner, 2026-12-14). Its identity and state live in the platform's
  secret storage (`SecretVault`: IndexedDB under a non-extractable key on the web, the Keystore or Keychain on a phone),
  are reused on every start, and one tab at a time writes them (`withExclusiveLock`, the browser's Web Locks). An
  installation never registers again silently: when its stored state no longer opens, it logs the failure and registers
  **in place of** the device it was (`POST /v1/devices` with `replaces`), which the server revokes in the same
  transaction, so no ghost stays beside it.

### 3.2 Key Transparency

Each account's device list (device id, signing key, transfer key, app, state) is a versioned value in an **auditable
key directory**, the design WhatsApp deployed: Meta's `akd` (Apache-2.0, Rust; `akd_core` verifies on the client).

- **Directory**: a sparse Merkle tree keyed by account, every change a new version of the account's value; changes are
  published in **epochs** (every few seconds while there are changes), each with a root hash signed by Allo's log key.
  The tree and the epochs live in **Allo's existing Postgres**; the directory runs as `allo-kt`, a Rust process beside
  the backend in the same ECS task (no new service to pay for).
- **Proofs**: a lookup proof (this is the account's current list at epoch N), a history proof (every version of the
  account's list, so nothing was added and later hidden), and an audit proof (epoch N+1 only appends to epoch N).
- **Clients verify**: before admitting a joiner or encrypting to a new device, the engine checks a lookup proof
  against a signed root it accepts; before trusting a newer root, an audit proof from the root it already holds. A
  client that sees a proof fail stops trusting that list and says so.
- **Self-monitoring**: each device checks its own account's history proof at every start and whenever the epoch moves
  (the socket tells it). That check, not the server's word, is what the devices list of 3.3 rests on.
- **Gossip**: devices put the root they hold into the encrypted messages they send; a member who sees a different root
  for the same epoch reports a split view. The signed roots are also published in public (an endpoint, and a mirror
  in a public git repository written by CI) so anyone can audit that the log only grows.
- **Contact verification** (optional): two people can compare a code computed from both accounts' current lists and the
  epoch; it changes only when a device of either account changes.

### 3.3 The devices list and removal

Amended 2026-12-14 (the owner: "you connect and can chat normally, like Telegram"): signing in on a device just works,
and nothing about devices is ever said in the chats.

- The person's devices are a list in Settings → Devices (Allo) and in Mention's Settings → Privacy → Chat
  (`AlloDevicesList`): each device's app, platform and when it was last seen, this one marked. There is no notice in the
  inbox or in a conversation when a device is added, theirs or a contact's.
- **Remove** there (from any of the person's devices, or from the Oxy session if every device is lost) revokes the
  device: the log records it, and an elector of each conversation commits the removal of its leaves, which re-keys the
  group.
- The contact verification code (3.2) still changes when a device of either account changes, for whoever compares it.

### 3.4 Lost every device

The person signs in on a new device: it registers (3.1) and receives new messages at once. The old devices are
revoked from the Oxy session (3.3, Settings → Devices). History from before is gone unless the optional backup exists (4.3). Contacts see
the device change.

## 4. History on a new device

### 4.1 Sent by your own devices, with no tap

- When a device sees a new device of its own account in the verified list (3.2), it sends that device the history it
  holds: per conversation, the decrypted events in the archive format, chunked, each chunk encrypted to the new
  device's transfer key (HPKE), newest first, uploaded as blobs with an index addressed to the new device.
- One sender at a time per conversation (the account's elector), so the history is not sent N times; duplicates are
  harmless (event ids dedupe on import).
- If none of the person's devices is online, the server keeps a **history request** for the new device; the first of
  the person's devices to come online serves it.
- The new device imports as chunks arrive; media keys come with the events, and media stays fetchable while its blob is
  retained.
- Secret chats are never sent (6).

### 4.2 What the server sees

Blob sizes and timing, addressed to the new device; never content. Chunks are deleted once the new device acks them,
or after 30 days.

### 4.3 Optional backup (later)

Only for a person who wants their history after losing every device: an encrypted archive on Oxy Files (free),
under a key the person keeps (a recovery code shown once, or a passkey where the platform supports it). Off by
default; nothing in the main flow needs it.

## 5. Every first-party app is a device

### 5.1 Mention

- Mention (Android, web, iOS later) links the engine and registers as a device the first time it needs chat (the share
  sheet, recent chats, Messages). No prompt: the person is already signed in.
- **Direct send**, Instagram Direct-like: from the share sheet, a post or story goes to the chosen people at once. With
  a conversation already there it is a message in it; without one, Mention's device creates the 1:1 conversation with
  every verified device of both people and sends. The link hand-off stays only as the fallback for a signed-out reader.
- A full inbox (recent chats, threads, messages) from the same AlloSDK components as Allo's app; calls open Allo.

### 5.2 One phone, two apps: notifications

Mention turns `notify` off for its device when the Allo app is installed (Android package visibility, iOS
`canOpenURL`) and on otherwise; the person can change it. Chat push goes only to `notify` devices.

The server also rings a phone once (2026-12-16, the coordinator's decision): a device records, with its push token,
the Oxy device its session belongs to (Oxy's session validation's `deviceId`, ADR 0029's shared DeviceSession;
`client_instances.oxy_device_id`), and a chat message or a channel post is pushed once per (account, Oxy device), to
Allo's device when the phone has one (`services/push/oneDevice.ts`). A device with no Oxy device id (no shared
device session on that phone) is never de-duplicated, so nothing is lost; a phone with only Mention still rings.

### 5.3 The web

Each origin is a device. Mention's web is a device of its own, as its Android and iOS apps are and as X Chat is part of
x.com: AlloSDK's chat screens run inside Mention's page over Mention's own `AlloChat`, its keys sealed under this
origin's `SecretVault` (a non-extractable WebCrypto key in IndexedDB), its app assertion the page's own origin, its
engine (the wasm) loaded only when the chats open or a post is sent. Allo's web app runs the engine the same way. No
origin frames another (the owner's call of 2026-12-11, which replaced the `allo.you` iframe of the first draft; the
decision log says why). What defends a web device is its own page's: a strict Content Security Policy on every page
of its origin (`script-src` with no `'unsafe-inline'` and no `'unsafe-eval'`, only `'wasm-unsafe-eval'` for the
engine; Trusted Types; no third-party script), non-extractable keys, and the alert on every other device of the
person.

## 6. Secret chats

- **What**: a 1:1 conversation (groups later, question 10) whose MLS group holds exactly **one instance per person**:
  the instance that started it and the instance that accepted it. Started only from Allo's Android or iOS app
  (recommended; not web, not Mention), which is what makes "lives only on this phone" true.
- **Server**: `conversations.secret = true`. For such a conversation the server stores **no GroupInfo** (so nobody can
  join by external commit), refuses any commit that adds a leaf after the first two, delivers events only to those two
  leaves, and deletes each event once both leaves have acked it (or after 7 days). No DM idempotency key: two people can
  have several.
- **Start**: A's device sends a `secret_invite` control event (no secret content) to B's account; each of B's eligible
  instances shows it; the first to accept claims a key package of A's inviting instance and creates the group (B's
  device commits, Welcome to A's instance), so A need not be online. Other B instances drop the invite.
- **Clients**: never in a history transfer, never in a backup, never in search sync; excluded by type in the
  engine's exporter, with a test that exports an account holding one. Revoking or reinstalling either device ends the
  chat for good ("This secret chat ended because a device left").
- **Timers**: a `ttl` inside each message's ciphertext (5 s to 1 week), counted from when it is shown on the
  receiver; both devices delete the message, its media key and the decrypted blob when it expires; the sender's copy
  expires from send.
- **Screenshots**: Android sets `FLAG_SECURE` on the secret chat screen (blocks screenshots and recording); iOS cannot
  block, so it detects `userDidTakeScreenshotNotification` and sends a `screenshot` control message, drawn as "<Name>
  took a screenshot"; the app says that a camera pointed at the screen is not stopped.
- **Push**: always the generic notification, never a preview, whatever the person's preview setting.
- **New AppMessage kinds**: `secret_invite`, `screenshot` (both `ctl: true`), and `ttl` on text and media; only secret
  groups carry them, and old clients cannot be in one.

## 7. Secure storage in Bloom: `SecretVault`

Bloom's `SecureStore` today is synchronous strings: the keystore on Android, the keychain on iOS, **`localStorage` on
the web** — forbidden for keys (`lib/allo/secrets.web.ts`). Bloom gains a second API rather than changing what
`SecureStore` means for existing apps:

```swift
let vault = SecretVault(name: "allo.<accountId>")
try await vault.put(bytes, for: "instance-signing", policy: .thisDeviceOnly)   // Bytes, not String
let key = try await vault.get("instance-signing")                              // Bytes?
try await vault.delete("instance-signing")
try await vault.wipe()                                                         // reset(): every key of the vault
```

| Platform | How |
| --- | --- |
| Android | A Keystore AES-256-GCM wrapping key per vault (StrongBox when present, `setUnlockedDeviceRequired` off so push can decrypt in the background); wrapped values in an app-private file; the app's backup rules exclude the vault and the engine's database (`dataExtractionRules`), because a restored copy without its Keystore key is unreadable and would look like corruption |
| iOS | Keychain items `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (never iCloud), in a shared access group with the Notification Service Extension; a Secure Enclave P-256 key wraps them where present (the Enclave cannot hold Ed25519 or X25519 keys themselves) |
| Web | IndexedDB: a non-extractable AES-GCM `CryptoKey` (stored by structured clone, never exported) wraps each value; `navigator.storage.persist()` requested at first setup; values unwrapped only into the engine worker's memory. It stops export, not a malicious script of the same origin (said in the docs, as `concepts.md` §12 requires) |
| Tests | In memory, and the raw bytes inspectable so a test asserts what never reaches disk |

The engine's own database (group states, events, the outbox) is SQLite on Android and iOS and IndexedDB on the web,
encrypted per record under a storage key from the vault, as `crypto.md` §8 does today; on native a page-encrypted
SQLite (SQLCipher-compatible) is evaluated in phase 1 because the search index (7.6) holds plaintext tokens. Bloom also
gets a `bloom check` warning for `SecureStore` holding key-shaped values on the web.

## 8. Backend and the rest of the platform

### 8.1 New endpoints (additive)

- `POST /v1/devices` (Oxy session + app assertion): register; returns the device id and the KT receipt.
  `GET /v1/accounts/:id/devices` returns the list with its lookup proof. `DELETE /v1/devices/:id` revokes (the device
  itself, another device of the account, or the Oxy session).
- KT: `GET /v1/kt/epoch` (latest signed root), `GET /v1/kt/lookup/:account`, `GET /v1/kt/history/:account`,
  `GET /v1/kt/audit?from=&to=`, and the public mirror of signed roots.
- Device events on the socket: `device.added`, `device.revoked`, `kt.epoch`.
- History: `POST /v1/history/requests` (by the new device), `POST /v1/history/chunks` (by a sender, addressed to a
  device), `GET /v1/history/chunks` (the new device), ack and expiry.
- Secret chats: `conversations.secret`, the invite route, the two-leaf rule, ack-driven deletion.
- `notify` on devices; push only to `notify` devices; web push (VAPID).
- Attachments to Oxy Files (application-owned ciphertext) behind the same `/v1/blobs` contract.

### 8.2 The new contract: B1–B6 (approved, applied at the switch)

| # | The new system |
| --- | --- |
| B1 | A new device is registered automatically by the Oxy session and the app's assertion and is active at once; there is no `pending` state, no approval and no first-device bootstrap |
| B2 | The root of trust is the Key Transparency log of each account's devices; a device absent from the verified list is refused by every client |
| B3 | No phrase backup and no PIN: history comes from your own devices automatically; an optional encrypted backup later |
| B4 | Recovery is "remove a device" from any device or the Oxy session (revoke + re-key); `reclaimAccount` and the identity reset go |
| B5 | Every first-party app's devices are in the `allo` space: one inbox, many apps; AppSpace and bindings only for third parties |
| B6 | Registration is by a listed first-party app: on the web a verified app assertion (its origin); on Android the app's public Oxy client id, read in Oxy's registry, with no attestation (Play Integrity is not required); tests and scripts get a test assertion path |

At the switch the old routes (instances, approvals, `account_backups`, `reclaimAccount`), their tables and every row
go, with the owner's approval then.

### 8.3 Realtime

Bloom's `SocketIOClient.shared` connects to namespace `/v1` with the instance-signed handshake (path `/socket`, empty
body digest, `crypto.md` §7), the signature produced by the engine on every reconnect. One socket per app instance;
Mention keeps its own socket to its own backend beside it. Frames go into `engine.handle`; typing and presence stay
encrypted application messages and server presence as today.

### 8.4 Push without content

The server keeps sending only `{ conversationId, eventId }` (data-only on FCM). Previews, when the person allows them,
are made on the device: Android wakes a short background job that runs the engine (the `.so`), syncs that
conversation and posts a local notification; iOS's Notification Service Extension does the same with the shared
keychain group and app group container; the web's service worker shows the generic text first (the engine in a service
worker is a later step). Secret chats never preview. One person, one phone, two apps: the `notify` rule of 5.2.

### 8.5 Attachments

Unchanged cryptography (a fresh AES-256-GCM key per file and per thumbnail inside the encrypted message). The bytes
move to object storage: either an Allo-owned S3 bucket or Oxy Files as application-owned files (`files:app:write`),
holding ciphertext only under unguessable ids, uploaded through a presigned URL the backend issues after checking size
and digest. `concepts.md` §9's rule stands: an Oxy Cloud URL is never what makes media private; the key inside the
message is. Oxy Files (free, application-owned ciphertext) is the default under the zero-cost rule.

### 8.6 Search

On the device only (`concepts.md` §11): the engine keeps an inverted index of decrypted text per account, persisted
encrypted (page-encrypted SQLite FTS5 on native; the engine's own encrypted index in IndexedDB on the web). A new
device builds it while its history arrives (4.4). Nothing is sent to Mention, Oxy search or any embedding service.

### 8.7 Multi-account

One engine per signed-in account, each with its own device per app and its own `SecretVault` namespace. Switching
accounts stops the engine and drops its views; notifications carry the account. Signing out removes that account's
device (revoke while the token works) and wipes its vault.

### 8.8 Supervision (oxy safety)

The messaging authority of `threat-model.md` §8 applies to every device of every app. History transfer between a
supervised account's own devices is allowed (it never leaves the account's devices); the optional backup follows the
owner's later rule.

## 9. Threat model

| Attacker | Can | Stopped or seen by |
| --- | --- | --- |
| A thief of an Oxy session (no device) | Register a device of their own and read **new** messages | The device is in the public log and every one of the person's devices alerts at once, with one-tap removal; history goes only to devices the person's own devices verify, so it reaches the attacker's device too unless removed first: the alert is the defence |
| Allo's backend compromised | Ciphertext and metadata; publish a device for someone | The log's proofs: a hidden device needs a fork, caught by gossip and the public roots; a published one is alerted on every device of the account |
| A client that names a first-party app it is not (Android, B6: no attestation), with the person's Oxy session | Register a device labelled as that app | The same as a thief of a session: the session is the gate; the device is in the log and alerted on every device with one-tap removal |
| Oxy fully compromised (sessions and app assertions) | Add a device to any account | **Not prevented**: visible in the log and alerted on every device; contacts' verification codes change |
| A stolen unlocked phone | That device's keys and history | OS lock; removal from another device; secret chats self-destruct |
| Malicious script on a web origin (an XSS on mention.org) | That origin's device: its keys cannot be exported, but the script can use them while it runs, and read the messages the page shows | A strict CSP on every page of the origin (no inline or eval script, no third-party script) and Trusted Types make an XSS hard to run at all; not fully defended, as on any web client (WhatsApp Web, X Chat) |

Accepted trade-off (the owner's model, as iMessage's): convenience first; the protection is that nobody can add a
reader **without it being seen**, not that nobody can add one.

## 10. Phases

| Phase | Deliverables | Verification |
| --- | --- | --- |
| 0. Verify | OpenMLS numbers on Android, web and iOS; Juicebox checked (dropped) | Decision log: done |
| 1. Engine | `allo-engine` (done: groups, joins, admission, state), then the KT verifier (`akd_core`), HPKE history transfer, sync, outbox, electors, encrypted store over `SecretVault`, RFC 9420 vectors, fuzzing | `cargo test`, scenario suite against a fake server and the backend |
| 2. Platform | **Bloom**: prebuilt `.so`, iOS static library and `.wasm` in apps; **backend**: device registration, the KT directory (`allo-kt`, Postgres), alerts and revocation; **Mention**: the share sheet sending directly | An Allo device and a Mention device of one account exchanging messages; a new device alerted on the other; KT proofs checked by the engine |
| 3. Allo's Bloom app | List, thread, composer, media, receipts, typing, devices screen, alerts | `bloom check`, `bloom test`, side by side where the Expo screens exist |
| 4. History | Automatic transfer and history requests | Wipe a device, sign in again, history back without a tap |
| 5. Mention inbox | Recent chats, threads, `notify` rule, the web in Mention's own page | Send from Mention web, read on Allo Android, reply from Mention Android |
| 6. Secret chats | Section 6 | Never in a transfer; a third device cannot join; timers; `FLAG_SECURE` |
| 7. Push previews | Android background decrypt, iOS NSE, generic web push | No content in any push payload or log |
| 8. Audit | External review of the engine, KT, the web isolation and the routes | Every high and medium finding fixed or accepted by the owner |

## 11. Risks

| Risk | Mitigation |
| --- | --- |
| A stolen Oxy session reads new messages until the alert is acted on | Alerts on every device at once; one-tap removal; the session's own protections in Oxy |
| Nobody watches the log | Self-monitoring by every device is automatic; public roots for third-party auditors |
| KT directory bugs | `akd` is WhatsApp's production directory; its proofs are verified by the engine; audit in phase 8 |
| Many devices per person make groups larger | Commit cost measured: 20 members in one commit 11 ms on a Pixel |
| Web origin script compromise | A strict CSP on every page (no inline or eval script, no third-party script), Trusted Types, non-extractable keys, the new-device alert |
| History never arrives (no other device ever online) | Said in the UI; the optional backup (4.3) |

## 12. Open questions

1. May contacts see which app a person's device is ("on Mention"), or only the person?
2. The optional backup (4.3): recovery code, passkey, or both, and when?
3. A per-conversation "do not send my history to new devices"?
4. The first-party app list: an Allo constant now and a field of Oxy's app registry later (a contract change)?

## 13. What this amends

`docs/platform/concepts.md` §2–3 and §6–7, `threat-model.md` §2, §4 and §6, `crypto.md` §6 and §15, and
`docs/agent-rules/the-allo-platform.md`: rewritten from the code as each phase lands.

## 14. Decision log

### 2026-12-10: the owner's decisions

- Like X Chat. **OpenMLS** is the one engine, in Rust, for every app (question 1).
- **PIN backup, Juicebox-style**: three realms, two needed. Proposal: two AWS Nitro-enclave realms in different
  regions and one on Cloudflare; an independent operator later (question 2).
- **PIN**: 6 digits, 10 tries (question 3).
- **Old data**: the internal testers' history (about 150 events) is deleted at the switch, not moved (question 5).
- **Mention**: a full inbox (send, recent chats, messages) as its own Allo device; **calls only in Allo** (question 7).
- **Secret chats**: only in Allo's mobile app (question 6).
- Clean cut from the old Expo frontend.
- Still open: questions 8–13.

### 2026-12-11: phase 0 (verification)

**Juicebox (3.3).** Checked against its repositories and registries:

| Piece | Found | Consequence |
| --- | --- | --- |
| `juicebox-sdk` (MIT) | Tag 0.3.7 (2026-08-01), only Android crash fixes since 2025; bindings Kotlin/JNI (Maven, `.aar` 12 MB, arm64 `.so` 10.5 MB), Swift over C (CocoaPod stale at 0.3.2), WASM (npm); custom realm lists supported; PIN hashing Argon2id m=16 MiB, t=32 | Usable, but unmaintained (Juicebox Systems shut down in 2024) and far over our size budget as a separate library. **We take its MIT protocol crates into `allo-engine`** (sans-I/O, one `.so`), not its binaries |
| Software realm (Go, **AGPL-3.0**) | Last commit 2024-08-14; DynamoDB/Bigtable/Mongo | Not run |
| HSM realm (Rust, **AGPL-3.0**) | Last commit 2024-08-15; maintainer: "no active work" (2025-12-25); needs at least 5 Entrust nShield Solo XC with CodeSafe, a key ceremony, GCP Bigtable and Pub/Sub; no Nitro, SGX or Cloudflare variant exists anywhere | **Not production-ready for us**: the fallback applies |
| Audit | No public audit of the protocol, SDK or realms | Phase 8 covers the realms we run |
| X's deployment | All realms X's; timing suggests software HSMs (Matthew Green, 2025-06) | Our product text names who runs each realm |

**Plan adjusted, then stopped.** Without a production HSM realm the fallback was realms of our own (AWS Nitro
Enclaves and Cloudflare, about USD 800 a month). The owner stopped it the same day: no extra cost (below).

**Web (2.3).** `allo_engine_bg.wasm` (OpenMLS + RustCrypto provider, `opt-level = "z"`, LTO): **1.58 MB, 502 KB
gzip** (budget 1.2 MB gzip; 503 KB on CI's Linux build). Same scenario, same machine (M-series Mac), against the old TypeScript engine for scale:

| | OpenMLS wasm, JavaScriptCore (bun) | OpenMLS wasm, V8 (node) | ts-mls, JavaScriptCore | ts-mls, V8 |
| --- | --- | --- | --- | --- |
| load + instantiate the `.wasm` | 3.9 ms | 3.1 ms | — | — |
| 100 key packages | 43 ms | 34 ms | 87 ms | 271 ms |
| encrypt 100 messages | 18 ms | 16 ms | 28 ms | 47 ms |
| open the saved state + decrypt 100 | 24 ms (first decrypt 3.6 ms) | 30 ms (first 11 ms) | 33 ms | 89 ms |

First decrypt after load is far under the 400 ms budget. A browser on a mid-range phone is slower than this desktop;
Chrome on the Pixel is the next measurement (with the Worker loader, phase 2).

**Android (2.3).** `liballo_engine.so` with NDK r27 (API 26): **arm64-v8a 1.45 MB, armeabi-v7a 1.12 MB, x86_64
1.77 MB** (budget 3 MB each; about 0.75–0.84 MB deflated in the APK). On the owner's Pixel 10 Pro (Tensor G5), native
bench, three runs: 100 key packages 63–81 ms; encrypt 100 messages 17 ms; **open the saved state + decrypt 100: 15 ms**
(budget 150 ms; the Pixel is high-end, so a mid-range phone has roughly a 3–4× margin to spare); a 20-member group in
one commit 11 ms, a Welcome join 2.5 ms. The bench binary was run from `/data/local/tmp` over adb and deleted; no app
was touched.

**iOS (2.3).** The engine builds as a static library for `aarch64-apple-ios` and `aarch64-apple-ios-sim` into
`AlloEngine.xcframework` (`scripts/build-ios.sh`), and the Swift module (`bloom/modules/AlloEngine/ios`) is compiled
against it and run over the C ABI, in CI only (macOS runner; nothing iOS is built on the owner's Mac). First run
green (Engine workflow, 2026-12-11): static library 8.7 MB per slice before the app's link strips it; the Swift probe
created an identity through the C ABI. The Notification
Service Extension memory budget is measured with the extension in phase 7.

**Bindings.** One JSON request/reply function per platform (`src/api.rs`): wasm-bindgen for the web (run as a pinned
library crate, `xtask`, so nothing is installed), hand-written JNI for Android, a C ABI for iOS. Not uniffi: the
surface is three functions, uniffi's Kotlin needs JNA (another native library), and a Bloom `extern native` carries
strings anyway.

**OpenMLS details that shaped the engine.** Its `StagedCommit` shows an external joiner's leaf before the merge, so
the admission rule (invariant 6) runs on the parsed commit. It merges an external commit as it builds it, so the
engine tracks a pending external join itself (refused → the group is dropped). It removes a leaf carrying the
joiner's own signature key by itself, which is exactly Allo's resync. A saved state holds the engine's unused key
packages (about 2 KB each), which dominate its size.

### 2026-12-11: phase 1 (foundations), started

- **`allo-engine`** (`packages/engine`, Rust, OpenMLS 0.9.2), for the new system only: identity (the instance's Ed25519 key, given or new), key
  packages, create group, commit (add/remove) with pending/merge/clear, Welcome join, external join and resync,
  encrypt, process with epoch gating and admission, members, state export/import, its rules as code. Tests:
  `cargo test` (9 scenarios); `bench/wasm.ts` measures the web build.
- **Bindings**: web (`pkg/` via `scripts/build-wasm.sh`, `@allo/engine`'s `web/index.js`), Android
  (`scripts/build-android.sh`, three ABIs), iOS (`scripts/build-ios.sh`, xcframework, C header `include/allo_engine.h`).
- **`AlloEngine`**, a Bloom library (`packages/engine/bloom`): `MlsEngine` with the minimal API, over the native module
  `AlloEngine` (Kotlin over JNI; Swift over the C ABI) on Android and iOS and the binding module `AlloEngineWeb` (the
  wasm) on the web and in tests. `bloom check` passes for web, Android and iOS; `bloom test` runs 4 scenarios on the
  wasm. Kept apart from AlloSDK so Mention's build does not need the native library until phase 5.
- **Bloom `SecretVault`** (Bloom `c44a431107` on `bloom`): bytes, async, beside `SecureStore`. Web: IndexedDB with a
  non-extractable AES-GCM wrapping key per vault (never `localStorage`); Android: a Keystore AES-GCM key per vault,
  values in `noBackupFilesDir`; iOS: Keychain, after-first-unlock, this device only. Web and Android tested; its Swift
  tests wait for CI's `native-swiftui.yml`, which stops earlier on an unrelated iOS island test.
- **Bloom gaps found (phase 2, in Bloom):** an Android native module cannot ship a prebuilt `.so` yet (no `jniLibs`
  from `modules/<Name>/android`), `bloom build ios` does not link a prebuilt static library, and the DOM build does not
  ship a `.wasm` asset with its loader. Until then the wrapper is checked and tested, not run inside an app.
- Next in phase 1: the scenario suite against a fake server and the new backend, RFC 9420 test vectors,
  `cargo fuzz` over every decoder, the sans-I/O sync/outbox/electors, and the engine's encrypted store over `SecretVault`.

### 2026-12-11: clean cut, B1–B6, no extra cost

- **Clean cut** (owner): existing chats do not matter. At the switch, with his approval then, every old group, key
  package, instance and message is deleted. The `@allo/core` ↔ OpenMLS interop suite and every migration or re-key
  plan are dropped (the interop suite, green except one ts-mls encoding gap, is removed from the repository).
- **B1–B6 approved**, applied at the switch (7.2).
- **No extra cost**: no new AWS accounts, Nitro Enclaves or Cloudflare realms. The realm design and its drafts are
  removed; 3.3's backup of the account key is open again, to be redesigned at zero cost (Allo's existing Postgres
  and the platforms' own synced credentials), and B1–B4's "PIN" becomes whatever that design unlocks the key with.

### 2026-12-11: the final model

- The owner rejected the PIN, approvals and passkeys: sign in with Oxy and chat at once, synced on every device,
  unreadable by Oxy, zero cost. The model is iMessage's and WhatsApp's: a device per app installation, registered by
  itself; Key Transparency (`akd`) over each account's devices; alerts after the fact with one-tap removal; history
  sent by the person's own devices. Sections 1–13 above are rewritten for it; the PIN vault, the account identity key,
  the realms and the history log of the first draft are gone.
- B1–B4 are restated for this model (8.2): no `pending` and no approval (B1), the KT log as the root (B2), no phrase
  backup and no PIN (B3), recovery by removing devices (B4). B5 and B6 are unchanged.

### 2026-12-11: phase 2, milestone 1: the engine packed into Bloom apps

- **Bloom** (`ca6d060980` on `bloom`): a native module ships prebuilt libraries. `android/jniLibs/<abi>/*.so`
  goes to the app's `src/main/jniLibs` (Gradle packs it per ABI); `ios/<Lib>.xcframework` becomes a Swift package
  binary target linked into each module that imports the native module; `bloom dev web` serves `.wasm` as
  `application/wasm`. On the web nothing else was needed: `@allo/engine` imports its `.wasm` as a file asset, which
  `bloom build web` emits beside the chunks.
- **Allo**: `build-android.sh` and `build-ios.sh` drop their outputs into `AlloEngine`'s module folders (not committed);
  the `.so` is linked with 16 KB pages (without it Android 15+ shows "Android App Compatibility" over the app); the iOS
  module answers the extern calls by bare names, as Kotlin does; `MlsEngine.encrypt(plaintext:)` is `encryptBytes`
  (Kotlin cannot overload on a label).
- **Proved on devices**: `packages/engine/probe`, a one-screen probe app, ran two engines and a message across them
  ("ENGINE-PROBE: engine ok") in Chrome on the Pixel 10 Pro (the `.wasm` from the web build) and as a debug APK on the
  same Pixel (`liballo_engine.so` from `lib/arm64-v8a`, loaded by the app). The probe was uninstalled afterwards. iOS:
  CI builds the probe for the simulator with the xcframework linked (nothing iOS on the owner's Mac).

### 2026-12-11: phase 2, milestone 2 (first part): devices register themselves

- `POST /v1/devices` (additive): the Oxy session plus an Oxy app assertion (`X-Oxy-App-Assertion`, verified with
  `verifyAppAssertion` against the request's own session) of an app in `ALLO_DEVICE_APPLICATION_IDS`. The device is an
  instance in the `allo` space, **active at once** (B1), its verified app in `client_instances.client_application_id`.
- The same transaction appends it to `device_directory_updates` (migration `0013`, phase `pre`): the ordered, append-only
  changes of each account's device list, each waiting for the Key Transparency epoch that publishes it (B2).
- Every socket of the account hears `device.added` (the alert after the fact, 3.3). Removal is the existing
  `DELETE /v1/instances/:id` (re-key of every conversation), which now records `revoked` in the directory too.
- Tests: `devices.realdb.test.ts` (active at once, the directory row, the alert, refusals without an assertion, for an
  unlisted app, another session or another person, the duplicate key, removal); they run on every push to `bloom`
  in the new `bloom-backend.yml` (the same Postgres suite as `ci.yml`, which runs only for `main` and pull requests).
- Owner input: the Oxy application ids of Allo's apps and Mention for `ALLO_DEVICE_APPLICATION_IDS` (empty refuses
  every registration).
- Next: the Key Transparency directory itself (`akd`, publishing these rows in signed epochs, with the lookup,
  history and audit routes) and the engine's verifier.

### 2026-12-11: phase 2, milestone 2 (second part): the Key Transparency directory

- **`allo-kt`** (`packages/engine/kt`, Rust): Meta's `akd` 0.13 (`WhatsAppV1Configuration`), each account a label whose
  value is its device list (canonical JSON: id, app, platform, signing and transfer keys, sorted by id). Every epoch's
  root hash is signed by Allo's log key (Ed25519 over `allo-kt-epoch-v1\n<epoch>\n<root>`). It runs as a child process
  of the backend (`allo-kt serve`, JSON lines), holding the directory in memory: Allo's Postgres stays the only store.
- **Backend**: `kt_epochs` (migration `0014`, `pre`); `KtDirectory` publishes the queued `device_directory_updates`
  as one epoch (an advisory lock makes one publisher across tasks), in the same transaction that records the epoch and
  marks the rows; a directory that is behind (a restart, another task) rebuilds every stored epoch and refuses to serve
  if a root differs. A device change schedules a publish within a quarter second; a worker sweeps every 5 s.
  `GET /v1/kt/epoch` (head + the VRF and log public keys), `/v1/kt/lookup/:account`, `/v1/kt/history/:account`,
  `/v1/kt/audit?from&to`; `kt.epoch` on the socket to each account an epoch changed (self-monitoring).
- **Engine**: `ktVerifyEpoch`, `ktVerifyLookup`, `ktVerifyHistory` (`akd_core`'s verifiers, in every app; the wasm grew
  to 532 KB gzip). Tests: the directory's own (`kt/tests/directory.rs`: publish, lookup, history, audit, rebuild to the
  same roots), the engine verifying it and refusing a forged root, another account's proof or another log key
  (`tests/kt.rs`), and the backend end to end with the real binary (`kt.realdb.test.ts`).
- **First-party apps**: `ALLO_DEVICE_APPLICATION_IDS` defaults to Allo (`6a2f851751b784a86fd0e92b`) and Mention
  (`6a2f851751b784a86fd0e916`), the ids Oxy's public client endpoint gives for their client ids.
- **Not yet in production** (it deploys from `main` only, and stays off without its keys): the log's two keys
  (`ALLO_KT_VRF_KEY`, `ALLO_KT_SIGNING_KEY`, 32-byte secrets in SSM, no cost) and `allo-kt` in the backend image (a Rust
  build stage, which needs a reviewed, pinned builder image under the image review rules). The image's install now
  carries `packages/engine/package.json`, which the frozen lockfile needs since the engine became a workspace.
- CI: green on `bloom` (Engine and Bloom backend, 2026-12-11), the backend suite with the real `allo-kt` and Postgres.

### 2026-12-11: phase 2, milestone 3: Mention sends directly and gets the inbox, in steps

Mention can only send in place once it is a device that encrypts, so the milestone is these steps, each its own commit:

1. **App assertions in Oxy's Bloom client** (OxyHQ/oxy, additive): `POST /apps/assertions` on the web (the origin is
   the proof) and, on Android, a Play Integrity proof through a new Bloom stdlib module (`AppIntegrity`); iOS (App
   Attest) later. Without it no Bloom app can call `POST /v1/devices`.
2. **The engine's messaging core** (`allo-engine`, sans-I/O): request signing (the instance-signed headers of
   `docs/platform/api-v1.md`), key package upload and claim, a 1:1 conversation with every verified device of both
   people, send and receive through the sync API, the outbox and the electors; recipients' device lists checked with
   `ktVerifyLookup` before encrypting to them.
3. **AlloSDK `AlloChat`** (Bloom): register the device (`POST /v1/devices` with the assertion), keep the engine's state
   in a `SecretVault`-wrapped store, the instance-signed socket, the device alert ("… empezó a usar tus chats") and
   Quitar, and `send(post, to: people)`.
4. **Mention's share sheet**: AlloSendSheet's Send goes through `AlloChat.send` at once; the link hand-off stays only
   for a reader with no device yet.
5. **Mention's inbox**: recent chats from the engine's conversation list, the thread and the composer, from chat
   components moved out of GemiesSDK into BloomUI (`docs/bloom-migration.md`), then the `notify` rule.
6. **Mention web** through the `allo.you` iframe (5.3).

### 2026-12-11: milestone 3, step 1: app assertions in Oxy's Bloom client

- **Bloom** (`AppIntegrity`, standard library, on `bloom`): `AppIntegrity.method` and
  `playIntegrityToken(cloudProjectNumber:requestHash:)`. Android runs Google Play Integrity's standard request
  (`com.google.android.play:integrity`, linked only into an app that names the module; the provider kept per cloud
  project and prepared again when Google invalidates it); the web and iOS answer `.unsupported` (the web's proof is the
  browser's `Origin`; App Attest later).
- **oxy** (additive, on `bloom`): `OxyAccount.appAssertion()` / `appAssertionHeaders()` trade the platform's proof for
  Oxy's `OXY-APP+JWT` (`POST /apps/assertions`; on Android over a `POST /apps/assertions/challenge`), the application
  id read once from the app's public record, one held per session until 30 s before it expires, a refusal that holds
  for the session not asked again. No contract changed.
- Owner input for Android: Oxy's Play Integrity configuration (a Google Cloud project with the API, linked to the apps;
  `integrity_unconfigured` until then) and each app's package and certificate in the registry. The web needs the app's
  origins (`webOrigins`), which local `http://localhost` is not: local tests use the backend's test assertion path.

### 2026-12-11: milestone 3, step 2: the engine's messaging core

- **`allo-engine`** (sans-I/O, `src/messaging.rs`, `src/directory.rs`): `prepareDevice` (the Ed25519 signing key and
  the X25519 transfer key made before `POST /v1/devices` names the device; `createIdentity` takes them),
  `signRequest` / `signSocket` (the instance-signed headers of `api-v1.md`), `keyPackageUpload`, `ktTrustEpoch` (the
  first trusted epoch pins the log's two keys; another log is refused) and `ktAcceptLookup` (a device list kept only
  from a lookup proof at a signed epoch, never rolled back, with what changed: the alert of a new device of your own
  account comes from here), `prepareDirect` (a 1:1 conversation adding a claimed key package of every verified device
  of both people, nothing else), `joinGroup` (external commit, every leaf verified first; resync when the tree holds
  our key), `seal` (refused with `unverified` and the accounts to look up while a member's device is not verified) and
  `open` (one sync event: a Welcome, a message, a commit admitted only from the verified lists, a control, our own).
  The state (format v2) carries the transfer key, a prepared device and the verified directory, and
  `exportSealed` / `restoreSealed` keep it at rest under AES-256-GCM with a storage key the host holds in a
  `SecretVault`.
- **`MlsEngine`** (Bloom) exposes each op. Tests: `tests/messaging.rs` with a real `allo-kt` (signatures as the server
  verifies them; every verified device of both people and not a device the log never published; Mention's message read
  on Allo and by the peer; an external join refused until the peer's own lookup lists the device; the log neither
  swapped nor rolled back) and the wrapper's `bloom test`.
- Not yet: the audit proof between two held epochs (`allo-kt`'s `verify_audit` is server-side; the client takes the
  newer signed epoch under the pinned key), the electors (removal re-keys), the outbox beyond idempotency keys.

### 2026-12-11: milestone 3, step 3: AlloSDK's `AlloChat`

- **`AlloChat`** (`packages/sdk/bloom/state/allo-chat`, `import AlloChat`; AlloSDK now depends on `AlloEngine` by path):
  the app installation as a device of the person's chats. The first `start()` makes the keys, registers them
  (`POST /v1/devices` with the host's Oxy session and app assertion, `AlloChatHost`) and uploads key packages; the
  engine's state, the verified lists and this device's record (conversations, messages, the sync cursor, alerts) are
  one sealed blob (`exportSealed`, the storage key in `SecretVault("allo.<account>")`) in a `KeyValueStore`.
  `send(_:to:)` trusts the epoch, looks up both accounts, then seals into the conversation it holds, joins the server's
  by external commit, or creates one with every verified device of both people (`.noDevice` when the log lists none:
  the host hands Allo a link). `sync()` opens the stream in order and acks; `listen()` is the `/v1` socket, its
  handshake signed on every connect (`sync.nudge`, `device.added`, `kt.epoch`, `keypackages.low`).
  `checkOwnDevices()` raises an alert for a device that appears in the account's verified list after this device's
  first look; `remove(_:)` is Quitar (`DELETE /v1/instances/:id`). A device the server says is revoked forgets itself.
- Tests (`bloom test`, now also in CI's Engine workflow): a server in memory with Key Transparency answers of a real
  `allo-kt` for fixed test devices (`KtFixture.test.bloom`, generated by `cargo test --test messaging kt_fixture`):
  Mention registers and sends at once and Bob's device reads and answers; a person with no device and an app with no
  assertion fall back; a new device of the account is an alert and Quitar removes it; a restart opens the sealed state
  with no second registration and no message text in the store.

### 2026-12-11: milestone 3, step 4: Mention's share sheet sends directly

- **AlloSDK**: `AlloSendSheet(direct:)` takes the host's `AlloDirect` (its `AlloChat.send`); Send goes to each chosen
  person at once (`AlloSendModel.sendDirect`), whoever has no device (`.noDevice`, or `.unavailable` when the host cannot
  be a device) is handed to Allo by link as before, and a person a send failed for stays chosen with "Couldn't send. Try
  again.". `AlloSendOutcome` moved to `AlloShare` (no engine import), `ALLO_DEVICE_PLATFORM` and `alloDeviceName(app:)` to
  `AlloLinks`. The Android engine module answers a thrown error, never a crash, in a build without `liballo_engine.so`.
- **Mention** (`bloom`): `MentionAllo` (`state/AlloChats`) is the reader's `AlloChat` per account on Android and iOS
  (Mention's Oxy session and `OxyAccount.appAssertion()`), handed to the share sheet; on the web it gives none yet, so the
  web keeps the link until the frame (step 6). Production's API (deployed from `main`) has no `POST /v1/devices` until the
  switch, so a Mention build talking to it falls back to the link there: nothing changes for readers until then.

### 2026-12-11: milestone 3, step 5: the inbox pieces, placement waiting on the owner

- **AlloSDK** (`components/allo-inbox`): `AlloRecentChats` (the chats as Bloom `ListItem` rows: the other person's
  `Avatar` and name read from Oxy once each, the last line, when, a `Badge` of what is unread; the skeleton while the
  device starts; `EmptyState` with none), `AlloConversationThread` (Bloom `MessageBubble`s run by sender, the reader's on
  their side, and Bloom's `Composer` as the messaging bar) and `AlloDeviceNotices` (a device that started using the
  person's chats, with OK and Quitar), over the host's `AlloChat`. Bloom's bases only; nothing copied from GemiesSDK
  (Bloom's `ConversationRow` recipe has no Kotlin or DOM emitter yet, so the rows are `ListItem`s).
- **Where Mention shows them is the owner's call**: Mention's `main` has no messages entry (its destinations are Home,
  Explore, Clips, Watch, Notifications, Live rooms, Channels, Saved, Feeds, Lists, Profile, Settings; Notifications'
  toolbar has Private mentions). Proposal: a "Messages" button in Notifications' toolbar, beside Private mentions,
  opening a sheet with the recent chats and a conversation (no new route or sidebar entry); or a `/messages` destination.
  Nothing is wired until then.

### 2026-12-11: milestone 3, step 6: Mention web through Allo's frame

- **Bloom** (`ParentWindow`, standard library): the page side of a `WebContent` line (the parent's messages from exact
  listed origins only, posts to one origin, never `*`; nothing framed on Android and iOS).
- **AlloSDK**: `AlloFrame` (the line: `allo:ready`, `allo:init` with the reader and their Oxy session, `allo:send` with one
  text and one person, `allo:sent` with only the outcome), `AlloFrameHost` (the app's invisible `WebContent` of
  `allo.you/frame` and `AlloFrameChat.direct`: no frame ready in 4 s, or no answer, falls back to the link) and
  `AlloFramePage` (the frame: an `AlloChat` on Allo's origin, its keys sealed there, listening only to Mention's origins,
  its app assertion the browser's own Origin, Allo's). **`packages/sdk/frame`**, a web-only Bloom app serving the page at
  `/frame`.
- **Mention** (web): the share sheet mounts `MentionAlloFrame` while open and sends through the frame. Both stay off
  until Allo serves the frame (`ALLO_FRAME_LIVE`, at the switch: Allo deploys from `main`, and the frame's hosting with a
  `frame-ancestors` CSP for Mention's origins is part of that deploy); until then the web keeps the link.

### 2026-12-11: milestone 3, step 5b: the chat screens in AlloSDK, and where the chats live

- **The owner's call** (2026-12-11): Mention gets a Chat destination (`/chat`, `/chat/<id>`). On the web the chats
  are always inside Mention's page (Allo's frame once served). On Android and iOS, with the Allo app installed, `/chat`
  hands off to Allo at the same place and Mention's device takes no chat notifications; without Allo, AlloSDK's screens
  run inside Mention with a quiet "Get Allo". The share sheet always sends directly from Mention. The decision is one
  helper, `alloChatPlaceHere()` (`components/allo-place`), over Bloom's `InstalledApps.isInstalled(android:ios:)`
  (Allo's package `you.allo.app` in the host's `<queries>`, the `allo` scheme in its `LSApplicationQueriesSchemes`).
- **The screens are AlloSDK's, whole** (`components/allo-inbox`): `AlloInboxScreen` (the TopToolbar's "Chat" and New
  message, the device notices, the chats, the skeleton while the device starts, "Chats aren't available yet" with Try
  again, the empty chats) and `AlloConversationScreen` (the other person in the toolbar, the bubbles in a `VirtualList`
  opened at the newest, Bloom's Composer as the screen's bottom toolbar, "This chat isn't here"). New message is a sheet
  of the inbox: a person already in a conversation opens it, anyone else gets a first message there (`.noDevice`: "isn't
  on Allo yet"). The earlier pieces (`AlloRecentChats`, `AlloConversationThread`) became the screens' internals. Hosts
  write thin route wrappers. The design rules are in `packages/sdk/README.md`.
- **The web's chats frame**: `allo.you/frame/chat` and `/frame/chat/<id>` (`packages/sdk/frame`, `AlloFrameInboxPage`)
  are the same frame device drawing these screens on Allo's origin; the line gains `allo:open {conversationId}` (where
  the frame went, so the host's address follows in place), and the app's side introduces the reader as soon as a frame
  says `allo:ready`. `AlloFrameInboxScreen` is the host's screen: the visible frame, or, while `ALLO_FRAME_LIVE` is false
  (today), `AlloChatsInAlloScreen`'s card ("Your chats open in Allo", Open Allo). Nothing on the web imports `AlloChat`.
- **`notify`**: `AlloChatHost.notify` carries the rule (`alloChatNotifiesHere()`). No device registers for chat push yet
  (the API has no push registration for `/v1` devices); the registration reads it when it lands.
- **Not yet**: a list and a conversation side by side on wide windows. Bloom's shell has a context column on the web
  (where Mention's web shows the card today) but no two-pane split for one screen on Android; it belongs in Bloom first.

### 2026-12-11: the switch, prepared for production

- **`allo-kt` in the backend image**: a `kt` build stage on `rust:1.100.1-alpine3.23` (pinned by index digest, re-pinned
  under the image review rules) compiles only that crate of the engine's workspace (its manifest, lockfile, `kt/` and
  `xtask/` are the only engine files in the context) and the runtime gets the static binary at `/usr/local/bin/allo-kt`.
  CI's image smoke runs it as the runtime user and boots the server with test keys until the child process is up.
- **The log's keys**: `deploy-aws.yml` creates `/oxy/allo/ALLO_KT_VRF_KEY` and `/oxy/allo/ALLO_KT_SIGNING_KEY` once,
  inside the runner (32 bytes from `/dev/urandom`, `put-parameter` without `--overwrite`, never printed), and wires them
  into every task definition. Nobody handles them; they are never rotated.
- **The clean cut**: migration `0016_switch_clean_cut` (`pre`) deletes every old row; the deploy's pre-rollout one-shot
  gates it (`db:clean-cut`: the dry run, then a refusal until the owner dispatches `clean_cut: approve`).
  `docs/agent-rules/deployment.md` has the steps.
- **The frame**: `packages/sdk/frame` is built with `--base /frame/` (routes `/` and `/chat[/<id>]` under it) and
  served by allo.you's Worker (`worker/frame.js`) with `frame-ancestors https://mention.org https://beta.mention.org
  http://localhost:4350`, the same list as `ALLO_FRAME_PARENTS`. `ALLO_FRAME_LIVE` flips once the frame is served.

### 2026-12-11: Mention's web runs the chats in its own page; the frame is gone (the owner's call)

- **Why**: the owner wants the chats to be part of Mention on the web as they are on Android, as X Chat is part of
  x.com: the same AlloSDK screens inside Mention's page, not Allo's page framed inside it. Mention's web becomes an Allo
  device of its own (5.3): `MentionAllo` (one file for every platform) makes the reader's `AlloChat` with Mention's Oxy
  session and `OxyAccount.appAssertion()` (on the web the page's own `Origin` is the proof, so only Mention's listed
  origins register; a dev server on `localhost` is refused and shows "Chats aren't available yet"), and the share sheet
  sends through it at once. `alloChatPlaceHere()` answers `.web` on the web (the screens in the page, no invitation),
  and keeps the phones' rule: Allo installed hands off to Allo, otherwise the screens with "Get Allo".
- **What the frame cost us to drop**: the frame kept Mention's scripts from ever holding a key. Now a script running in
  Mention's origin (an XSS anywhere on mention.org, since the page navigates in place) can use the device's keys while it
  runs and read the messages the page draws; it still cannot export the keys (the vault's wrapping key is a
  non-extractable `CryptoKey`), and a device it registered elsewhere would be alerted on every other device. Accepted, as
  every web messenger accepts it, with the page held to:
  - **A strict Content Security Policy on every page of mention.org** (the page moves in place, so a policy only on
    `/chat` would not hold): `script-src 'self' 'wasm-unsafe-eval'` plus the hashes of the build's own inline scripts
    (no `'unsafe-inline'`, no `'unsafe-eval'`, no other origin's script), `object-src 'none'`, `base-uri 'self'`,
    `require-trusted-types-for 'script'`. Bloom's edge Worker sends it through its shared security headers (bloom.json
    `web.security`: the hashes taken from the build's own page, never from the origin's merged parts). Bloom's DOM runtime
    already writes no markup from strings (Trusted Types hold); turning the policy on for mention.org waits on `web.security`
    taking `'wasm-unsafe-eval'` (the engine), Trusted Types and a framable `/embed` (other sites embed Mention's posts),
    and on Mention listing every origin its pages read.
  - **No third-party script anywhere on the origin**, which the policy enforces.
  - **Keys never extractable** (`SecretVault` on the web) and the engine loaded only when a device starts.
- **Removed (a clean cut)**: AlloSDK's `AlloFrame` (the host↔frame message line), `AlloFrameHost`, `AlloFramePage` and
  `AlloFrameInboxScreen`, `ALLO_FRAME_LIVE` and the frame's URLs and parent list, the `.frame` and `.notYet` places with
  the "Your chats open in Allo" card, `AlloConversationScreen`'s `onBack` (only the frame had no stack), the web-only
  Bloom app `packages/sdk/frame` and allo.you's `/frame` pages (`worker/frame.js`, its build in deploy-frontends.yml
  and engine.yml; the old addresses are now 404s), and Bloom's `ParentWindow`, which nothing else used.
- **The engine on the web**: `AlloEngineWeb` (`packages/engine/bloom/bindings/AlloEngineWeb/engine-web.ts`) imports the
  wasm-bindgen glue and the engine's bytes (base64 in a script module, so every Bloom web build, `bloom dev web` and
  `bloom test` load them with no asset step) only when the first engine is made: a chunk of their own, never in an
  app's first page. `scripts/build-wasm.sh` writes them beside the loader (`web/`, not committed); a web build of a host
  (Mention's beta and production, its dev server) builds the engine first.


### 2026-12-11: deferred delivery to someone with no device yet (the owner's call)

- **Why**: a person wrote from Mention's web to someone who had never opened Allo or Mention's chats, and got "isn't on
  Allo yet". The owner wants the message accepted and delivered later, still end to end.
- **On the sender's device**: `AlloChat.send` (and `reply`) to an account the log lists no device for (`not_found`, or an
  empty list) keeps the text in a waiting conversation (`pending:<account>`), marked pending (the thread shows a clock and
  "Waiting for them to join"), inside the device's record, which is sealed under the `SecretVault` storage key like every
  message it holds; the outcome is `.queued` (the share sheet counts it as sent). Only the device that queued it holds
  the text: the person's other devices do not see it until it is delivered.
- **On Allo**: `POST /v1/pending-chats {recipient}` records only who waits for whom (`pending_chat_requests`, one open row
  per pair, no content, signed by the sender's device). When an epoch publishes accounts, every sender waiting for one of
  them hears `pending.ready {recipient}` on its account's sockets; `GET /v1/pending-chats/ready` answers the waits whose
  recipient now has an active device in a published epoch, so a sender's device that was offline delivers when it comes
  back (at start and on every reconnect). `DELETE /v1/pending-chats/:account` closes the wait after delivery.
- **Delivery**: the sender's device verifies the recipient's new device in Key Transparency as for any send, makes the 1:1
  conversation with every verified device of both people and posts the waiting messages oldest first; each leaves the
  waiting conversation as it goes (`resolve(_:)` points a screen showing the waiting one at the real one).
- **The recipient is told** through the host (`AlloChatHost.tellRecipient`): Mention's `POST /allo/chat-requests` makes a
  content-free notification ("<name> sent you a message") that opens Chat. Registration is automatic when they open
  Mention's chats or Allo, which delivers.
- **What the server learns** that it did not before: that one account tried to write to another before the second had
  a device, and when. Never the text.

### 2026-12-11: B6 without Play Integrity (Telegram's model)

- **Owner decision**: an Android device registers with the Oxy session and the app's declared public client id, read in
  Oxy's registry (`GET /auth/oauth/client/:clientId`), with **no attestation**. Play Integrity is no longer required, so no
  Google Cloud project, no Play-only installs and no assertion exchange on Android. The protection is what the model
  already has: the Oxy session, the Key Transparency log, the alert on every other device of the account at once, and the
  device list with Remove. The web keeps its app assertion (the origin check costs nothing).
- **Allo** (additive): `POST /v1/devices` takes an optional `clientId`; with no assertion it is accepted only for
  `platform: android`, for a client id Oxy resolves to a listed first-party application. With an assertion nothing
  changes. `AlloChatHost.clientId` is what an Android host names (Allo: `alloOxyClientId`; Mention: its client id).
- **What it gives up**: an Android client can claim to be a first-party app it is not; with the person's session it gets
  only what a session thief gets, the alerted device (9).


### 2026-12-12: photos, videos and files (ADR 0005)

- **Owner decision**: attachments use Oxy files as every Oxy app does (the same picker and upload), with end-to-end
  encryption on top. 8.5's choice between an Allo bucket and Oxy files is settled for the Bloom path: Oxy files, the
  ciphertext a private, encrypted file of the sender's. The wire format, the chunked cipher, the limits and what each
  server learns are [ADR 0005](./0005-encrypted-attachments.md).

### 2026-12-14: one installation, one device; nothing about devices in the chats (the owner's call)

- **What the owner saw**: "A new device started using your chats" repeated many times in Mention's chats (tapping it did
  nothing), and two chats with the same person.
- **Why**: an installation became a new device whenever its stored state did not open, silently, leaving the old one
  active (a ghost) and an alert on every other device. On the web the state lived in `localStorage` (a 5 MB quota that
  throws on a full write), and two tabs could start at once (two storage keys, two registrations) and overwrite each
  other's state. A message to someone whose devices the log did not list was kept in a separate waiting conversation
  even when a chat with them existed, so the inbox showed the person twice. The server already kept one 1:1 conversation
  per pair (`dm_key`, unique; find-or-create).
- **Decided**: 3.1 and 3.3 above. The device notices and `AlloChat.alerts` are gone; devices live only in Settings →
  Devices (Allo) and Settings → Privacy → Chat (Mention). The state moves to `SecretVault` (one read of the old
  `localStorage` copy), one tab writes it at a time (Bloom's `withExclusiveLock`), and a state that does not open is
  logged and replaced (`replaces`, additive, approved). Waiting messages live inside the person's chat, and nothing is
  held as waiting once a chat with them exists. End to end stays, with no PIN (the final model of 2026-12-11).
- **The damage already done**: a one-time repair (`db:device-repair`, the `Repair ghost devices (one time)` workflow):
  its report counts devices, ghosts and duplicate 1:1 conversations first; the ghosts are revoked only after the owner
  approves that count. Not a recurring cleanup: nothing revokes devices by age.

### 2026-12-15: one device registry

- `/v1/devices` is the one registry: `POST` registers, `GET` lists the account's active devices (with the app each one
  is) and `DELETE /v1/devices/:id` revokes. AlloSDK's `devices()` and `removeDevice` use it; `/v1/instances` is the retired
  flow's, for the cleanup to delete.
- Registration is idempotent: the same account, signing key, transfer key and app is answered with that device (200),
  so a lost answer never turns every later start into a 409. Anything else holding the key is still a conflict.
- Revocation is atomic: the row is read under `FOR UPDATE` in the transaction that writes it (two at once write once),
  and that transaction holds the Key Transparency publish lock. `instance_revoked` (each conversation) and
  `instance.revoked` (the account's sockets) carry `ktEpoch`, the first epoch whose list can lack the device: a member's
  device reads it as "not before" and commits the MLS Remove once its verified list lacks the device.
- The one-time repair ran: 0 ghosts by the 15-minute window, 4 `superseded` devices (one each on 4 accounts), revoked
  with the owner's approval; 0 duplicate 1:1 conversations.

### 2026-12-15: one 1:1 conversation per pair, for good

- `dm_key` names no app: `dm:<a>:<b>` (the two account ids in order), so Allo and Mention share one chat per pair.
  Migration 0021 (pre) rewrites the old `<app>:<a>:<b>` keys and holds a unique index on the pair while old and new
  tasks overlap; 0022 (post) drops that index. Production counted 0 duplicate pairs, so nothing is merged.
- A DM is the pair's for good: whoever left it (a request or a chat deleted) is a member again when either person
  creates or converges on it, the caller in their chats and the other person where their chat settings put a new chat
  (their Requests, or `not_accepted`). The one who deleted it writes again in the same conversation (their device joins
  by external commit). The other direction (the one who asked writes again): when the other person left (`member_left`,
  whose leaves the elector takes out), the writing device converges (they come back, as a request if their settings
  say so), takes out any leaf of theirs still there, and adds their verified devices (`addDevices`, a member commit with
  its Welcome) before it seals (`AlloChat.bringBack`).
- `reply(_:in:)` seals into the conversation it names, never another one with the same person.


### 2026-12-16: the log is compiled in, audited and self-monitored

- **The log's keys are Allo's, compiled in** (`packages/engine/kt-log.json`): an engine refuses any other log from its
  very first answer, so no server can hand a new device its own log. The keys come out of band: the `kt-public-keys`
  workflow runs `allo-kt keys` as a one-shot of the live task (the seeds never leave it) and checks that production
  serves the same keys at `GET /public/kt/epoch`. Only a test build (`test-log`) can name another log; the build scripts
  refuse to ship one.
- **Append-only, verified on the device**: the engine keeps the root of the newest epoch it trusts and reaches a newer one
  only through the append-only proof (`GET /v1/kt/audit`, which now returns every signed root it chains); two roots for
  one epoch are a split view and refused.
- **Self-monitoring wired**: every device verifies its own account's history proof at start and on `kt.epoch`
  (`AlloChat.ownDeviceHistory`, `ktProblem`). A side effect: every device now trusts an epoch from its start, so a device
  that had not sent anything yet also commits a removed device's Remove when it is the elector.
- **The server**: production refuses to boot without the log's keys or with an `allo-kt` that does not rebuild its roots,
  and `allo-kt` is supervised (#452, #453).

### 2026-12-16: which apps are Oxy's own comes from Oxy, not from a list here

- `ALLO_DEVICE_APPLICATION_IDS` and its committed default list (`FIRST_PARTY_DEVICE_APPS`) are gone, as are AlloSDK's
  `ALLO_APP_ALLO`/`ALLO_APP_MENTION` and `alloAppName` (which called any unknown app "Allo"). `POST /v1/devices` admits
  an app when Oxy's signed app assertion says `authority: first_party` (oxy core 7.89.0, approved additive contract),
  or, on Android, when the client id's application passes `isTrustedApplication`; a third party's app is refused (403),
  and Oxy unreachable answers `unavailable` (503, the device retries), never a refusal. A device is listed by the name
  it registered with ("Mention en Pixel"), else its platform.
