# Allo Platform threat model

Scope: native Allo conversations on the v1 platform (MLS groups relayed by
the Allo backend). External-network connectors are out of scope here; their
trust boundary is stated in `concepts.md`. Everything marked "not built" is
a design commitment for a later phase, not a property of the current tree.

Related: `docs/adr/0001-clean-break-platform.md`, `concepts.md`, `api-v1.md`,
`crypto.md` (MLS details, written after the spike), `roadmap.md`.

## 1. Assets

| Asset | Where it lives | Who may see it |
|---|---|---|
| Message plaintext (text, edits, deletions, reactions, read receipts, group names) | Only inside client instances, decrypted from MLS application messages | Members' active instances |
| Media plaintext | Only inside client instances; a per-file random key and nonce travel inside the E2EE `media` message | Members' active instances |
| MLS group state and epoch secrets | Each instance's local encrypted storage | The instance that holds it |
| Instance signing key (Ed25519) | The platform secret store of one instance (SecureStore on native, IndexedDB-wrapped on web) | That instance only |
| Local storage key (AES-256-GCM at rest) | Same secret store | That instance only |
| Key package private parts | Instance local storage | That instance only |
| Transfer private key (X25519) | The same secret store; the public half is registered with the instance and published | That instance only; a donor seals an archive key to the public half |
| Archive key (a fresh random 32-byte key per history offer) | The donor's memory for the length of the offer; on the server only HPKE-sealed to the recipient's transfer key | The donor and the one recipient |
| Backup key (derived from the recovery phrase) | The secret store of every instance that enabled or restored the backup; on the server only as a key check (an HMAC of a fixed string) | Those instances, and whoever holds the phrase |
| Recovery phrase (12 BIP39 words) | The user, and nowhere else: returned once by `enable()`, never persisted or logged by the SDK, and specified never to be persisted by the app | The user |
| History archive plaintext (decrypted timelines, conversation metadata, media keys) | Only on a device, before encryption and after decryption; on the server as chunked AES-256-GCM ciphertext under the archive or backup key | The account's own instances that produced or opened it |
| Membership metadata (which accounts and instances are in which conversation, roles, epochs) | Backend Postgres, in the clear | Backend, and members through the API |
| Delivery and presence metadata (who sent an event, when, to which instances, online state, typing activity) | Backend Postgres and Socket.IO rooms | Backend; presence and typing are relayed to members |
| Push tokens | `client_instances` row | Backend |

The backend holds ciphertext, sizes, timestamps, identifiers and public keys.
It holds no key that opens any ciphertext: the sealed archive key opens only
with a recipient's transfer private key, and the backup key check is an HMAC
that verifies a key without containing it.

## 2. Actors

| Actor | Capability assumed |
|---|---|
| Curious or compromised Allo backend | Reads every table and blob; can drop, delay, reorder or replay events; can forge control events and API responses. |
| Attacker with a stolen Oxy token | Can call the Oxy-only routes as the account: list instances, register a new (pending) instance. Cannot sign as an existing instance, and so cannot read the backup record or a history offer, both instance-signed routes. |
| Attacker with the recovery phrase | Holds what derives the backup key. Alone it opens nothing: the backup is fetched by an instance-signed route, so the attacker also needs an active instance of the account (an Oxy session and either an approval or the bootstrap window). With both, reads the whole archived history. |
| Attacker with a stolen device or a copy of its storage | Has whatever the OS credential and secret store released. |
| Malicious other member | Is a legitimate MLS member: reads everything sent to the group, can add or remove per the server's authorization rules, can leak content. |
| Our own delivery service acting as a malicious homeserver equivalent | Same as the compromised backend, specifically: tries to insert a member or an instance into a group. |
| Network attacker | Sees and alters traffic between client and backend outside TLS, or terminates TLS at a compromised edge. |
| Malicious JavaScript on the web origin | Runs with the page's authority on `allo.you`: reads IndexedDB, calls WebCrypto with the page's keys, reads decrypted DOM. |

## 3. What MLS gives

- Confidentiality of application messages to the group's members at the
  sending epoch. The server relays opaque `PrivateMessage` bytes.
- Forward secrecy and post-compromise security at the granularity of epochs:
  a commit rotates the group secret, and every add, remove and update is a
  commit. An attacker who obtains an instance's state at epoch N cannot read
  earlier epochs it never held, and loses access after the next commit that
  removes the instance or updates its leaf.
- Member authentication: every leaf carries a credential. In this design the
  credential is a basic credential naming `${accountId}:${instanceId}`, and
  the leaf's signature key is checked by MLS on every handshake message.
  Binding that credential to a real Allo instance is the job of the instance
  model below, not of MLS alone.
