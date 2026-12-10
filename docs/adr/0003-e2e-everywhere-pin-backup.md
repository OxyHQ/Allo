# ADR 0003: Every chat end to end, in every first-party app, keys backed up under a PIN

Status: Accepted by the owner 2026-12-10 (the choices in the [decision log](#12-decision-log)); phase 0 done and
phase 1 started 2026-12-11. Breaking changes B1–B6 still wait for the owner, one by one. Branch `bloom`.
Decided by the owner (the model): Allo works "like X Chat". Every chat is end-to-end encrypted (MLS, as today); the
person's keys are backed up under a PIN the server cannot open, so that each of their first-party apps (Allo's own app,
Mention, later other Oxy apps) becomes one of their devices after Oxy sign-in plus the PIN; and optional secret chats,
Telegram-style, live only on the device that started them. Chat works inside Mention (send posts and stories to people,
recent chats, possibly a DM inbox) and in Allo's own Bloom app (built on the Gemies app and chat base,
`docs/bloom-migration.md`). Clean cut from the old Expo frontend, which never launched.

Open for the owner: the breaking changes B1–B6 and the questions the decision log does not answer.
Breaking changes are listed apart in [7.2](#72-breaking-changes-the-owner-approves-each) and wait for approval.

## Resumen para el dueño

1. Todos los chats van cifrados de extremo a extremo, como hoy: el servidor solo guarda texto ilegible.
2. Al empezar a chatear eliges un **PIN**. Con él se guarda una copia de tus llaves que nosotros no podemos abrir.
3. En cualquier app de Oxy (Allo, Mention, y más adelante otras) entras con tu cuenta, escribes el PIN y ya ves y
   mandas tus chats, con tu historial. Cada app es "un dispositivo tuyo"; los ves y los puedes quitar.
4. El PIN no se puede adivinar a lo bestia: tras pocos intentos fallidos la copia se borra. Si olvidas el PIN y no
   tienes ningún dispositivo, empiezas de cero (cuenta de chat nueva, historial perdido) y tus contactos lo ven.
5. Ya no se aprueba solo "el primer dispositivo": un dispositivo nuevo entra con el PIN o lo aprueba otro tuyo.
6. **Chats secretos**: viven solo en el móvil donde los empezaste, no van a la copia, se pueden autodestruir.
7. El motor de cifrado se reescribe una vez, en Rust (OpenMLS), y lo usan todas las apps: Android, web e iOS.
8. Las llaves en el aparato van al almacén seguro de cada sistema; en la web, nunca más en `localStorage`.
9. Mention podrá mandar posts e historias directamente (sin saltar a Allo) y tener bandeja de mensajes.
10. Plan: unos 6–9 meses con dos personas, y una auditoría de seguridad externa antes de lanzar.

## 1. What changes and what stays

| Area | Today (`main`) | With this ADR |
| --- | --- | --- |
| Encryption of chats | MLS (RFC 9420) per conversation, `ts-mls` in TypeScript (`@allo/core`) | MLS unchanged on the wire (same ciphersuite, credential, GroupInfo, external commits); the engine becomes Rust (OpenMLS) for every platform |
| Who can be a device | Any client posting `appId` it chooses; one Allo app | Any **first-party** Oxy app, its identity proved to Allo's backend by an Oxy app assertion (oxy ADR 0045) |
| Root of trust of an account | The first instance, active at once (TOFU) | An **account chat identity key**, kept in the PIN vault; instances are approved by it or by another active instance |
| Backup | Opt-in archive under a 12-word phrase (BIP39), whole archive rewritten every 20 events | A **history key** in the PIN vault; an append-only encrypted history log; on by default |
| A new device's history | Transfer from the elector (once) or the phrase backup | The history log (any time) plus the transfer as a fast path |
| Secret chats | None | Separate MLS groups, one device per person, no GroupInfo, never archived, timers |
| Secrets on the device | expo-secure-store; IndexedDB on the web | Bloom `SecretVault`: Android Keystore, iOS Keychain/Secure Enclave, web IndexedDB with non-extractable WebCrypto wrapping keys |
| AppSpace / ConversationBinding (`concepts.md` §2–3) | Designed: Mention would have its own conversations | First-party apps all join the `allo` space: one inbox, many apps. AppSpace and bindings remain only for third parties and connectors |

Unchanged: the server sees what `threat-model.md` §5 says and nothing more; instance-signed requests; epoch CAS,
outbox idempotency, member-verified external joins and the five invariants of `crypto.md` §11; media as AES-256-GCM
blobs; push carrying no content.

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

**Decision (recommended): OpenMLS**, with the libcrux or RustCrypto provider chosen by measurement. The audit decides
it: Allo's own docs list "`ts-mls` is unaudited" as a known gap, and swapping one unaudited library for another closes
nothing. OpenMLS's `StagedCommit` lets the admission check of an external joiner run on the parsed commit before
`merge_staged_commit`, which is cleaner than the wire peek `@allo/core` needs around `ts-mls`. The FFI is ours in any
case (a narrow bytes-in/bytes-out API, 2.2), so mls-rs's uniffi wrapper is no advantage. mls-rs stays the fallback if
the phase-0 spike finds OpenMLS's WASM too large or too slow on a mid-range Android (budgets in 2.3).

### 2.2 What the engine is

One Rust crate, `allo-engine` (in this repo, `packages/engine`, a Cargo workspace member), is everything that touches
a key, for every app. It is the X Chat "XDK" shape: one core, compiled per platform.

- **Inside**: MLS (OpenMLS) behind today's `CryptoEngine` operations; the group registry, epoch gating, pending commit
  and join admission (`crypto.md` §2, §5, §11 as code, not as conventions); Ed25519 request signing and the approval
  chain check (§6–7); HPKE and the transfer key (§12); the archive and history log (§13, 4.5 here); at-rest AES-256-GCM
  (§8); the account identity and the PIN vault client (3); sync, outbox and the electors (§5), ported from
  `packages/core/src/{sync,outbox,conversations}`; the local search index (7.6).
- **Sans-I/O.** The engine never opens a socket, a file or a URL. The host calls `engine.handle(input)` with an event
  (an HTTP response, a socket frame, a timer, a user intent) and gets back effects (requests to send, records to
  write, views that changed). Bloom owns HTTP (`HTTPClient`), the socket (`SocketIOClient`), storage and the Oxy
  session; the engine owns every decision. That keeps one implementation testable without a network, the way
  `@allo/core`'s fake server does today.
- **Outside**: UI, people names (Oxy), the Oxy session, push registration.
- **The views** are the ones `@allo/core` already computes (`ConversationView`, `TimelineItemView`, `joinState`,
  `integrity`, `holdReason`), serialised as JSON at the boundary, so the Bloom screens port from `lib/chat/model.ts`.

`@allo/core` stays as the reference implementation until the switch: the conformance suite (8, phase 1) runs the same
scenarios (`join.test.ts`, `phase3.test.ts`, the e2e set) against both engines and against each other.

### 2.3 Bindings, one per platform

| Platform | How | Budget (phase 0 measures, phase 1 enforces) |
| --- | --- | --- |
| Android | uniffi-generated Kotlin over a JNI `.so` (`arm64-v8a`, `armeabi-v7a`, `x86_64`), called from a Bloom `extern native` module | `.so` ≤ 3 MB per ABI; open + decrypt 100 messages ≤ 150 ms on a mid-range phone; on the APK purity allowlist with its reason |
| Web | `wasm-bindgen`, the `.wasm` and its glue loaded by the Bloom DOM target; runs in a dedicated Worker so the page never blocks | ≤ 1.2 MB gzip; first decrypt ≤ 400 ms after load |
| iOS | uniffi-generated Swift over a static `xcframework`, linked by `bloom build ios`; the same library in the Notification Service Extension | Fits the extension's ~24 MB memory limit with one conversation's state loaded |

Bloom gains (in Bloom, released, never hand-built in an app): a native module that ships prebuilt `.so` files per
ABI and a `.wasm` asset with its loader; asynchronous `extern` calls off the main thread; `SocketIOClient` auth
recomputed on every reconnect (the handshake signature carries a timestamp); `SecretVault` (6); app integrity on
Android (Play Integrity) for the app assertion (4.1).

### 2.4 Existing groups and data

MLS is a wire standard and the engine keeps ciphersuite 1, the `accountId:instanceId` basic credential, the ratchet
tree extension and the stored GroupInfo. So **existing conversations can continue**: a Bloom device is a new instance
that joins each conversation by its own external commit, exactly as a new device does today (`crypto.md` §5). Phase 1
proves it with a cross-implementation test in CI (a `ts-mls` member and an OpenMLS member in one group, both
directions, external join and resync included) plus RFC 9420 test vectors.

What does not carry over: `ts-mls`'s serialised group state (private to that library) and the Expo app's local store.
The old app is retired, not migrated, so its instances are revoked at the cutover and their leaves removed by the
elector. History of the internal testers (production holds about 150 events, `threat-model.md` §8) is either moved
once by the existing transfer (the archive format v1 is plain JSON under AES-GCM, and the Rust side reads it) or
dropped. **Recommended: drop it** and start the identity model of 3 cleanly; the transfer reader is a week of work for
a handful of test messages. The chain rule changes (3.1), so every account re-enrols once at the cutover either way.

## 3. The account chat identity and the PIN vault

### 3.1 One identity key per account

Today the root of an account's approval chain is whichever instance registered first, with nobody's approval
(`crypto.md` §6, "Bootstrap, and its weakness"). This ADR adds an **account chat identity key** (ACI): an Ed25519
keypair made on the person's first device the first time they use chat anywhere, its public half published on the
server (`account_identities`), its private half kept in the PIN vault and in the `SecretVault` of each device that
restored it.

- An instance is trusted when its enrollment message (`allo-enroll-v1`, unchanged) is signed **by the ACI** or by an
  already trusted instance of the account. `verifyInstanceChain` changes its root: the ACI's published key, not "the
  first unapproved instance". An active instance with no valid chain to the ACI is refused, as forged ones are today.
- Every member pins each contact's ACI on first sight (per contact TOFU, like Signal's safety number) and shows a
  notice in every shared conversation when it changes. A changed ACI is the one event that can let a new reader in, so
  it is loud by construction.
