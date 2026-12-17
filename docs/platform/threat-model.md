# Allo Platform threat model

Scope: Allo's chats and private channels as they run today: MLS groups of the Rust engine (`allo-engine`), driven by
AlloSDK's `AlloChat` in Allo's app and in Mention, relayed by the Allo backend, with each account's devices published
in a Key Transparency log. Standard channels are public and out of the end-to-end scope (section 5). Everything marked
"not built" is a design commitment for a later phase, not a property of the tree.

Related: [ADR 0003](../adr/0003-e2e-every-app-key-transparency.md) (§3 and §9 are the model, its decision log the newest
truth), [ADR 0004](../adr/0004-channels.md), [ADR 0005](../adr/0005-encrypted-attachments.md),
[`encryption.mdx`](../encryption.mdx), [`the-allo-platform.md`](../agent-rules/the-allo-platform.md).

## 1. Assets

| Asset | Where it lives | Who may see it |
|---|---|---|
| Message plaintext (text, reactions in private channels) | Only on devices, decrypted from MLS application messages | The verified devices of the conversation's accounts |
| Attachment plaintext | Only on devices; the file key, thumbnail and BlurHash travel inside the MLS message | The same devices |
| MLS group state, key package private parts | Inside the device's sealed engine state | That device |
| Device signing key (Ed25519) | The device's sealed engine state | That device; its public half is in the log |
| Device transfer key (X25519) | The device's sealed engine state | That device; its public half is in the log (for history transfer, not built) |
| Storage key (AES-256-GCM, seals the device's state) | Bloom's `SecretVault`: Keystore, Keychain, or IndexedDB under a non-extractable WebCrypto key; on the web made and opened only in the engine's worker | That device |
| The device's record (its chats, the last 200 messages of each, waiting messages) | Inside the sealed state | That device |
| The log's keys (`ALLO_KT_VRF_KEY`, `ALLO_KT_SIGNING_KEY`) | SSM SecureStrings, created once by the deploy, never rotated | The backend task |
| Device lists (id, app, platform, public keys, state) | `client_instances`, `device_directory_updates` and the log | Public by design: any signed-in Oxy account can look another up (`/v1/kt/lookup/:accountId`) |
| Membership metadata | Backend Postgres, in the clear | Backend, and members through the API |
| Delivery metadata | Backend Postgres and Socket.IO rooms | Backend |
| Push tokens | `client_instances` (a protected column) | Backend |

The backend holds ciphertext, sizes, timestamps, identifiers and public keys. It holds no key that opens any
conversation or attachment.

## 2. Actors

| Actor | Capability assumed |
|---|---|
| Curious or compromised Allo backend | Reads every table; can drop, delay, reorder or replay events; can forge control events and API responses; holds the log's signing keys, so it can publish epochs. |
| A thief of an Oxy session (no device) | Can do anything the session can: register a new device for the account, list and remove its devices, read the public device lists. Cannot act as an existing device. |
| A client claiming to be a first-party app it is not | On Android registration has no attestation (B6): with the person's session it can register a device labelled as Allo or Mention. |
| Oxy fully compromised (sessions and app assertions) | Can mint a session for any account and register a device for it. |
| A thief of an unlocked device | Has whatever the OS releases: that device's keys and the messages it holds. |
| Malicious script on a web origin (allo.you, mention.org) | Runs with the page's authority: can use that origin's device keys while it runs (through the engine's worker, and through the vault: IndexedDB and the wrapping key are the origin's) and read what the page shows; cannot export the non-extractable wrapping key, cannot read the engine's memory (a worker of its own) and cannot have the state sealed under a key it chose. |
| Malicious member | Is a legitimate member: reads everything sent to the group and can leak it. |
| Network attacker | Sees and alters traffic outside TLS, or terminates TLS at a compromised edge. |

## 3. What MLS gives

- Confidentiality of application messages to the group's leaves at the sending epoch. The server relays opaque
  `PrivateMessage` bytes, padded to 256-byte multiples.
- Forward secrecy and post-compromise security at the granularity of epochs: every add, remove and update is a commit
  that rotates the group secret. A device removed by a commit holds nothing for the next epoch.
- Member authentication: every leaf carries a basic credential `accountId:deviceId` and its signature key, checked by
  MLS on every handshake message. Binding that key to a real device of a real account is the log's job (section 4).
- Membership agreed in the group. The server cannot author a commit or a Welcome. A device can add itself by an
  external commit built from the GroupInfo the server stores; that commit is signed by the joiner's own key, and every
  member checks it before merging (section 4).

MLS does not give: history for a device that joined later, backup, identity binding to Oxy accounts, push content,
sync, or attachments.

## 4. The root of trust: the Key Transparency log

There is no approval of devices, no first-device bootstrap and no recovery phrase (ADR 0003, B1 to B4). What makes a
device trusted is that the log publishes it.

- **Registration.** An installation registers with `POST /v1/devices`, vouched by the Oxy session and the app (an Oxy
  app assertion on the web, the public client id on Android), and is active at once. The same transaction queues it
  for the log; the next epoch publishes it.
- **The log.** `allo-kt` (Meta's `akd`) keeps each account's device list as a versioned value; every epoch's root is
  signed by Allo's log key. The engine trusts only Allo's log, its public keys compiled in (`kt-log.json`, from the
  `kt-public-keys` workflow), moves to a newer epoch only through an append-only proof, refuses a split view, accepts a
  device list only from a lookup proof at an epoch it trusts, never rolls one back, and checks its own account's history
  at every start and epoch (`tests/kt.rs`, `the_log_cannot_be_swapped_or_rolled_back`).
- **Admission.** A device seals only to devices its verified lists hold, and every member admits a joiner only if the
  joiner's verified list holds it (`a_new_device_joins_by_external_commit_only_once_the_log_lists_it`). A group's
  context names the accounts it admits, so even a device the log lists is refused in a conversation that does not name
  its account (`a_third_accounts_device_never_joins_a_direct_conversation_even_with_the_log_listing_it`, engine rule 7).
- **Request signing.** Every route that acts as a device carries an Ed25519 signature over the method, path,
  timestamp and body digest; the socket handshake carries the same. A session alone cannot act as an existing device.
- **Removal is the recovery.** `DELETE /v1/devices/:id`, from any of the person's devices or from the Oxy session alone
  when every device is lost, revokes the device: the log records it, each of its conversations gets `instance_revoked`
  with the first epoch that can lack it, and the conversation's elector commits the MLS Remove once its verified list
  lacks the device (`revoke.rs`: `a_removed_device_is_removed_from_the_group_by_its_elector_and_reads_nothing_after`). Until that Remove lands the
  revoked device keeps the current epoch's keys; the server no longer delivers to it.

**What this protects, and what it does not.** The protection is that nobody can add a reader without publishing a
device in the log, not that nobody can add one (ADR 0003 §9):

- A thief of an Oxy session can register a device and read **new** messages sent to the account from then on. It
  reads nothing from before: no history reaches a new device. The device appears in the account's Settings → Devices,
  where any of the person's devices removes it.
- A client that claims to be Allo or Mention on Android gets exactly what a session thief gets.
- A compromised backend can publish a device for any account. Publishing it is visible in the log. Hiding it from the
  account while showing it to contacts needs a split view of the log.
- A fully compromised Oxy can register a device for any account, the same way, and the same remedy applies.

**What "visible" means today.** The defences ADR 0003 §3.2 builds on top of publication are not built: a device does
not check its own account's history proof (self-monitoring), does not verify an audit proof between epochs, does not
gossip roots with other members, the signed roots are not mirrored publicly, and there is no contact verification
code. Settings → Devices lists what the server says (`GET /v1/devices`), not a verified list. So today a device the
backend publishes for an account is in the log but nothing on the account's own devices raises it, and a backend that
shows the account one list and its contacts another would not be caught. Nothing about devices is ever said in the
chats (the owner's call, 2026-12-14); the devices list is the only place a person sees them.

## 5. What the server can still see

- Who talks to whom: conversation membership, roles, which accounts share which conversations, and where a DM landed
  (chats or Requests).
- When and how much: event timestamps, sequence numbers, ciphertext sizes in 256-byte steps, epochs, per-device
  delivery and ack times.
- Every account's devices: app, platform, name, public keys, when each registered, was last seen and was revoked. The
  log makes the device lists readable to every signed-in account on purpose.
- The latest GroupInfo of every conversation: group id, epoch, tree and every leaf's credential and public keys.
  Nothing secret, nothing it does not already hold; reading it takes a joined member row.
- DM pairing: `dm_key` is `dm:<accountA>:<accountB>` in the clear, so one DM per pair is enforced.
- Pending chats: that one account tried to write to another before the second had a device, and when. Never the text.
- Attachments: Oxy files sees that an account uploaded a private, encrypted file of a size at a time, and who
  downloaded it. Not what it is, its name, or which conversation it belongs to.
- Push tokens, and which device is on which platform and app.
- Channels (ADR 0004): a **standard** channel is public and not end to end: the server holds its name, description,
  posts, which operator wrote each post, reactions with who made them, and who follows and muted it; the web serves all
  but the writer, the reactors and the followers. A **private** channel is a `channel` conversation: on top of a
  group's metadata the server knows its handle and name, its admins, the follow requests and their approvals. Its posts
  and reactions are end to end. Every member sees every other member's account in the MLS tree.
- Presence, calls and status updates (ADR 0002) have server routes but no client today; if a client uses them, the
  server sees who is online and whom each socket watches, call metadata (who, when, how long, relayed or not), and each
  status's audience and viewers, as ADR 0002 sets out.

This metadata is the price of a server-relayed design and is not hidden from the operator.

## 6. What is NOT defended

- **A device added by someone who holds the account's Oxy session, or by a compromised Oxy or backend**, for the new
  messages it receives until it is removed. Section 4 says how visible that is today.
- **A compromised endpoint.** Root, malware, a screen reader or a screenshot reads plaintext after decryption.
  Encryption is end to end, not end to eye.
- **Malicious JavaScript on a web origin.** It can use the origin's device keys while it runs and read what the page
  draws. Non-extractable keys stop export only. A strict Content Security Policy and Trusted Types on every page of the
  origin are the defence ADR 0003 §5.3 asks for; Allo's `bloom.json` declares none for allo.you yet.
- **Losing every device.** History is gone: it comes only from the account's other devices (ADR 0003 §4), and no
  backup exists (§4.3, planned). The account itself is not lost: signing in on a new device registers it, and the old
  devices are removed from the Oxy session.
- **Metadata and traffic analysis.** Section 5 in full; no cover traffic.
- **A malicious member.** MLS authenticates members; it does not stop one from leaking.
- **Denial of service by the backend.** It can refuse to relay, drop deliveries or lie about membership; clients
  refuse to send in a state they cannot account for, but cannot force delivery.
- **Identity at the human level.** The log proves a device belongs to an Oxy account id. That the account is the person
  the user thinks it is remains Oxy's and the user's problem; the contact verification code is not built.

## 7. Acceptance tests

| Property | How the design meets it | Evidence |
|---|---|---|
| The backend stores no plaintext of a chat | Events are MLS ciphertext or server-authored control JSON with ids only; attachments are sealed before upload | backend `noPlaintextPaths.test.ts` (no route reads a plaintext-shaped field); engine `tests/file.rs` |
| Push and logs carry no content | A chat's push is "New message" with two ids; the logger redacts ids and tokens | backend `deliveryWorker.realdb.test.ts`, `logger.test.ts` |
| The server cannot add a reader without publishing it | Devices seal only to log-verified devices and admit only log-verified joiners | engine `messaging.rs`: `a_direct_conversation_reaches_every_verified_device_and_nothing_else`, `a_new_device_joins_by_external_commit_only_once_the_log_lists_it` |
| The log cannot be swapped, forked or rolled back | Allo's log keys are compiled in; a newer epoch only through an append-only proof; two roots for one epoch refused; lists are never rolled back | engine `messaging.rs`: `the_log_cannot_be_swapped_or_rolled_back`; `kt.rs`; `kt/tests/directory.rs`; backend `kt.realdb.test.ts` |
| A device of a third account never joins a 1:1 conversation | Engine rule 7 | engine `ghost.rs` |
| Removing a device cuts its future access | Revocation in the log, `instance_revoked` with `ktEpoch`, the elector's Remove | engine `revoke.rs`; backend `devices.realdb.test.ts`; AlloSDK `AlloDevices.test.bloom` |
| One installation is one device | Registration is idempotent; a lost state registers with `replaces` | backend `devices.realdb.test.ts`; AlloSDK `AlloChat.test.bloom` |
| A new device joins with no other device online | It joins by external commit from the stored GroupInfo | engine `messaging.rs`; backend `groupInfo.realdb.test.ts` |
| A new device's own account notices it | Self-monitoring of the history proof | not built |
| A split view of the log is noticed | Gossip of roots and a public mirror | not built |

## 8. Supervised accounts and live messaging authority

Oxy owns supervision, guardian consent, approved contacts, blocks and session revocation. Allo declares the reviewed
messaging action on its device-signed routes and passes the original bearer to Oxy's `messageAccessBatch`; it never
substitutes an account id for a human proof. Background delivery uses `deliveryAccessBatch` with the persisted sender
and participants; socket delivery also verifies every recipient's original bearer with `messagingSessions`. A handshake
is not a reusable authorization lease. Authority failures withhold data (`messagingPolicy.ts`, `recipientAuthority.ts`,
`supervisedMessaging.realdb.test.ts`).

Requests are bounded by the contract's resource, participant-slot and byte limits, and recipients are checked in
batches. Conversation writes compare the authorized participant set again under the conversation lock. The full
historical membership set includes removed senders: approving the remaining members does not authorize ciphertext from
a removed, unapproved sender. A denied historical participant withholds the entire conversation; Allo does not filter
individual MLS commits or advance a conversation's sequence past denied ciphertext.

A delivery the live decision refuses when the device syncs is held, not skipped: `GET /v1/sync` moves it out of the
device's stream into `instance_held_deliveries` before it names a cursor past it, together with whatever follows it in
that conversation, and on each later sync asks again. Once allowed, the held deliveries go back into the stream as new
rows after the device's cursor, in their order, followed by anything that arrived in that conversation meanwhile. So
the device acks its cursor without losing a message, reads each delivery once and follows every commit in order; a
refusal that never lifts is never delivered and ends with the delivery's 30-day deadline; one held conversation never
stalls the others (`syncHeld.realdb.test.ts`, `supervisedCache.realdb.test.ts`).

The retired app hid cached conversations while authority was unknown or denied; AlloSDK's screens have no such
presentation gate yet, so a supervised account's device shows what it already decrypted. No central policy request
contains message plaintext or attachment keys.

Deployment requires the reviewed Allo Oxy application capabilities `safety:messaging:v1`,
`safety:messaging-delivery:v1` and the service scope `safety:decide`; missing authority fails closed.