- Group membership is agreed by the members, in the group. The server cannot
  add a leaf: an add is a commit plus a welcome authored by an existing
  member's instance, and a leaf that was never welcomed holds no secrets. A
  leaf can also add itself, by an external commit built from the GroupInfo
  the server stores with every commit (`crypto.md` section 5); the server
  cannot author one of those either, because it is signed by the joiner's own
  key over a credential every member verifies before the library sees the
  commit, and a leaf the members refused holds nothing.

MLS does not give: history for instances that joined later, backup, push
content, identity binding to Oxy accounts, sync, or media.

## 4. What the instance model gives

- **Request signing bound to instance keys.** Every route that touches a
  conversation, a key package, sync or a blob carries `X-Allo-Instance`,
  `X-Allo-Timestamp` and an Ed25519 `X-Allo-Signature` over the method, path,
  timestamp and body hash. The server verifies against the instance's stored
  public key, rejects clock skew over five minutes, revoked or unknown
  instances, and instances not owned by the token's account. The Socket.IO
  handshake carries the same three fields. An Oxy token without the
  instance's private key can do nothing inside a conversation.
- **Enrollment approval by an existing instance.** A second and later
  installation registers as `pending` with a one-time challenge and becomes
  `active` only when an already active instance signs
  `accountId, newInstanceId, newSigningPublicKey, challenge`. The approving
  instance's id and signature are stored on the new instance and returned to
  other accounts by `GET /v1/accounts/:accountId/instances`, so a member
  adding somebody's instances can check the chain rather than trust the
  server's list.
- **TOFU bootstrap of the first instance, and its weakness.** When an account
  has zero active instances, registration is `active` immediately. That is
  trust on first use: whoever holds a valid Oxy token at that moment and has
  no competing active instance becomes the root of the account's approval
  chain. The window is exactly "no active instance exists", which includes a
  user who revoked or lost every device. The mitigation in this design is
  visibility (other members see an unapproved root instance in the chain and
  the account owner sees it in the devices screen); a self-custodied recovery
  mechanism that can approve instead is designed and not built. The Phase 3
  recovery phrase unlocks the backup and approves nothing.
- **Admission of a self-joining instance.** A stored GroupInfo lets anybody
  who can read it build an external commit; who gets in is decided by the
  members, not by the GroupInfo. Every member checks the joiner's leaf
  against the account's verified approval chain — the credential
  `accountId:instanceId` must name an instance in that chain carrying exactly
  the leaf's signing key — and refuses a key or an instance id already active
  in the tree unless the same commit removes it (a resync of the device's own
  leaf). A commit that fails is dropped and the member's state is untouched,
  so a forged joiner changes nothing and reads nothing. The server's gate
  (a `joined` member row, a request signed by an instance of that account,
  the added leaf being exactly the sender) keeps strangers from reading the
  GroupInfo at all; the chain check is what keeps them out of the group.
- **Revocation, and the Oxy session's door into it.** Any active instance of
  the account, or the instance itself, can revoke an instance. The server
  marks it revoked, refuses its signature from then on, disconnects its
  sockets, marks its leaves removed pending, and appends an
  `instance_revoked` control event. An active leaf commits a
  Remove, after which the revoked instance holds no secret for the next epoch.
  Between revocation and that commit the revoked instance can still decrypt
  events of the current epoch it receives by other means; it no longer
  receives them from the server.

  `DELETE /v1/instances/:id` adds ONE more caller: the account's Oxy session,
  with no instance signature. This is a deliberate widening, taken because the
  alternative is worse. An account whose last ACTIVE instance is gone — a
  browser whose site data was cleared, a phone that was lost, a key that did
  not survive — has no signing key left to authorise anything with, so a newly
  enrolled device waits on an approval that can never come and the ACCOUNT is
  finished. No messenger may do that to somebody, and none does: WhatsApp and
  Signal both let the account's own credential re-register a device and sign
  the others out.

  What it costs, stated plainly: **a stolen Oxy token can take the account
  over going forward.** It can revoke every device and enrol itself into the
  empty account, which the TOFU bootstrap above then makes active. What it
  CANNOT do is read what came before — history is end-to-end encrypted and
  reaches a new device only by an approved transfer or the recovery phrase,
  neither of which a token grants — and it cannot do it quietly: every device
  it removes hears `instance.revoked`, lands on "this device was removed", and
  every other member of every conversation sees the account's instance list
  change. It is the same shape as a SIM swap against WhatsApp, with the same
  answer: the account is recoverable, the past is not readable, and the theft
  is loud. `client.reclaimAccount()` is the legitimate use, offered on the
  pending-approval screen behind a confirmation that says what is lost.