- The ACI changes only two ways: a **rotation** signed by the old ACI (PIN change does not need one; a suspected
  compromise does), or a **reset** with the Oxy session alone (lost PIN, 3.7), which every contact sees.
- Residual (stated in the threat model): a server that publishes its own ACI for someone who never set one up, or that
  forges a reset, is caught only by the contacts' notices. Key transparency (an append-only, auditable log of ACIs,
  like WhatsApp's) closes it later; it is listed under risks and not in the launch scope.

### 3.2 What the vault holds

One small secret, the **vault blob** (under 1 KB), versioned:

| Item | Use |
| --- | --- |
| ACI private key | Approves this person's new instances; signs ACI rotations |
| History key (32 random bytes) | Encrypts the history log (4.5); replaces the phrase-derived backup key |
| Vault version, ACI id, creation time | So a device knows it restored the current identity |

Never in it: MLS group state, any instance key, anything of a secret chat (5).

### 3.3 How the blob is protected: the options

| Option | How it works | Strength | Weakness |
| --- | --- | --- | --- |
| A. **Juicebox protocol**, distributed realms | The PIN unlocks shares of the secret spread over N independent "realms" with a threshold T; each realm runs an OPRF and counts wrong guesses, deleting its share after the limit. Open protocol, MIT, Rust client SDK with Swift, Kotlin and WASM bindings (our toolchain) | An attacker must control T realms to try PINs offline; realms can be added, moved or re-operated without an app release (the realm list is configuration) | The protection is exactly "nobody controls T realms". X's deployment is criticised because all its realms are X's and the hardware path is not shown to be live |
| B. Enclave service (Signal SVR-style) | A PIN-check service inside attested enclaves (AWS Nitro); clients verify the attestation before sending a PIN-derived value; guess counter inside | One operator, one service; attestation proves the code | Rollback of the guess counter is the hard part (Signal needs Raft across several enclave vendors for it); we would write and audit our own protocol |
| C. Phrase only (today) | 12 words the person writes down | No service to run | Nobody keeps the words; contradicts "any app after sign-in and PIN" |

