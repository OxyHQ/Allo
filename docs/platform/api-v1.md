# Allo API v1

The wire contract between `@allo/backend` and its clients (the Rust engine and
the Expo app's `AlloChat`). Every shape named here is a zod schema in
`packages/shared-types/src/`, exported from `@allo/shared-types` together with
its inferred type (`fooSchema` ↔ `Foo`). The backend validates request bodies
and query strings with them. This page is
the human index of that package; the schema is the source of truth where the
two disagree.

Everything is JSON. Bytes travel as standard, padded
base64 in JSON and as unpadded base64url in URLs and headers. Timestamps are
ISO-8601 strings. Ids are opaque text (`idSchema`): a uuid v7, a 24-hex
ObjectId or a 64-hex id all pass, and nothing may assume one of them.

## Errors

Every non-2xx answer is `ErrorResponse`:

```json
{ "error": { "code": "epoch_conflict", "message": "…", "details": { "currentEpoch": 7 } } }
```

`code` is one of `AlloErrorCode` (`ALLO_ERROR_CODES` in `common.ts`):

| code | HTTP | when |
| --- | --- | --- |
| `unauthorized` | 401 | no or invalid Oxy session; instance signature missing, stale or wrong |
| `forbidden` | 403 | authenticated, but not allowed: not a member, not the owner, another account's instance |
| `not_accepted` | 403 | the person takes no new chat from the caller: their "who can message you" (`details.reason`: `nobody`, `following`); a block either way stays `forbidden` |
| `not_found` | 404 | the conversation, instance or event does not exist for this caller |
| `validation_failed` | 400 | the body or query did not satisfy its schema; `details` carries the zod issues |
| `epoch_conflict` | 409 | an event at a stale epoch, or a `PUT group-info` for an epoch that is not the current one; `details: EpochConflictDetails` `{ currentEpoch }` |
| `group_info_missing` | 409 | an `external` or `resync` commit, but the server holds no `GroupInfo` for the conversation's current epoch (its last commit predates the field); wait for an elector |
| `instance_not_active` | 403 | the signing instance is still `pending` |
| `instance_revoked` | 403 | the signing instance is `revoked` |
| `key_packages_exhausted` | 409 | a claim found nothing for a required instance |
| `idempotency_conflict` | 409 | the idempotency key was used before with a different body |
| `payload_too_large` | 413 | event payload or body over its bound |
| `rate_limited` | 429 | slow down |
| `unavailable` | 503 | a dependency is down; retry, do not sign out |
| `internal` | 500 | a bug |

A client parses `code` as a string and treats one it does not know as
`internal`, so a newer server can add a code without breaking an older client.

## Authentication

Two kinds, and every route says which.

**oxy** — `Authorization: Bearer <Oxy access token>`. The Oxy session names
the account. That is all these routes need, because they are the ones that
create or list the instances themselves.

**instance-signed** — the Oxy bearer as above AND three headers proving the
request comes from one specific enrolled installation of that account:

| header | value |
| --- | --- |
| `X-Allo-Instance` | the instance id |
| `X-Allo-Timestamp` | unix time in milliseconds, decimal |
| `X-Allo-Signature` | base64 Ed25519 signature (88 chars) by the instance's signing key |

Constants: `INSTANCE_HEADER`, `TIMESTAMP_HEADER`, `SIGNATURE_HEADER`,
`REQUEST_SIGNING_CONTEXT`, `MAX_CLOCK_SKEW_MS`, `SOCKET_SIGNING_PATH`,
`EMPTY_BODY_SHA256_HEX` in `requestSigning.ts` / `common.ts`.

### Request signing algorithm

The signed message is produced by `signedRequestMessage()` on both sides and
is, byte for byte:

```
"allo-v1\n" + METHOD.toUpperCase() + "\n" + pathWithQuery + "\n" + String(timestampMs) + "\n" + bodySha256Hex
```

- `METHOD` is the HTTP method, upper-cased.
- `pathWithQuery` is the request target exactly as sent: the path, plus `?`
  and the query string when there is one, starting with `/` and with no
  scheme or host (`/v1/sync?cursor=MA&limit=50`).
- `timestampMs` is the same integer sent in `X-Allo-Timestamp`.
- `bodySha256Hex` is the lowercase hex SHA-256 of the RAW body bytes as
  transmitted (the serialised JSON), or of the empty
  string (`e3b0c442…b855`, `EMPTY_BODY_SHA256_HEX`) when the request has no
  body.

The signature is Ed25519 over the UTF-8 bytes of that string, base64 in the
header. The server:

1. rejects a timestamp more than `MAX_CLOCK_SKEW_MS` (5 minutes) from its own
   clock (`unauthorized`);
2. loads the instance; rejects an unknown one (`unauthorized`), a `pending`
   one (`instance_not_active`), a `revoked` one (`instance_revoked`), and one
   whose `accountId` is not the Oxy session's (`forbidden`);
3. recomputes the message from the method, target, header timestamp and the
   SHA-256 of the raw body it received, and verifies the signature against the
   stored public key (`unauthorized` on mismatch).

Because the digest covers the raw body, the backend captures it before JSON
parsing (`express.json({ verify })`), and the SDK hashes the exact bytes it
hands to `fetch`.

### Socket.IO

Namespace `SOCKET_NAMESPACE` = `/v1`. The handshake carries the Oxy bearer
and `handshake.auth` = `SocketAuth` `{ instanceId, timestamp, signature }`,
where `signature` is over
`signedRequestMessage({ method: "GET", pathWithQuery: "/socket", timestampMs: timestamp, bodySha256Hex: EMPTY_BODY_SHA256_HEX })`.
A connected socket joins the rooms `instance:<id>` and `account:<accountId>`.

## Routes

### Devices (`devices.ts`, `devicePush.ts`, `kt.ts`)

| method | path | auth | request | response | errors |
| --- | --- | --- | --- | --- | --- |
| POST | `/v1/devices` | oxy + `X-Oxy-App-Assertion` (or, on Android, the app's public `clientId`) | `RegisterDeviceRequest` `{ platform, displayName, signingPublicKey, transferPublicKey, clientId?, replaces? }` | `RegisterDeviceResponse` (`201`, or `200` for a retry of the same registration) | `validation_failed`, `forbidden` (an app outside the first-party list), `not_found` (`replaces` is not the account's) |
| GET | `/v1/devices` | oxy | — | `{ devices }` | — |
| DELETE | `/v1/devices/:id` | oxy | — | `{ device }` | `not_found` |
| PUT | `/v1/devices/me/push` | instance-signed | `SetPushTokenRequest` | `204` (the token is this device's alone: another device holding it loses it) | `validation_failed` |
| DELETE | `/v1/devices/me/push` | instance-signed | — | `204` (on sign-out, before the Oxy session ends) | — |
| PUT | `/v1/devices/me/call-push` | instance-signed | `SetPushTokenRequest` (the VoIP token) | `204` | `validation_failed` |
| DELETE | `/v1/devices/me/call-push` | instance-signed | — | `204` | — |
| GET | `/v1/kt/epoch`, `/public/kt/epoch` | oxy / none | — | `KtEpochResponse` | `unavailable` |
| GET | `/v1/kt/lookup/:accountId`, `/v1/kt/history/:accountId` | oxy | — | `KtProofResponse` | `not_found` (no device published) |
| GET | `/v1/kt/audit?from=&to=` | oxy | — | `KtAuditResponse` `{ proof, epochs }` (at most `KT_AUDIT_MAX_EPOCHS`) | `validation_failed` |

One installation is one device, active at once (ADR 0003, B1): there is no pending state and no approval. Every
registration and removal is appended to the Key Transparency log in the transaction that makes it, and a device's list
is trusted only from a lookup proof (`docs/agent-rules/the-allo-platform.md`). `replaces` names the device an
installation was before its state was lost; the server revokes it in the same transaction. `DELETE /v1/devices/:id`
revokes one of the account's devices with the Oxy session alone: its leaves are marked removed, every conversation it
was in gets a `control` event `{ t: "instance_revoked", instanceId, accountId, ktEpoch }`, and its sockets are cut. A
row of the retired enrollment flow (the deleted `/v1/instances`) is no device: it is never listed or removed here.

`ClientInstance` carries `enrolledAt`, `revokedAt`, `lastSeenAt`, `approvedByInstanceId`, `approvalSignature`,
`enrollmentChallenge` and `transferPublicKey` as always-present, nullable fields, mirroring the columns behind them;
the approval fields are set only on rows of the retired flow. `transferPublicKey` (`x25519PublicKeySchema`, 44 chars)
is what is sealed to this one device alone (the history its account's other devices send it, a status key, see
"Statuses" below); Key Transparency publishes it beside the signing key, and it is required at registration.

### Key packages (`keyPackages.ts`)

| method | path | auth | request | response | errors |
| --- | --- | --- | --- | --- | --- |
| GET | `/v1/key-packages` | instance-signed | — | `KeyPackageStockResponse` `{ available }` | — |
| PUT | `/v1/key-packages` | instance-signed | `UploadKeyPackagesRequest` (1..50 `KeyPackageUpload`) | `UploadKeyPackagesResponse` `{ available }` | `validation_failed`, `idempotency_conflict` (duplicate `ref`) |
| POST | `/v1/key-packages/claim` | instance-signed | `ClaimKeyPackagesRequest` (1..100 instance ids) | `ClaimKeyPackagesResponse` `{ keyPackages, missing }` | `validation_failed`, `rate_limited` |

`KeyPackageUpload` is `{ ciphersuite: 1..65535, ref: base64 ≤128, data: base64 ≤8192 }`.
A claim consumes at most one package per instance, atomically; an instance
with none left appears in `missing` rather than failing the call. An instance
whose stock drops below the low-water mark is sent `keypackages.low`. Another
account takes at most 20 packages of one device a day
(`KEY_PACKAGE_CLAIMS_PER_DEVICE_PER_DAY`): past that the claim is `rate_limited`,
`details.instanceIds` naming the devices, so nobody can empty a stranger's stock.

**Read the stock before topping it up.** Nothing expires a key package and no
sweep collects one, so whatever is uploaded stays — on the server, and with its
private half on the device. `GET /v1/key-packages` exists so a client starting
up can learn the count instead of assuming zero and uploading a full target's
worth every time; `topUpKeyPackages()` reads it whenever the server has not
just volunteered the number (the upload's answer, or the `keypackages.low`
nudge). Measured in a browser before the route existed: five reloads turned 21
local rows into 125, and the server's stock grew by the target on each one.

### Conversations (`conversations.ts`)

| method | path | auth | request | response | errors |
| --- | --- | --- | --- | --- | --- |
| POST | `/v1/conversations` | instance-signed | `CreateConversationRequest` | `CreateConversationResponse` `{ conversation, created }` | `validation_failed`, `key_packages_exhausted`, `idempotency_conflict`, `not_accepted` |
| GET | `/v1/conversations` | instance-signed | — | `ListConversationsResponse` | — |
| GET | `/v1/conversations/:id` | instance-signed | — | `ConversationResponse` | `not_found` |
| POST | `/v1/conversations/:id/leave` | instance-signed | — | `204` | `not_found` |
| POST | `/v1/conversations/:id/accept` | instance-signed | — | `AcceptConversationResponse` `{ conversation }` | `not_found` |

`CreateConversationRequest` is `{ kind, mlsGroupId, memberAccountIds, idempotencyKey, initialCommit? }`.
`memberAccountIds` names the OTHER members: exactly one for a `dm`, 0..255 for
a `group`, no duplicates; the creator is implied. `initialCommit` is a
`SubmitEventRequest` that must be an `mls_commit` at epoch 0 (its `commit`
adds the other leaves, its `welcome` lets them in, and its `groupInfo` is the
GroupInfo of epoch 1, like every commit's) and is appended in the same
transaction. A DM is unique per pair on `dmKeyFor(appId, a, b)` =
`${appId}:${sorted a}:${sorted b}`; a second creation returns the existing one
with `created: false` and HTTP 200, and the caller joins it by adding leaves.

**Chat settings and message requests.** A new `dm` is made only when its
recipient takes it (`services/platform/chatAcceptance.ts`): no block either way
(Allo's own or Oxy's; else `forbidden`), their `privacy.whoCanMessage` not
`nobody`, and, under `following`, a sender they follow; otherwise `not_accepted`. A sender they do
not follow, under `everyone`, makes a message request: their member's `inbox`
is `request` (it is `accepted` otherwise) until they accept it
(`POST …/accept`); deleting one is `leave`. Their devices get no push for it
(the socket still nudges). The rule decides only new conversations: an existing
DM is converged on whatever the setting says now. `POST /v1/pending-chats` is
decided the same way, after Oxy's messaging safety (`requireMessageAccess`, as
for a conversation of the two), and its answer says the `inbox` the chat will
land in. An account waits for at most 50 people at once
(`PENDING_CHATS_OPEN_MAX`; `rate_limited` past it), and a wait is ready
(`GET /v1/pending-chats/ready`) only when the recipient has a device in a
published Key Transparency epoch that the log has not since revoked. `POST
/v1/devices` (20 an hour) and `POST /v1/pending-chats` (120 an hour) are also
bounded per account (`WriteLimits`, `runtimeApp.ts`).
`GET /api/chat-privacy/accepts/:accountId` (`{ accepts, reason?, inbox? }`) and
`GET /api/chat-privacy/requests` (`{ count }`, requests and chats waiting for
the caller's first device from people they do not follow) answer the same
questions with the Oxy session alone, for an app that is not a chat device.

`ConversationSummary` is `{ id, kind, appId, mlsGroupId, epoch, lastSeq, members: ConversationMember[], leaves: ConversationLeaf[], myLeafState: LeafState | null, createdByAccountId, createdAt }`; a `ConversationMember` is `{ accountId, role, state, joinedAt, inbox? }`
with `ConversationMember` `{ accountId, role: owner|admin|member, state: joined|left|removed, joinedAt }`
and `ConversationLeaf` `{ instanceId, accountId, state: pending_welcome|active|removed, addedEpoch }`.
The server never knows a conversation's name; that is a `conversation` app
message.

### Events (`events.ts`)

| method | path | auth | request | response | errors |
| --- | --- | --- | --- | --- | --- |
| POST | `/v1/conversations/:id/events` | instance-signed | `SubmitEventRequest` | `SubmitEventResponse` `{ event: { id, seq, createdAt } }` | `validation_failed`, `not_found`, `forbidden`, `epoch_conflict`, `idempotency_conflict`, `payload_too_large` |
| GET | `/v1/conversations/:id/events?after=&limit=` | instance-signed | query `ListEventsQuery` | `ListEventsResponse` `{ events, hasMore }` | `not_found`, `validation_failed` |

`SubmitEventRequest` is `{ idempotencyKey, kind: mls_commit|mls_proposal|app_message, epoch, payload: base64 ≤1 MiB, commit?: CommitInfo }`.
The schema enforces that `commit` is present exactly when `kind` is
`mls_commit`, and that `commit.newEpoch === epoch + 1`. `CommitInfo` is
`{ newEpoch, kind?: member|external|resync, addedLeaves: [{ instanceId, accountId }], removedLeaves: [instanceId], welcome?: { payload, recipients: [instanceId] (1..) }, groupInfo: base64 }`.

`groupInfo` is REQUIRED on every commit: the serialized MLS `GroupInfo` of
`newEpoch`, with the `external_pub` and `ratchet_tree` extensions, at most
`GROUP_INFO_MAX_BYTES` (256 KiB) of bytes, `GROUP_INFO_MAX_BASE64` encoded.
The server stores it for the conversation (see [Group info](#group-info-groupinfots))
in the same transaction as the commit, so "commit accepted but no GroupInfo for
the new epoch" cannot happen. Both a member committer and an external joiner
hold the new state at the moment they post.

`commit.kind` (`CommitKind`, default `member`) says how the commit was
authored, and the schema enforces its shape:

| kind | `addedLeaves` | `removedLeaves` | `welcome` | who may send it |
| --- | --- | --- | --- | --- |
| `member` | any | any | optional | a member holding an active leaf (or the creator's first commit) |
| `external` | exactly one | none | forbidden | an account with a `joined` member row and NO active leaf on this instance |
| `resync` | exactly one | exactly one | forbidden | an instance that already holds a leaf and lost its group state |

For `external` and `resync` the server further checks what only it can: the one
added leaf is `{ accountId: sender.accountId, instanceId: sender.instanceId }`
and, for `resync`, the one removed leaf is the sender's own instance. Anything
else is `403 forbidden`. `SubmitEventRequestInput` and `CommitInfoInput` are
the pre-default types a client builds (where `kind` may be omitted).

Server rules, one transaction under `FOR UPDATE` on the conversation:

- the sender holds an active leaf (or is the creator making the first commit),
  except for an `external` commit, whose sender needs only a `joined` member
  row for its account, and a `resync` commit, whose sender needs a leaf that is
  `active` or `removed` without a `removedEpoch`;
- `epoch` must equal the current epoch, else `409 epoch_conflict` with
  `details.currentEpoch`; an external joiner that loses the race refetches the
  GroupInfo and tries again;
- an `app_message` or `mls_proposal` is delivered to every active leaf but the
  sender;
- an `mls_commit` advances the epoch, is delivered to every leaf active at the
  old epoch (removed ones included, so they learn it), moves added leaves to
  `pending_welcome` and removed ones to `removed`, turns `welcome` into a
  separate `mls_welcome` event delivered only to its recipients, and stores
  `groupInfo` as the conversation's GroupInfo for `newEpoch`;
- `removedLeaves` names the sender's own account's leaves, any leaf when the
  sender is an owner or admin, or a revoked device's leaf (`removed` without a
  `removedEpoch`) for any member: that Remove is the elector's (ADR 0003, 3.3),
  and an account whose revoked device was its last leaf stays `joined`;
- an `external` commit makes the sender's leaf `active` at `newEpoch`
  immediately (there is no Welcome to wait for) and is delivered to every other
  active leaf, never to the sender; the DM rule ("a dm cannot gain a third
  account") is unchanged, since the joiner's account is already `joined`;
- a `resync` commit REPLACES the sender's leaf row (`active` at `newEpoch`,
  `addedEpoch = newEpoch`) rather than being refused for an instance that
  already holds an active leaf; membership is unchanged;
- an `external` or `resync` commit when the server holds no GroupInfo for the
  current epoch is `409 group_info_missing`; the joiner waits for an elector
  (the old path) instead;
- a replay of `(senderInstanceId, idempotencyKey)` with the same body returns
  the original `{ event }` and 200; a different body is `idempotency_conflict`;
- `seq` is dense per conversation; deliveries are written in the same
  transaction and recipients are nudged after it commits.

`ConversationEvent` is `{ id, conversationId, seq, kind, epoch, senderAccountId, senderInstanceId | null, payload: base64, createdAt }`.
`senderAccountId` and `senderInstanceId` are the server's labels, for routing only: a client takes who sent a message
from its MLS credential, and whether it is its own from its sender data (`allo-engine`'s `open`), never from them.
A `control` event has `senderAccountId` = `SERVER_SENDER_ID` (`allo:server`),
`senderInstanceId: null`, and a payload that is the base64 of a `ControlEvent`
JSON: `{ t: "instance_revoked", instanceId, accountId }`,
`{ t: "member_left", accountId }` or `{ t: "conversation_created" }`.

### Group info (`groupInfo.ts`)

| method | path | auth | request | response | errors |
| --- | --- | --- | --- | --- | --- |
| GET | `/v1/conversations/:id/group-info` | instance-signed | — | `GroupInfoResponse` `{ groupInfo: StoredGroupInfo \| null }` | `not_found`, `forbidden` |
| PUT | `/v1/conversations/:id/group-info` | instance-signed | `PutGroupInfoRequest` `{ epoch, data }` | `204` | `not_found`, `forbidden`, `validation_failed`, `epoch_conflict`, `payload_too_large` |

The stored `GroupInfo` is what a device that is a member with no active leaf
joins from, by MLS external commit, with nobody else online: the elector rules
("This device is being added…") become the fallback for a conversation that
has none. One row per conversation, for the CURRENT epoch only, replaced by
every `mls_commit` (`CommitInfo.groupInfo`). The server never reads its bytes.

`StoredGroupInfo` is `{ epoch, signerInstanceId, data: base64, createdAt }`:
the epoch it describes, the instance whose commit (or re-publish) produced it,
and the serialized GroupInfo (`external_pub` + `ratchet_tree`, ≤ 256 KiB of
bytes).

- `GET` is gated by a `joined` member row for the caller's account, like every
  read; holding a leaf is NOT required, because the caller is precisely a
  device that holds none yet. `groupInfo: null` means the server holds nothing
  for the current epoch — a conversation whose last commit predates the field —
  and the caller waits for an elector as before. It is never a 404 for a
  conversation the caller is a member of.
- `PUT` re-publishes for the current epoch only. The caller must hold an
  `active` leaf (it is the one with the state to publish from), and `epoch`
  must equal the conversation's current epoch, else `409 epoch_conflict` with
  `details.currentEpoch`. It exists for conversations whose last commit
  predates the field: a member that finds `groupInfo: null` publishes once, and
  the leafless device can join on its next sync.
- No socket event announces a new GroupInfo; the joiner fetches on demand.

Admission is not the GroupInfo: anybody with a member row can read it. Every
member's engine validates the joiner of an external commit before processing
it — the leaf's credential is `accountId:instanceId`, that instance must be in
the account's verified chain with that signing key, and no active leaf may
already carry the key or the id unless the same commit removes it (`resync`).
A commit that fails is dropped and the member's state untouched.

### Sync (`sync.ts`)

| method | path | auth | request | response | errors |
| --- | --- | --- | --- | --- | --- |
| GET | `/v1/sync?cursor=&limit=` | instance-signed | query `SyncQuery` | `SyncResponse` `{ deliveries: SyncDelivery[], nextCursor, hasMore }` | `validation_failed` |
| POST | `/v1/sync/ack` | instance-signed | `AckSyncRequest` `{ cursor }` | `204` | `validation_failed` |

The stream is this instance's deliveries in order. A cursor is
`encodeCursor(n)`: base64url of the decimal form of the delivery's integer
position; `decodeCursor` is its inverse and throws on anything else, and
`INITIAL_CURSOR` (`MA`, zero) names the start. A client stores the cursor and
hands it back; it never compares two as text. `SyncDelivery` is
`{ cursor, conversationId, event: ConversationEvent }`; acking a cursor acks
everything up to it. `nextCursor` equals the request cursor when nothing came
back.

### Directory (unchanged)

`GET /api/directory/*` keeps its existing contract (`DirectoryUser`,
`DirectoryUserListResponse`, `DirectorySearchResponse`,
`DirectoryAssetUrlResponse`, and the `ApiErrorResponse` / `ApiSuccessResponse`
envelope in `api.ts`). It is Oxy-authenticated and not part of `/v1`.

## Calls (`calls.ts`)

| route | auth | body | answer |
| --- | --- | --- | --- |
| `POST /v1/calls` | instance | `CreateCallRequest` | 201 `{ call }` — rings every active device of every other member |
| `GET /v1/calls/:id` | instance | — | `{ call }`; the caller and the rung devices only |
| `GET /v1/calls/:id/ice` | instance | — | `IceServersResponse` `{ iceServers, expiresAt, relayOnly }` |
| `GET /v1/calls/:id/token` | instance | — | `CallTokenResponse` `{ url, token, room, expiresAt }` — the SFU ticket, group calls only |
| `POST /v1/calls/:id/answer` | instance | — | `{ call }`; 403 when another device won the race |
| `POST /v1/calls/:id/decline` | instance | — | `{ call }` |
| `POST /v1/calls/:id/end` | instance | `EndCallRequest` | `{ call }` |

**Nothing about the media is here.** The offer, the answer, the ICE candidates
and the frame keys are encrypted `call` application messages in the
conversation — a control kind, so a client that does not know them ignores
them. The server relays that ciphertext and holds only the state machine it
cannot do without: a `calls` row, and a `call_participants` row per RUNG
DEVICE.

The rules:

- **A ring is forked to every active device** of every other joined member,
  and never across a block in either direction.
- **Exactly one device wins.** `answer` is an UPDATE guarded on the state, so a
  second device answering a moment later is told who won instead of joining a
  call nobody else is on. Its own account's other phones stop ringing; in a
  group everybody else's keep going.
- **`relayed` is a property of the CALL.** True for a group, and for a 1:1
  where either side has `privacy_relay_calls` on — a connection cannot be half
  relayed. Everybody is told the call is relayed; nobody is told who asked.
- **The SFU ticket refuses three things, and each is a rule.** A 1:1 call has
  no ticket — its media is peer to peer, or through the TURN relay `/ice` hands
  out, and the SFU is not in that path at all. An ended call has none, so a
  token cannot outlive the call it was minted for. And only a device that has
  ANSWERED gets one: a rung device has not agreed to be in the room, and the
  ticket is how you get in. `identity` is the INSTANCE rather than the account,
  because two of somebody's devices in one call are two participants and the
  per-sender frame key of ADR 0002 is per device; the grant sets
  `canPublishData: false`, because signalling and the frame keys travel as
  encrypted messages in the conversation and nothing rides LiveKit's data
  channel. With no SFU configured the route answers `unavailable` rather than
  inventing a room.
- **`relayOnly` in the ICE answer is what a client sets `iceTransportPolicy`
  from.** The credential is the 2013 REST scheme every TURN server implements
  (`username = "<expiry>:<account>"`, `credential = base64(HMAC-SHA1(secret,
  username))`), valid for an hour, with the account in the username so the
  relay's own quotas and logs are per account. With no relay configured the
  answer is STUN alone.
- **The ring gives up after `CALL_RING_TIMEOUT_MS`** (45 s), which only the
  server can notice; `workers/callRingWorker.ts` claims and settles each
  expired ring in one statement, so two tasks sweeping at the same second ring
  off each call exactly once.

**The call LOG is not these rows.** What a person sees is an encrypted
`call_log` message written into the conversation when the call ends, so it
reaches every device of both accounts the way any other message does. These
rows are operational and the sweep takes them a day later.

## Status updates (`statuses.ts`)

| route | auth | body | answer |
| --- | --- | --- | --- |
| `POST /v1/statuses` | instance | `CreateStatusRequest` | 201 `CreateStatusResponse` `{ status, refused }` |
| `GET /v1/statuses` | instance | — | `ListStatusesResponse` — everything sealed to THIS instance, plus what its own account posted |
| `DELETE /v1/statuses/:id` | instance | — | 204; author only, and a status that is not yours answers `not_found` |
| `POST /v1/statuses/:id/views` | instance | — | 204; only from a device the status was sealed to |
| `GET /v1/statuses/:id/views` | instance | — | `ListStatusViewsResponse` `{ views, total }`; author only |

One ciphertext, a key sealed per recipient DEVICE. The poster encrypts the
whole update (its kind, its words, and the Oxy file, key and digest of any
media) under a random per-status key, and HPKE-seals that key to each recipient
instance's `transferPublicKey` with `info = STATUS_KEY_SEAL_INFO`. The server
stores a body it cannot open and `N` sealed keys it cannot use. A photo or
video is an Oxy file of the poster's, sealed on the device exactly as a chat
attachment is (ADR 0005): Allo stores no media.

The audience is resolved on the DEVICE; the server is never asked who your
contacts are. What it decides is delivery, and it refuses three kinds of
recipient, naming each in `refused` so the app can be honest about who did not
get it:

1. a device that is not there (unknown, pending or revoked),
2. an account that shares no conversation with the author,
3. either direction of a block.

The author's own other devices are always allowed, which is how a status shows
on the phone that did not post it.

`id` and `expiresAt` are the client's and are covered by `signature`
(`statusSignatureMessage`) — a server-assigned id could not be signed, and an
unsigned deadline could be moved. The server refuses a deadline beyond
`STATUS_LIFETIME_MS` (24 hours) or already past. A recipient verifies that
signature against the author instance's published key, and the digest of the
ciphertext, BEFORE decrypting; it also keeps the deadline it verified rather
than a later claim.

Expiry is the ordinary sweep: `statuses`, `status_keys` and `status_views` all
carry the deadline. The media the envelope names lives in the poster's Oxy
files, which the sweep does not touch.

## Presence (`presence.ts`)

| route | auth | body | answer |
| --- | --- | --- | --- |
| `GET /v1/presence?accountIds=a,b,c` | instance | — | `PresenceResponse` `{ presence: PresenceState[], publishing }` |

The socket carries the changes; this is how a screen starts, before anything
has changed. Four rules decide what comes back, and they are enforced here
rather than asked of the client:

1. **Reciprocity.** An account whose `privacy_show_online_status` is off
   publishes nothing and receives nothing — `publishing: false`, and every
   state hidden.
2. **A shared conversation.** Only accounts the asker shares one with are
   answered honestly. Presence is not a directory lookup.
3. **Blocks, both directions.** Either side of a block hides both.
4. **One answer for all of it.** Hidden, blocked, unknown and plainly offline
   are all `{ online: false, lastSeenAt: null }`. A client that could tell
   them apart could tell it had been blocked.

`lastSeenAt` is truncated to the minute and is `null` while the account is
online, so the two facts are never read as one.

## Socket events (`sync.ts`)

Namespace `/v1`, authenticated as above. Payload schemas are the values of
`SERVER_TO_CLIENT_EVENTS` and `CLIENT_TO_SERVER_EVENTS`; `ServerToClientEvents`
and `ClientToServerEvents` are the handler maps for Socket.IO's generics.

| event | direction | payload | meaning |
| --- | --- | --- | --- |
| `sync.nudge` | server → client | `SyncNudgeEvent` `{ conversationId? }` | something is waiting in the stream; pull `/v1/sync`. Also sent, with the `conversationId`, to every active leaf of a conversation whose `joined` member had no active leaf when one of its instances becomes `active` (bootstrap registration or approval), so an elector adds it without waiting for its sync interval |
| `instance.revoked` | server → client (`account:<id>`) | `InstanceRevokedEvent` `{ instanceId }` | an instance of the account was revoked |
| `keypackages.low` | server → client | `KeyPackagesLowEvent` `{ available }` | upload more key packages |
| `typing` | client → server, server → client | `TypingEvent` `{ conversationId, ciphertext }` | an MLS application message carrying a `typing` app message; relayed to the conversation's other leaves, never stored |
| `presence` | server → client | `PresenceState` `{ accountId, online, lastSeenAt }` | one account of THIS socket's watch set changed. Never a broadcast: a socket hears only about what it asked for |
| `presence.watch` | client → server | `PresenceWatchEvent` `{ accountIds }` | the accounts this client is SHOWING, at most 200. Replaces the previous set; an empty list stops the updates |
| `presence.heartbeat` | client → server | `{}` | this instance is still here. Presence is a heartbeat with a 75 s deadline, not an open socket — a socket survives a sleeping phone |
| `call.incoming` | server → client (`instance:<rung device>`) | `CallIncomingEvent` `{ callId, conversationId, initiatorAccountId, mode, group }` | somebody is calling this device; the offer itself arrives encrypted, in the conversation |
| `call.updated` | server → client | `CallUpdatedEvent` `{ callId, state, answeredByInstanceId, endReason }` | the call moved: answered elsewhere, declined, ended, or the ring gave up |
| `status.posted` | server → client (`instance:<recipient>`) | `StatusPostedEvent` `{ statusId, authorAccountId }` | somebody this device holds a key for posted a status; re-read `GET /v1/statuses` |

## The application message (`appMessage.ts`)

Not a route. `AppMessage` is the plaintext a client hands to MLS; the server
never sees it. `encodeAppMessage` produces UTF-8 JSON (validating first, so a
malformed envelope is never encrypted) and `decodeAppMessage` parses and
validates, throwing `AppMessageDecodeError` on anything else. `v` is `1`;
`t` is one of `text`, `edit`, `delete`, `reaction`, `read`, `delivered`,
`conversation`, `poll`, `poll_vote`, `location`, `contact`, `pin`,
`typing`. A control kind carries `ctl: true`, and a receiver decodes with
`decodeAppMessageOrIgnore`, which answers `null` for a marked kind it does not
know rather than reporting a message it cannot read — so a kind added in a
later release is ignored in silence by the releases before it. `EventRef` names another message as
`{ kind: "event", conversationId, eventId }` once the server has assigned an
id, or `{ kind: "local", conversationId, idempotencyKey }` while it is still
the sender's local echo. The app sends a file as an `attachment` message (ADR 0005),
which names an Oxy file; the `media` kind that named a blob of Allo's own store
went with that store.

`{ v: 1, t: "delivered", upTo: EventRef }` is a delivery receipt: a RECEIVING
instance sends it once it has imported everything up to `upTo`, encrypted like
`read`, so the server learns nothing. A receiver acts on it only when it comes
from another ACCOUNT (a DM's other party, or any other member of a group) and
marks its own items with `seq ≤ upTo` as delivered unless they are already
read; one from its own account's other instances is ignored.

## Blocking and new contact

A block from either account refuses new direct application events and typing,
new conversations inviting the other account (DM or group), and MLS additions
that invite or re-admit that account. The HTTP response is `403 forbidden`
with no indication of who blocked whom. Existing shared-group messages and
membership remain unchanged. MLS device maintenance for existing members,
history reads, sync and already-accepted idempotent replays remain available.
A block never deletes previously accepted messages or their deliveries.

Block changes and new contact take the same transaction-scoped lock per
unordered account pair. A send that commits before the block is history;
one serialized after it is refused. Unblocking permits new sends again;
messages already marked failed by the SDK are not automatically resent.