- **History only from a verified instance of the same account.** A new
  instance receives an offer's archive key sealed to its own transfer key,
  and its SDK accepts an offer only after it has verified, from the listing
  and never from the server's word, that the donor is an active instance of
  this account whose approval chain checks out and whose published key signed
  the manifest; the server checks the signature too, so a forged offer never
  reaches an inbox. A backup is restored only after the phrase's derived key
  passes the key check and the writing instance's signature verifies the same
  way. Neither path carries MLS state: the archive holds decrypted messages
  and media keys, and a new leaf still joins from its Welcome
  (`crypto.md` sections 12 to 15).

## 5. What the server can still see

- Who talks to whom: conversation membership, roles, and which accounts share
  which conversations.
- When and how much: event timestamps, sequence numbers, ciphertext sizes,
  epochs, per-instance delivery and ack times.
- The membership graph across all users and its evolution over time.
- Blob sizes, upload times, uploader instance, and which events reference
  which blobs (declared by the sender for garbage collection).
- Presence: which accounts have a device beating right now, when each was last
  connected (to the minute, in `account_presence`), and which accounts each
  socket asked to WATCH — that last one is a screen's contents, and is new with
  ADR 0002. The rules in `presence.ts` bound what other USERS see; they bound
  nothing about the operator, who computes all of it.
- Calls: that one happened, between which accounts and devices, when it was
  answered, how long it lasted, how it ended, and whether it was relayed. Not
  the offer, the candidates, the addresses or the keys — those are encrypted
  messages it relays. This is a call-metadata table, it is subpoenable, and it
  is the price of a server that can ring a phone at all. What a person SEES
  afterwards is not this: the call log is an encrypted message in their
  conversation.
- Status updates: that one exists, who wrote it, WHICH DEVICES it was sealed
  to — the audience, which the server necessarily learns in order to deliver,
  as WhatsApp's and Signal's do — its size, its deadline, which blobs it names,
  and who viewed it. Not the words, the picture, or the key: the body is
  AES-256-GCM under a key that reaches each device HPKE-sealed to its transfer
  key. A viewer whose receipts are off is counted and not named, and the author
  cannot tell a missing name from somebody who did not look.
- The existence and timing of typing traffic; typing payloads themselves are
  MLS application messages the server cannot read and does not store.
- Push tokens and which instance is on which platform and app.
- The latest GroupInfo of every conversation: the group id, epoch, transcript
  and tree hashes, `external_pub`, and every leaf's credential
  (`accountId:instanceId`), signature and HPKE public keys, capabilities and
  lifetime. Nothing in it is new to the server — it already holds every
  leaf's account and instance in `conversation_leaves` and every signature
  key from the key packages it serves — and nothing in it is secret;
  `external_pub` is a public key and the confirmation tag a MAC it cannot
  check. To anybody else it would be membership disclosure, which is why
  reading it takes a member row.
- DM pairing: `dm_key` is `${appId}:${accountA}:${accountB}` in the clear so
  DMs are idempotent.