**Decision (recommended): A, the Juicebox protocol and its open-source client and realm software**, with three
realms and threshold two, deployed so that **any recovery needs a hardware-protected realm**:

| Realm | Operated by | Protection |
| --- | --- | --- |
| R1 | Oxy, AWS account A | Software realm |
| R2 | Oxy, a separate cloud account with separate operators | Hardware-backed (Juicebox's HSM realm, or a Nitro-attested realm if the spike shows Juicebox's HSM path is not production-ready) |
| R3 | An independent operator (a partner or foundation) — or, at launch, a second hardware realm of Oxy's | Hardware-backed |

With two of three hardware realms, any two realms include at least one hardware realm, so a full compromise of Oxy's
software infrastructure alone does not allow offline PIN guessing. The product text says exactly who runs the realms,
never "nobody can open it" while all three are Oxy's. Phase 0 verifies against Juicebox's repositories: the realm
software's storage requirements, the HSM realm's maturity, and the client SDK on Android, WASM and iOS. If the HSM
path is not ready, launch with B's attestation inside R2 and R3 as Juicebox realms, not a custom protocol.

### 3.4 The PIN

- At least **6 digits** (X's 4 digits are its most cited weakness: 10 000 values); an alphanumeric passphrase optional.
- **10 wrong guesses** in total per realm, then the realm deletes its share; the app shows the remaining tries before
  each attempt and says plainly what the last one means.
- The PIN is stretched on the device (Argon2id, parameters fixed per vault version) before it reaches the OPRF, so a
  realm never sees it.
- Changing the PIN on a device that holds the blob re-registers it under the new PIN; nothing else changes.
- No PIN reminders by email or support: nobody at Oxy can tell or reset it, and every screen that mentions it says so.

### 3.5 Threat model of the vault

| Attacker | Gets | Stopped by |
| --- | --- | --- |
| Stolen Oxy token | Can call the realm API as the person | 10 guesses on a 6-digit PIN: success ≈ 10⁻⁵, and then the shares are gone; the attempts are visible to the person |
| Allo backend compromised (DB, code) | Ciphertext, metadata, ACIs, the history log ciphertext | Holds no vault share; can publish a fake ACI or reset (contacts' notices, later key transparency) |
| One realm compromised (incl. its counter) | One share | Threshold two |
| Oxy's whole software infrastructure | R1 and the Allo backend | R2/R3 are hardware-backed; only with one of them can PINs be tried offline |
| Oxy as a whole, compelled | All three realms while all are Oxy's | Not defended until R3 is independent; said in the product and the threat model |
| Stolen unlocked phone | That device's keys and history | OS lock; revoke from another device; secret chats self-destruct |
| Malicious JavaScript on a web origin | The keys of that origin's device | CSP and Trusted Types; the web engine isolated per 4.7. Not defended in full, as today |

Trade-off accepted with the owner's model (the same one X Chat makes): whoever holds the Oxy account **and** the PIN
reads the whole backed-up history. MLS forward secrecy still protects against a stolen device's past keys; the backup
deliberately does not. Secret chats are the escape hatch.

### 3.6 Lost PIN, no device

- With any active device: "Change PIN" (3.4). Nothing is lost.
- With no device and the PIN forgotten, or the guesses used up: **reset**. The Oxy session revokes every instance
  (today's `reclaimAccount`), a new ACI and vault are created under a new PIN, the old history log is deleted (its key
  is gone), and every contact sees "<Name>'s security code changed" in each shared conversation. The new devices join
  conversations by external commit against the new ACI; messages from before are not readable.
- The reset is confirmed twice, says what is lost, and is announced on every device the account had (they hear
  `instance.revoked` and show "this device was removed").
- A supervised account (`threat-model.md` §8) gets no history backup today; whether it gets a vault is a question (10).

### 3.7 Recovery UX (every first-party app, the same flow from AlloSDK)

1. Sign in with Oxy (the app's normal dialog; no extra permission screen, oxy ADR 0066).
2. The app opens chat and asks the engine: does this account have an ACI?
   - **No**: "Set up your chats" → choose a PIN twice → the ACI and history key are made, the vault registered, the
     instance self-approved by the new ACI. Done.
   - **Yes**: "Enter your chat PIN" with the tries left. Correct → the vault blob opens, the instance is approved by
     the ACI, conversations join by external commit, the history log downloads in the background (newest first).
3. Two other ways out on the PIN screen: "Approve from another device" (today's challenge fingerprint, any active
   instance approves; history from the log once approved, since the approver can hand over the vault blob sealed to
   the new instance's transfer key) and "Forgot PIN" (3.6).
4. Other devices get a notice: "New device: Mention on Android", with "Not you? Remove it".

## 4. Devices per app

### 4.1 What a device is bound to

A device is still one instance: one installation of one app, its own Ed25519 signing key, X25519 transfer key and MLS
leaf in each conversation. New, on `client_instances`:

| Column | Meaning | Source |
| --- | --- | --- |
| `client_application_id` | The Oxy application that runs this instance (Allo, Mention, …) | **Verified**: `verifyAppAssertion` (`@oxy.so/core/server`, oxy ADR 0045) on the registration request; never read from the body |
| `approved_by_account_identity` | The instance was approved by the ACI rather than by another instance | The approval route |
| `notify` | Whether this instance wants chat notifications (4.4) | The client |

`appId` (the AppSpace) stays and is `allo` for every first-party device: all of a person's first-party apps are
devices of the same conversations. Registration is refused unless the verified application is on Allo's first-party
device list (a constant in the backend at first; later a field of Oxy's application registry, which is a cross-product
contract change, question 10). A third-party app is never a device; it uses the link hand-off of `bloom-migration.md`.

The app assertion needs each app's recognition entry in Oxy (web origins are seeded; Android package and signing
certificate digests, iOS team and bundle are written by Oxy staff) and Play Integrity configured on Oxy's side
(`PLAY_INTEGRITY_*`, "Operator inputs" in oxy's `docs/auth/app-assertions.md`).

### 4.2 Registration

1. Oxy sign-in → the app gets an app assertion for its application id.
2. The engine generates the instance keys in `SecretVault` and registers (`POST /v1/instances` with the assertion
   header). The server records the verified application and returns `pending` with a challenge — always, for every
   instance, including the first (the TOFU bootstrap ends).
3. The instance becomes `active` by (a) a signature of the ACI over the enrollment message (after PIN restore or first
   setup), or (b) a signature of an active instance of the account (device approval). The server verifies either
   against the published key; every client verifies the chain to the ACI before adding a leaf.
4. Active → key packages up, external joins, history log download.

### 4.3 Approval, revocation, the list

- **No automatic approval**, ever. The current weakness ("first device auto-approved", `crypto.md` §6) is closed by
  3.1: the only unapproved trust root is the ACI, created behind the person's own PIN and pinned by contacts.
- Revocation unchanged (any active instance, the instance itself, or the Oxy session for the last-resort reset); the
  elector commits the Remove. New: revoking all instances of one application ("Sign Mention out of chats").
- The list (Settings → Devices, in every app): app icon and name (from `client_application_id`), platform, device
  name, last seen, "this device"; revoke; the pending ones with their fingerprint. Contacts see the account's instances
  only as leaves, never app names (the app name is server metadata the operator holds; it is not added to the public
  listing — question 10 if contacts should see "on Mention").

### 4.4 Mention as a device

- Mention (Android and web, iOS later) links AlloSDK's engine module and becomes a device the first time the person
  opens anything that needs chat: the share sheet's "Send to", recent chats, or a Messages tab. First-party: no
  permission prompt; the PIN is a key unlock, not a consent screen.
- What it gains: **in-place send** from the share sheet (the hand-off built in phase 1 of `bloom-migration.md`
  becomes the fallback for a signed-out or not-yet-set-up reader); the grid's "recent" read from the device's own
  conversation list (no new metadata endpoint, so question 3 of `bloom-migration.md` disappears); a DM inbox drawn
  from the same AlloSDK components as Allo's app; a post or story shared as a card (the client-side unfurl of
  `bloom-migration.md`, or a `share` kind, its question 5).
- Notifications: a person with Allo and Mention on one phone must not get each message twice. Mention sets `notify`
  off for its instance when the Allo app is installed (Android package visibility via `queries`; iOS
  `canOpenURL("allo://")`) and on otherwise; the person can change it in either app. The server sends chat push only to
  instances with `notify` on.
- Calls stay in Allo's app (Mention shows "Open in Allo" for a call); question 10.

### 4.5 History on a new device: the history log

The phrase backup rewrites one whole archive per account every 20 events or 24 hours (`crypto.md` §15); with every
app a device and backup on for everybody, that does not scale. Replace it with an **append-only history log**:

- Each active device appends **segments**: the decrypted events it imported since its last segment, per conversation,
  as the archive format (§13, same chunk encryption and chunk AAD) under the **history key** from the vault, signed by
  the writing instance (manifest signature, as today). The server stores segments as blobs plus a row
  (`account_history_segments`: account, conversation id **hashed with a key from the history key**, so the server
  cannot join segments to conversations, writer instance, time range, chunk ids).
- One writer per conversation per window (the conversation's own-account elector from §5), so devices do not store the
  same events N times; duplicates are harmless (event ids dedupe on import).
- A new device downloads the index, then segments newest first, importing as they come; media keys come with them and
  media stays fetchable while its blob is retained (blob retention follows the segments that name it).
- Compaction: a device may replace a run of segments with one; deletions and "clear history" are tombstones in later
  segments, applied on import.
- The device-to-device transfer (§14) remains as the fast path when an active device is online.
- Secret chats are never written (5). A per-conversation "keep out of backup" switch is a question (10).

### 4.6 Web: one origin per device, keys never on a busy origin

On the web each origin is a separate device (separate IndexedDB). Mention's web origin runs far more code (posts,
embeds, players) than Allo's, so keys there widen the attack surface the threat model already calls the weak point.
**Recommended**: the web engine (the WASM worker plus its `SecretVault`) runs in a cross-origin iframe served from
`allo.you` with a strict CSP and Trusted Types; Mention web talks to it through a narrow `postMessage` API (list
conversations, open a thread's view models, send). Browsers partition that iframe's storage by top-level site, so it
is still its own device per embedding site, but Mention's scripts never hold a key, the vault blob or the history key;
they only see the plaintext they draw. Allo's own web app uses the same engine directly.

## 5. Secret chats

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
- **Clients**: never in the history log, never in a transfer archive, never in search sync; excluded by type in the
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

## 6. Secure storage in Bloom: `SecretVault`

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

## 7. Backend and the rest of the platform

### 7.1 Additive changes (no client breaks)

- `account_identities` (account, ACI public key, version, created, rotated/reset history) and routes: `GET
  /v1/accounts/:id/identity` (instance-signed or Oxy session with messaging access), `PUT` first publication, `POST
  .../rotate` (signed by the old ACI), `POST .../reset` (Oxy session; revokes every instance in the same transaction and
  appends `identity_reset` to every conversation of the account).
- Approval by the ACI: `POST /v1/instances/:id/approve` accepts `{ approver: 'account_identity', signature }`.
- `client_instances.client_application_id`, `approved_by_account_identity`, `notify`; app assertion verified on
  `POST /v1/instances`.
- `account_history_segments` and its routes (append, list, compact, delete-all on reset); retention of chunk blobs by
  segment.
- Secret chats: `conversations.secret`, the invite route, the two-leaf rule, ack-driven deletion.
- Web push (VAPID) tokens on instances; push only to `notify` instances.
- Blob storage moved from Postgres to object storage (7.5) behind the same `/v1/blobs` contract.
- The Juicebox realms: new services, not part of the Allo backend (their own ECS services and accounts; nothing is
  created without the owner's approval and oxy-infra's runbook).

### 7.2 Breaking changes (the owner approves each)

| # | Change | Who breaks | Why it is worth it |
| --- | --- | --- | --- |
| B1 | No bootstrap: every new instance starts `pending`; activation needs the ACI or an active instance | Any client of today's contract (only the retired Expo app) | Closes the TOFU root of `threat-model.md` §4 |
| B2 | The chain's root is the account's ACI; an instance with no chain to it is refused | Every existing instance: all re-enrol once at the cutover | The new trust model itself |
| B3 | Retire the phrase backup (`account_backups`, `keyCheck`, BIP39): routes removed after the cutover, table dropped in a `post` migration | The Expo app's backup screens | Replaced by the vault and the history log |
| B4 | `reclaimAccount` becomes the identity reset (new ACI, history log deleted, contacts notified) | The Expo app's "Use this device instead" | One recovery story, loud by design |
| B5 | Instances' `appId` is `allo` for every first-party app; AppSpace/ConversationBinding apply to third parties only (doc change in `concepts.md` §2–3; no data exists to migrate) | Nothing deployed; a design commitment changes | The owner's "one inbox in every app" |
| B6 | Registration requires a verified app assertion of a listed first-party application | Clients without one (tests, scripts, the Node `platform`) | Binds devices to the app, so the list can say "Mention on Android" truthfully and strangers' apps cannot enrol |

B1, B2 and B6 ship together at the cutover, after which the old app stops working (it never launched).

### 7.3 Realtime

Bloom's `SocketIOClient.shared` connects to namespace `/v1` with the instance-signed handshake (path `/socket`, empty
body digest, `crypto.md` §7), the signature produced by the engine on every reconnect. One socket per app instance;
Mention keeps its own socket to its own backend beside it. Frames go into `engine.handle`; typing and presence stay
encrypted application messages and server presence as today.

### 7.4 Push without content

The server keeps sending only `{ conversationId, eventId }` (data-only on FCM). Previews, when the person allows them,
are made on the device: Android wakes a short background job that runs the engine (the `.so`), syncs that
conversation and posts a local notification; iOS's Notification Service Extension does the same with the shared
keychain group and app group container; the web's service worker shows the generic text first (the engine in a service
worker is a later step). Secret chats never preview. One person, one phone, two apps: the `notify` rule of 4.4.

### 7.5 Attachments

Unchanged cryptography (a fresh AES-256-GCM key per file and per thumbnail inside the encrypted message). The bytes
move to object storage: either an Allo-owned S3 bucket or Oxy Files as application-owned files (`files:app:write`),
holding ciphertext only under unguessable ids, uploaded through a presigned URL the backend issues after checking size
and digest. `concepts.md` §9's rule stands: an Oxy Cloud URL is never what makes media private; the key inside the
message is. Question 10 picks the store.

### 7.6 Search

On the device only (`concepts.md` §11): the engine keeps an inverted index of decrypted text per account, persisted
encrypted (page-encrypted SQLite FTS5 on native; the engine's own encrypted index in IndexedDB on the web). A new
device builds it while the history log imports. Nothing is sent to Mention, Oxy search or any embedding service.

### 7.7 Multi-account

One engine per signed-in account (Oxy's multi-principal device model), each with its own instance per app, its own
`SecretVault` namespace, its own ACI and PIN. Switching accounts stops the engine and drops its views from memory;
notifications carry the account and open the right one. Signing out of an account runs `reset()` for that account
only while its token still works (the rule of `the-allo-platform.md`).

### 7.8 Supervision (oxy safety)

The messaging authority of `threat-model.md` §8 is unchanged and applies to every device of every app. Today opaque
backups and transfers are refused to supervised accounts; the history log is equally opaque, so the same refusal
applies unless the owner decides otherwise (question 10).

## 8. Phases

Estimates are person-weeks for one engineer who knows the area; calendar assumes two people in parallel.

| Phase | Deliverables | Verification | Estimate |
| --- | --- | --- | --- |
| 0. Decide and spike | Owner answers (10); OpenMLS vs mls-rs on a mid-range Android and in Chrome/Safari (size, speed, memory) against the 2.3 budgets; Juicebox client on Android/WASM, realm software requirements, HSM realm maturity; a ts-mls ↔ OpenMLS interop test | A written measurement in `spikes/engine/RESULTS.md`; the interop test green | 3–4 |
| 1. Engine | `packages/engine` (Rust): MLS wrapper with the §11 invariants as types, signing and chain, HPKE, at-rest, archive, sans-I/O sync/outbox/electors; the conformance suite run against `@allo/core`'s fake server and against the real backend in CI; RFC 9420 test vectors; fuzzing of every decoder | The ported `join`, `phase3` and e2e scenarios pass on both engines and across them; `cargo fuzz` corpus in CI | 10–14 |
| 2. Bloom plumbing | Native module with prebuilt `.so`/`.wasm`, async externs, `SecretVault` on Android, web and iOS, signed `SocketIOClient` handshake, Play Integrity for app assertions; AlloSDK's `AlloEngine` module | Bloom conformance tests; APK purity allowlist entry; a vault test proving no secret in `localStorage` or Android backup | 4–6 |
| 3. Identity and vault | ACI, the new chain (B1, B2), approval by ACI, reset, contacts' change notices; realms R1–R3 deployed with oxy-infra; PIN screens in AlloSDK; history log (server + engine) replacing the phrase backup (B3, B4) | Real-database tests for every new route; a recovery drill: wipe every device, restore from PIN on another app, history back; guess-limit test burns a share | 6–8 |
| 4. Allo's Bloom app messaging | The app of `bloom-migration.md` phases 1–2 on the engine: list, thread, composer, media, receipts, typing, devices, PIN, history progress; app assertion (B6) | Side-by-side with the Expo screens where they exist; `bloom check`, `bloom test`; the acceptance tests of `roadmap.md` re-run on the new stack | 8–10 |
| 5. Mention as a device | Engine in Mention (Android, web through the `allo.you` iframe), in-place send, recent chats, Messages inbox, `notify` rule | Send from Mention web, receive on Allo Android, reply from Mention Android, switch off the first device, keep working (`roadmap.md` phase 4's proof) | 4–6 |
| 6. Secret chats | 5 in full | Export of an account with a secret chat contains none of it; a third instance cannot join; timers delete on both ends; `FLAG_SECURE` on Android | 3–4 |
| 7. Push previews | Android background decrypt, iOS NSE, web push generic | No content in any server log or push payload (existing test extended); preview off by default for secret chats | 3–4 |
| 8. Hardening and audit | **External security review** of the engine, the vault deployment, the web isolation and the backend's new routes; fixes; CSP and Trusted Types on every origin hosting an engine; threat model and `encryption.mdx` rewritten from the code | Audit report with every high and medium finding fixed or accepted in writing by the owner before launch | 4–6 calendar for the audit, 2–4 for fixes |

Total about 45–65 person-weeks: **6–9 months with two people**, the audit included. Phases 1 and 2 run in parallel;
4 can start on `@allo/core` through a web bridge (option C of `bloom-migration.md`) while 1 finishes, if the owner
wants the web app earlier.

## 9. Risks

| Risk | Effect | Mitigation |
| --- | --- | --- |
| All realms operated by Oxy (X's criticism) | "We cannot open it" is not fully true | Two hardware realms from launch; an independent R3 operator as a goal; honest product text |
| Juicebox's HSM realm not production-ready | The hardware guarantee slips | Phase 0 checks it; Nitro-attested realm as the alternative for R2/R3 |
| PIN too weak or reused | Guessable within 10 tries | 6-digit minimum, blocklist of common PINs (123456, birthdays), passphrase option |
| Fake ACI or forged reset by a compromised server | Silent reader added for one contact | Per-contact pinning and change notices; key transparency next |
| Web origin script compromise | That device's keys | Engine in an isolated `allo.you` worker/iframe, CSP, Trusted Types; stated as not fully defended |
| WASM or `.so` over budget | Slow first open, APK size | Measured in phase 0; mls-rs fallback; lazy loading of the engine only when chat opens |
| iOS NSE memory | No previews on iOS | Previews optional; generic text fallback |
| Cross-implementation MLS bugs during the overlap | Refused commits, closed conversations | Interop test in CI from phase 0; the old app retired at the cutover, so the overlap is short |
| Bloom native-module work blocks the app | Delay | Bloom changes are their own commits in Bloom, scheduled in phase 2 first |
| Backup removes forward secrecy for history | PIN + account reads everything backed up | The owner's accepted trade-off; secret chats; optional per-chat exclusion |
| Lawful access requests | Pressure on realm operators | The data map in the threat model; an independent R3 helps |

## 10. Questions for the owner

1. **Engine**: OpenMLS (recommended) with mls-rs as fallback — approved? And the Rust engine in this repo
   (`packages/engine`) as the one implementation for every app?
2. **Vault**: the Juicebox protocol with three realms, threshold two, two hardware-backed — approved? Is an independent
   operator for the third realm wanted, and who (a partner, a foundation)?
3. **PIN**: 6 digits minimum and 10 tries (recommended), or X's 4 digits?
4. **Breaking changes B1–B6** (7.2): approve each; the old Expo app stops at the cutover.
5. **Old data**: drop the internal testers' history and re-enrol everyone at the cutover (recommended), or move it once
   with a transfer reader?
6. **Secret chats**: only in Allo's Android and iOS app (recommended), or also web and Mention? Groups later or never?
7. **Mention**: a full Messages inbox, or only send plus recent chats at first? Calls only in Allo (recommended)?
8. **Devices list**: may contacts see which app a person's device is ("on Mention"), or only the person (recommended)?
9. **History log**: on for everybody by default (recommended, like X); a per-conversation "keep out of backup"?
10. **Supervised accounts**: no vault and no history log (as today with backups), or a vault the guardian cannot open?
11. **First-party device list**: an Allo-side constant now (recommended) and a field in Oxy's application registry
    later (a contract change between products)?
12. **Media store**: an Allo S3 bucket or Oxy Files application-owned files?
13. **Web for Mention**: the `allo.you` iframe isolation (recommended), or Mention's origin holding keys itself?

## 11. What this amends once accepted

- `docs/platform/concepts.md` §2–3 (AppSpace and ConversationBinding apply to third parties only), §6 (no bootstrap),
  §7 (history log replaces the phrase backup).
- `docs/platform/threat-model.md` §2 and §4 (the ACI, the vault actors, the reset), §6 (backup trade-off).
- `docs/platform/crypto.md` §6 (chain root), §15 (replaced), new sections for the ACI, the vault, the history log and
  secret chats — written from the code when built, as that page requires.
- `docs/bloom-migration.md` questions 1–3 (answered by this plan if the owner accepts it).
- `docs/agent-rules/the-allo-platform.md` (enrollment, reclaim and backup paragraphs) when the Bloom app replaces the
  Expo one.

## 12. Decision log

### 2026-12-10: the owner's decisions

- Like X Chat. **OpenMLS** is the one engine, in Rust, for every app (question 1).
- **PIN backup, Juicebox-style**: three realms, two needed. Proposal: two AWS Nitro-enclave realms in different
  regions and one on Cloudflare; an independent operator later (question 2).
- **PIN**: 6 digits, 10 tries (question 3).
- **Old data**: the internal testers' history (about 150 events) is deleted at the switch, not moved (question 5).
- **Mention**: a full inbox (send, recent chats, messages) as its own Allo device; **calls only in Allo** (question 7).
- **Secret chats**: only in Allo's mobile app (question 6).
- Clean cut from the old Expo frontend.
- Still open: B1–B6 (each), questions 8–13.

### 2026-12-11: phase 0 (verification)

**Juicebox (3.3).** Checked against its repositories and registries:

| Piece | Found | Consequence |
| --- | --- | --- |
| `juicebox-sdk` (MIT) | Tag 0.3.7 (2026-08-01), only Android crash fixes since 2025; bindings Kotlin/JNI (Maven, `.aar` 12 MB, arm64 `.so` 10.5 MB), Swift over C (CocoaPod stale at 0.3.2), WASM (npm); custom realm lists supported; PIN hashing Argon2id m=16 MiB, t=32 | Usable, but unmaintained (Juicebox Systems shut down in 2024) and far over our size budget as a separate library. **We take its MIT protocol crates into `allo-engine`** (sans-I/O, one `.so`), not its binaries |
| Software realm (Go, **AGPL-3.0**) | Last commit 2024-08-14; DynamoDB/Bigtable/Mongo | Not run |
| HSM realm (Rust, **AGPL-3.0**) | Last commit 2024-08-15; maintainer: "no active work" (2025-12-25); needs at least 5 Entrust nShield Solo XC with CodeSafe, a key ceremony, GCP Bigtable and Pub/Sub; no Nitro, SGX or Cloudflare variant exists anywhere | **Not production-ready for us**: the fallback applies |
| Audit | No public audit of the protocol, SDK or realms | Phase 8 covers the realms we run |
| X's deployment | All realms X's; timing suggests software HSMs (Matthew Green, 2025-06) | Our product text names who runs each realm |

**Plan adjusted (fallback: Nitro enclaves).** The protocol stays Juicebox's; the realms are ours, one Rust realm on
the SDK's MIT crates, built for **R1 and R2 in AWS Nitro Enclaves** (two new AWS accounts, eu-west-1 and
eu-central-1, three enclaves each holding the records' Merkle root in memory against rollback) and **R3 as a
Cloudflare Worker** (software; platform and operator diversity). Threshold 2 of 3, so every recovery includes a Nitro
realm. Design, sizing, cost and the owner's list: [`docs/platform/vault-realms.md`](../platform/vault-realms.md);
drafts: `infra/vault-realms/` (nothing created).

**OpenMLS ↔ `@allo/core` interop (2.4).** `packages/engine/interop/interop.test.ts` runs OpenMLS (0.9.2, as the web
runs it: wasm) and ts-mls 1.6.4 (`@allo/core`'s `CryptoEngine`) in the same groups, in CI (`.github/workflows/engine.yml`).
Green, both directions: Welcome joins (the KeyPackageRef each side computes is the same bytes), application messages,
add and remove commits, a removed member's `removedSelf`, epoch gating (each holds the other's future-epoch message),
a restored OpenMLS state, and **an existing ts-mls group of three accounts continuing on OpenMLS**: a new OpenMLS device
added by a ts-mls commit, then commits and messages crossing every way, until the ts-mls device leaves.

One gap: **ts-mls 1.6.4 writes the GroupInfo `external_pub` extension as the bare 32-byte key**; RFC 9420 §12.4.3.2
makes it `HPKEPublicKey<V>` (length + key, 33 bytes), as OpenMLS writes it and ts-mls 2.0.0 (2026-11-30) now does.
Neither engine reads the other's GroupInfo, so **external joins and resyncs cannot cross engines** while `@allo/core`
pins 1.6.4 (a known-gap test pins it and fails the day the encodings agree). With the clean cut decided above
(testers' history deleted, everyone re-enrols at the switch) production never needs a cross-engine external join, so
2.4's "a Bloom device joins each existing conversation by its own external commit" is **dropped**: there are no
existing conversations to join. Moving `@allo/core` to ts-mls 2.x would close it for the conformance suite; that touches
MLS in the shipped SDK, so it waits for the owner (not done).

**Web (2.3).** `allo_engine_bg.wasm` (OpenMLS + RustCrypto provider, `opt-level = "z"`, LTO): **1.58 MB, 502 KB
gzip** (budget 1.2 MB gzip; 503 KB on CI's Linux build). Same scenario, same machine (M-series Mac), wasm against ts-mls:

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

- **`allo-engine`** (`packages/engine`, Rust, OpenMLS 0.9.2): identity (the instance's Ed25519 key, given or new), key
  packages, create group, commit (add/remove) with pending/merge/clear, Welcome join, external join and resync,
  encrypt, process with epoch gating and admission, members, state export/import; invariants 1, 2, 5, 6 and 7 as
  code. Tests: `cargo test` (9 scenarios) and the interop suite (8, against `@allo/core`).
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
- Next in phase 1: the conformance suite against `@allo/core`'s fake server and the real backend, RFC 9420 test vectors,
  `cargo fuzz` over every decoder, the sans-I/O sync/outbox/electors, and the engine's encrypted store over `SecretVault`.