- History offers: that one exists, which instance offered to which and when,
  when it was consumed or expired, the manifest in the clear (its kind, the
  number of conversations and events, the chunk blob ids, the plaintext
  digest and creation time), the chunk sizes (so the approximate size of the
  account's history) and the sealed key, which is opaque. Not the
  conversation ids, members or content, nor any media key.
- Backups: that the account has one, which instance wrote it and when, how
  often it is refreshed (the refresh policy leaks roughly how much the account
  talks: a refresh after every 20 events or 24 hours), the same manifest
  fields and chunk sizes, and the key check, which reveals nothing without
  the key. Whether the phrase was ever typed anywhere, and a wrong phrase
  being refused, are decided on the device and never reach the server.
- Channels (ADR 0004): a **standard** channel is public and NOT end to end:
  the server holds its name, description, posts (text and Oxy Cloud media
  URLs), which operator wrote each post, reactions with who made them, and
  who follows and has muted it; the web serves all but the writer, the
  reactors and the followers. A **private** channel is a `channel`
  conversation: on top of a group's metadata the server knows it is a
  channel, its handle and name, who its admins are (the conversation's
  `admin` rows), the follow requests and their approvals, and that a
  follower's application messages are at most one block (a reaction). Its
  posts and reactions are E2EE. Every member sees every other member's
  account in the MLS tree (`accountId:deviceId` credentials), so a private
  channel's followers are visible to one another.

This metadata is the price of a server-relayed design and is not hidden from
the operator. Group names are not in this list: they are E2EE messages.

## 6. What is NOT defended

- **A compromised endpoint.** Root, malware, a screen reader or a screenshot
  on a member's device reads plaintext after decryption. Encryption is end to
  end, not end to eye.
- **Malicious JavaScript on the web origin.** A script served by `allo.you`
  (supply chain, XSS, a compromised deploy) runs with the page's authority
  and can use the instance key and the storage key. Non-extractable WebCrypto
  keys do not prevent this; they only stop export. CSP and Trusted Types
  narrow the surface (designed, not built).
- **Metadata.** Section 5 in full.
- **Traffic analysis.** Sizes and timing of ciphertext and of socket nudges.
  No padding or cover traffic is planned.
- **Losing every instance and the recovery phrase.** History is
  irrecoverable by design. The server holds chunks encrypted under a key
  derived from the phrase and never had the key; there is no reset that can
  produce plaintext. A backup that was never enabled is the same loss.
- **A stolen recovery phrase together with an active instance.** The phrase
  is the whole secret of the backup; nothing on the server rate-limits or
  notices its use, because the key check is verified on the device. The
  attacker still needs an active instance of the account to fetch the backup,
  which is the enrollment approval or the trust-on-first-use window above.
  The phrase approves nothing and cannot revoke, and `disable()` from any
  active instance deletes the server copy.
- **A compromised donor instance.** The elector offers a new own instance its
  history automatically once it has added it. A malicious own instance (one
  that was approved) can therefore hand a new one a doctored archive; the
  signature proves who wrote it, not that it is true. The reverse, a
  stranger's instance offering, is refused before download.
- **A malicious member.** MLS authenticates members; it does not stop one from
  leaking, screenshotting or running a modified client.
- **Denial of service by the backend.** It can refuse to relay, drop
  deliveries or lie about membership state. Clients detect gaps and epoch
  mismatches and refuse to send in a state they cannot account for; they
  cannot force delivery.
- **Identity at the human level.** The platform proves an instance belongs to
  an Oxy account id. That the account is the person the user thinks it is
  remains Oxy's and the user's problem. Out-of-band fingerprint comparison for
  instances is designed for the devices screen and not built beyond showing
  the challenge fingerprint at approval.

## 7. Residual risks and acceptance tests

Statuses: `met by design` (the design specifies the mechanism; the lead
verifies it in the tree), `open` (not built in this change).

### E2EE (issue section 23)

| Acceptance test | How the design meets it | Status |
|---|---|---|
| Backend DB contains no plaintext for new chats | `conversation_events.payload` is MLS ciphertext or server-authored control JSON that carries ids only; no `text` or preview column exists in the new schema. Names, receipts, reactions are application messages. | met by design |
| Blobs contain no plaintext media | Files are encrypted client-side with a random per-file key before `POST /v1/blobs`; the key travels inside the E2EE `media` message; thumbnails likewise. | met by design |
| Logs and push contain no content | Logger sanitiser redacts ids, tokens, urls; push body is the literal "New message" with `{ conversationId, eventId }`. | met by design |
| A stolen Oxy token cannot decrypt history | Instance-signed routes refuse a token alone; a new instance registered with the token is `pending` until an active instance approves it, and even when active it receives only events from the epoch it is welcomed at. The TOFU window (no active instance) remains the exception and is documented in section 4. | met by design, TOFU exception open |
| Server cannot silently add a reader | Adds are commits plus welcomes signed by a member instance; the server has no key package private part and cannot author a welcome. An external commit from the stored GroupInfo is signed by the joiner's own key over a credential every member verifies against the account's chain before the library sees it, so a joiner the server invents is refused by every member with their state untouched; a substituted tree fails the signed tree hash, and a stale GroupInfo produces a join at a past epoch that every member refuses. It can fabricate membership rows and control events, which clients treat as metadata, never as keys. | met by design and by test (core `join.test.ts` j4; engine mutation tests) |
| Key substitution is detectable or rejected | Instance public keys are stored once; `(account_id, signing_public_key)` is unique; approvals are signed by an existing instance over the new key and the challenge, and the challenge is published once the instance is approved. `@allo/core` verifies the whole chain up to the bootstrap root before it claims a key package, and the approving device and the pending device both display the same challenge fingerprint for an out-of-band comparison. | met by design and by test (core `signing.test.ts`, e2e (i)); the bootstrap instance itself is trust-on-first-use |

### Multi-device (issue section 23)

| Acceptance test | How the design meets it | Status |
|---|---|---|
| Three installations send and receive with the first switched off | Every active instance is its own MLS leaf; the sender's device is not needed for anybody else's delivery. Core test scenario "3 instances / 2 accounts exchange". | met by design |
| Messages sent from one device appear on the user's other devices | The sender's other instances are leaves of the same group and receive the same fan-out. | met by design |
| Revoking an installation cuts future access | Section 4, revocation: signature refused, sockets dropped, Remove commit at the next epoch. | met by design |
| A new installation recovers only the permitted history | It decrypts live traffic from its welcome epoch onward. Old messages reach it only through an offer whose donor it verified as an active, chain-verified instance of the same account with a valid manifest signature, opened with its own transfer key, or through the account's backup with the recovery phrase, refused before download on a wrong phrase or a foreign writer. A pending-approval instance recovers nothing until approved. | met by design and by test (core `phase3.test.ts` t1, t2, b1; backend `history.realdb.test.ts`, `backups.realdb.test.ts`; integration `phase3.realdb.test.ts` in this change) |
| Desktop is first class without a primary phone | Approval can be given by any active instance; `platform` admits `desktop` and `node`; nothing in the API distinguishes a phone. | met by design |
| A new device joins with no other device online | It fetches the GroupInfo the last committer stored and joins by external commit; the members admit it from the chain, not from the server's word. A conversation from before stored GroupInfos still waits for an elector, and the app says so. | met by design and by test (core `join.test.ts` j1, j2, j6, j7; backend `groupInfo.realdb.test.ts`; app `joinNotice.test.tsx`) |
| A device that lost its group state recovers it alone | One resync commit by the same instance replaces its own leaf; membership is unchanged and nothing sent before it becomes readable. Losing the signing key too makes it a new instance. | met by design and by test (core `join.test.ts` j3, j3b) |

## 8. Supervised accounts and live messaging authority

Oxy owns supervision, guardian consent, approved contacts, blocks and session
revocation. Allo declares the reviewed messaging action on its instance-signed
platform routes and passes the original bearer to `messageAccessBatch`. It never
substitutes an account ID for a human proof. Background delivery uses
`deliveryAccessBatch` with the persisted sender and participants; socket delivery
also verifies every recipient's original bearer with `messagingSessions` and
intersects that account with the current, unrevoked Allo instance. A handshake is
not a reusable authorization lease. Authority failures withhold data.

Requests are bounded by the SDK's resource, participant-slot and byte limits.
Recipients are checked in batches, not individually. Conversation writes compare
the authorized participant set again under the conversation lock. Read metadata
and historical membership evidence come from one database snapshot, which closes
before the Oxy request. The full historical membership set includes removed
senders: approving the remaining members does not authorize ciphertext from a
removed, unapproved sender. It is read through the existing conversation/account
unique index with a bounded overflow witness, not a scan of the event log.
Human event insertion requires its persisted membership row; leave, removal and
reset retain that row. The rollout read-only audit found no human event without
membership evidence (154 events, 6 membership rows in production).

A denied historical participant withholds the entire conversation. Allo does not
filter individual MLS commits or advance its conversation sequence past denied
ciphertext. The sync transport cursor may advance over a withheld conversation;
on renewed authorization the client retrieves the complete missing history and
processes commits sequentially before resuming reconciliation and sending. Tests
cover a withheld page of 205 messages, a membership commit, another allowed
conversation, restart, and exact recovery without duplicate messages.

The official client hides cached conversation titles, participants, previews,
messages and media while authority is unknown or denied. Opening a transcript or
returning from the background requires a fresh decision. Account/session changes
replace the client and clear the people cache; encrypted history and keys remain
intact. Supervised people search and profiles expose only Oxy's authorized minimal
people projection. Guardian management opens the shared Oxy Supervision screen.
This presentation gate cannot retract plaintext previously seen by a modified
client, a screenshot or an authorized recipient; E2EE's residual risks above
still apply. No central policy request contains message plaintext or media keys.

Opaque backup/history-transfer archives cannot prove which conversations they
contain. They remain unavailable to supervised accounts, including direct HTTP
calls and live history-offer delivery; their matched routes carry ordinary-account
authorization independently of path spelling. Unassociated blobs use the same
ordinary-account gate. Associated conversation/status blobs require their live
policy. Adults retain existing backup and offline-history behavior. Supervised
sessions do not expose the unreviewed assistant entry point.

Deployment requires the reviewed Allo Oxy application capabilities
`safety:messaging:v1`, `safety:messaging-delivery:v1` and the service scope
`safety:decide`, provisioned by Oxy's reviewed workload plan. Shipping a route does
not grant those capabilities; missing authority fails closed. No database or MLS
wire-format migration is required for this change.
