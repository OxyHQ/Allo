# Allo integrations

The [server SDK](../../packages/sdk/README.md) reads managed-team snapshots. Other apps open [authenticated links](../../packages/frontend/README.md#links-from-mention-and-other-apps) into the Expo app.

> Historical reference only. The former standalone client and its build instructions below have been retired.

# AlloSDK

AlloSDK is how an Oxy app shows a person's Allo chats and channels: a Bloom library in `packages/sdk/bloom` (its
`bloom.json` names it `AlloSDK`). Allo's own app (`packages/frontend`) and Mention host the same screens over the same
logic, so the two behave alike because they run the same code. This page is written from that code; when the two
disagree, the code is right and this page is to be fixed.

The TypeScript SDK that came before it (`@allo/core`, `@allo/react`, on `ts-mls`) was deleted in #475. The pages that
still describe it ([`crypto.md`](./crypto.md), [`concepts.md`](./concepts.md), [`roadmap.md`](./roadmap.md) and ADRs 0001
and 0002) are history.

The npm package in `packages/sdk` (`@oxy.so/allo-sdk`) is something else: a backend's read of a managed team's snapshot
(`@oxy.so/allo-sdk/server`, [`packages/sdk/README.md`](../../packages/sdk/README.md), [Managed teams](./managed-teams.md)).

## The layers

From the bottom up, each usable without the one above it:

1. **The engine** (`AlloEngine`, `packages/engine`): every key and every MLS operation. No UI, no I/O.
2. **The logic** (`state/`): `AlloChat`, one app installation as a device of one account's chats, and `AlloChannels`,
   the channels over the person's Oxy session. A host can use them with no screen of AlloSDK's: Mention's share sheet
   sends through `AlloChat.send` alone.
3. **The screens** (`components/`): they draw what the logic holds. They know no route and paint no background: the
   host hands them its navigation as callbacks and its theme cascades into them. Nothing in them says "if Mention"; what
   differs between hosts is an option the host fills (`root`, `leading`, `invitation`, `administers`).

## Taking it

An app reads AlloSDK by path in its `bloom.json`:

- Allo's app: `"AlloSDK": { "path": "../sdk/bloom" }`, the same commit as the app.
- Mention: `"AlloSDK": { "path": "../../../../../Allo/packages/sdk/bloom" }`, at the Allo commit its
  `packages/frontend/pins/Allo.pin` names (see [Changing AlloSDK](#changing-allosdk)).

AlloSDK depends on Bloom, BloomUI (from the Bloom checkout beside Allo's) and the engine (`../../engine/bloom`).

## What an app imports

Each folder is a module:

| Module | Folder | What a host uses from it |
| --- | --- | --- |
| `AlloChat` | `state/allo-chat` | `AlloChat`, `AlloChatHost`, `AlloAttachmentsHost` and `alloAttachmentsFor`, the values `AlloConversation`, `AlloMessage`, `AlloDevice`, `AlloChatPhase` |
| `AlloShare` | `state/allo-share` | `AlloPeople` (the host's Oxy session for names, pictures and search), `AlloSendOutcome`, `AlloDirect`, `AlloRecents` |
| `AlloChannels` | `state/allo-channels` | `AlloChannels`, `AlloChannelsHost`, `AlloChannel`, `AlloChannelPost`, `AlloChannelOwner` and `alloOperatedOwners` |
| `AlloChannelFeed` | `state/allo-channel-feed` | `alloPrivateChannelFeed(chat)` and `alloPrivateChannelMaker(chat)`: private channels over the host's `AlloChat` |
| `AlloLinks` | `lib/allo-links` | links into Allo (`alloDirectMessageLinks`, `alloShareLinks`, `alloChannelLinks`, `openInAllo`), `alloDeviceName(app:)` and `ALLO_DEVICE_PLATFORM` |
| `AlloInbox` | `components/allo-inbox` | `AlloInboxScreen`, `AlloConversationScreen`, `AlloConversationView`, `AlloRequestsScreen`, `AlloChatListener` |
| `AlloDevices` | `components/allo-devices` | `AlloDevicesList` |
| `AlloChatSettings` | `components/allo-chat-settings` | `AlloChatSettingsScreen` ("who can message you") |
| `AlloChannelScreens` | `components/allo-channel-screens` | `AlloChannelsScreen`, `AlloChannelCreateForm`, `AlloChannelSettingsForm`, `AlloChannelRequestsList` |
| `AlloPlace` | `components/allo-place` | `alloChatPlaceHere()`, `alloChatNotifiesHere()`, `AlloChatsInAlloScreen` |
| `AlloSendSheet` | `components/allo-send-sheet` | `AlloSendSheet`, "Send to" in a share sheet |

`AlloChannels` imports neither the engine nor `AlloChat`, so a host that shows only standard channels builds without the
engine. A host imports the chat screens only where it shows the chats.

### The screens

- `AlloInboxScreen(chat:people:onOpen:)`: the recent chats and New message. Optional: `channels` and `onOpenChannel` (the
  channels the reader follows or runs, as rows of the same list), `invitation` (the quiet "Get Allo"), `root` and `leading`
  (a host whose first screen it is: no Back, the shell's menu), `title`.
- `AlloConversationScreen(chat:people:conversationId:)`: one chat. `conversationId` is a conversation's id or a person's
  Oxy account id (their chat, or a new one with the first message). Optional: `onProfile`, `block`, `onClosed`, `draft`
  (words a link brought, never sent by themselves), `focus` (the message a link or notification opened it at).
- `AlloConversationView(mode:)`: the same screen for a chat (`.chat(chat, people, conversationId)`) or a channel
  (`.channel(channels, handle)`), whose posts are its messages. A channel's bar is the composer for its admins in a host
  that runs channels, and Follow or Following for everyone else.
- `AlloRequestsScreen(chat:people:onOpen:)`: message requests, from people the reader does not follow.
- `AlloDevicesList(chat:)`: the account's devices, this one marked and each other one with Remove; plain content for the
  host's settings (`titled` for a page that shows it among other settings).
- `AlloChatSettingsScreen(chat:)`: who can start a chat with the person.
- `AlloChannelsScreen(channels:onOpen:)`: Discover and New channel.
- `AlloSendSheet(link:people:)`: the "Send to" grid; `direct` sends at once through the host's `AlloChat`, and whoever it
  cannot reach is handed to Allo by a link (`handsOff`).
- `AlloChatsInAlloScreen`: in an app beside an installed Allo, the card that opens Allo at the same place.

Where the chats go is decided once, in `AlloPlace`: `alloChatPlaceHere()` is `.web` on the web (the screens in the
page), `.allo` on a phone with Allo installed (open Allo there) and `.inApp` on a phone without it (the screens in the app,
with the invitation). `alloChatNotifiesHere()` is false beside an installed Allo, so the notifications come only from Allo.

## The host

The SDK never holds an Oxy token and never chooses a server. The host hands it the session as functions and the API URL
from its build.

### `AlloChatHost`

One `AlloChat` per signed-in account, kept for as long as the account is signed in. Allo's app makes it in
`AlloApp.chat()` (`packages/frontend/state/allo-app/AlloApp.bloom`):

```swift
var host = AlloChatHost(
  accountId: account,
  apiURL: alloAPIBase,                        // BuildConfig.alloApi
  platform: ALLO_DEVICE_PLATFORM,             // "android", "ios" or "web"
  deviceName: alloDeviceName(app: "Allo"),    // what the person's other devices call this one
  authorization: { await session.authorization() },   // "Bearer …" of the Oxy session, none signed out
  appAssertion: { await session.appAssertion() },     // X-Oxy-App-Assertion, none where the app has none
  clientId: alloOxyClientId,                  // the app's public Oxy client id: what Android registers as
)
host.attachments = alloAttachmentsHost(session, account: account)
let chat = AlloChat(host: host)
```

- **`apiURL`** is required and has no default. It comes from the app's build configuration (`bloom.json`'s `config`,
  read as `BuildConfig.alloApi`): `https://api.allo.you` in a release build, the backend on this machine
  (`http://localhost:4140`) in a debug one, so `bloom dev` never registers a device on a real account. An `apiURL` that is
  not an absolute URL stops the app as the chat is built (`AlloTransport.http`), never falling back to production
  (#458). Never write an API URL as a literal.
- **`authorization`** is the Oxy account's `Authorization` value, asked anew for every request. A host with several
  accounts answers none once another account is in front, so a device never acts as the next account (Mention's
  `mentionAlloDevice`).
- **`appAssertion`** and **`clientId`** prove which first-party app this is when the device registers: Oxy's app assertion
  (the page's origin) on the web, the app's public Oxy client id on Android (ADR 0003, B6).
- **`notify`** (default true): whether this device takes the person's chat notifications. Mention passes
  `alloChatNotifiesHere()`.
- **`tellRecipient`**: tells someone with no chat device yet that someone wrote to them, with no text (Mention's own
  notification). None: nobody is told until they open Allo.
- **`attachments`**: an `AlloAttachmentsHost`, or none for text only ([Attachments](#attachments)).

**Storage is not the host's.** `AlloChat` keeps the engine's state, the verified device lists and its record of the chats
sealed under a storage key, in Bloom's `SecretVault` named `allo.<accountId>` (the Keystore or Keychain on a phone,
IndexedDB under a non-extractable WebCrypto key on the web), and what is not secret in a `KeyValueStore` named
`allo.chat`. `AlloChat(host:transport:store:vault:)` takes others only for tests, as `transport` takes a test's server.

Then the host:

- calls `start()` where the chats open or a message is sent (the first start registers the device, with no prompt; a
  second call waits for the first), and reads `phase` (`.idle`, `.starting`, `.ready`, `.unavailable(reason)`);
- places `AlloChatListener(chat:)` once at its root, never per screen: the one socket listener for the account in front
  (`AlloChatSocket`), so messages, requests and waiting deliveries arrive on every screen;
- gives a push token with `registerPush(service:token:)` (`fcm` or `apns`), and on sign-out calls `unregisterPush()`
  before the Oxy session ends, because the request needs it.

### `AlloChannelsHost`

```swift
var host = AlloChannelsHost.http(readerId: session.accountId, apiURL: alloAPIBase, authorization: { await session.authorization() })
host.privateFeed = alloPrivateChannelFeed(chat)       // private channels' posts, from this device's chats
let channels = AlloChannels(host: host)
```

`apiURL` is required here too, from the same `BuildConfig.alloApi`. `readerId` none means signed out: only the public
reads of standard channels. Optional: `operatedAccounts` (whom the reader can make a channel for), `administers` (false in a
host that only reads channels, Mention), `privateMaker` (`alloPrivateChannelMaker(chat)`: create private channels),
`media` (the post's photo picker), `person` (who asked to follow).

### `AlloPeople`

`AlloPeople(readerId:fetch:picture:)`: the reader, a GET on Oxy's API as the reader, and the host's picture URL
resolver. The screens read names, pictures, follows and the directory through it, never through Allo.

## The engine

`packages/engine` is the Rust OpenMLS engine: every key, the request and socket signatures, the Key Transparency checks,
the sealing of the device's state and the attachment cipher. It is sans-I/O: one JSON request and reply function
(`src/api.rs`), and `AlloChat` performs what it returns. `MlsEngine` (`packages/engine/bloom/lib/mls-engine`) is its Bloom
API, reached through:

- **the web**: wasm, built by `packages/engine/scripts/build-wasm.sh` into the binding module `AlloEngineWeb`. It loads only
  on the first `start()`, never with the app's first page, and runs in a worker of its own that makes and opens the
  storage key there. A web build of any host needs this script first, and its pages need `'wasm-unsafe-eval'` in
  `script-src`;
- **Android**: `liballo_engine.so` per ABI (`build-android.sh`), in the native module `AlloEngine`;
- **iOS**: a static library with a C ABI as `AlloEngine.xcframework` (`build-ios.sh`), built and checked in CI.

The rules around it (every key in the engine, `AlloChat` the only thing that drives it, Allo's Key Transparency log as
the root of trust) are in [`the-allo-platform.md`](../agent-rules/the-allo-platform.md) and ADR 0003.

## Sync and the cursor

`AlloChat` reads its device's delivery stream from a cursor it keeps sealed with its state:

1. `sync()` asks `GET /v1/sync` from the saved cursor, 100 deliveries a page, and opens each in order.
2. Once a page is read, the new cursor is saved with the state, then acked (`POST /v1/sync/ack`). An ack that fails is
   sent again with the next one.
3. The socket's `sync.nudge` starts a sync, and so does every reconnect. A `sync()` called while one runs asks for one more
   pass after it.

Each conversation has its own receive queue: a delivery from an epoch this device has not reached waits there, with the
ones behind it, while the stream goes on for every other conversation. A conversation whose commit does not apply, or
that still waits when the stream ends, resyncs from its stored GroupInfo.

The cursor never skips a delivery. When Oxy's messaging policy refuses one (a supervised account whose contact is not
approved yet, for instance), the server takes it and everything after it in that conversation out of the device's stream
(`instance_held_deliveries`) before it names a cursor past them. Each later sync asks the policy again. Once allowed, the
held deliveries come back as new rows after the client's cursor, in order. If they are never allowed, they expire with the
delivery's 30-day deadline. `AlloChat` needs nothing for this: its cursor model is unchanged (#495).

Messages for someone with no device yet wait sealed on the sending device (`send` answers `.queued`) and go out
when their first device is published (`deliverPending()`, at start, on the socket's `pending.ready` and on every
reconnect). A new device of the account gets each chat's earlier messages from another device of the same account,
sealed to it alone, with no prompt.

## Attachments

Photos, videos and files go end to end through the person's own Oxy files (ADR 0005). The host gives an
`AlloAttachmentsHost`:

- `picker`: Oxy's `FileManagementScreen` in its hand-off mode, which returns what the person chose without uploading it;
- `encode`: the photo or video at the app's upload quality;
- `upload`: the sealed file uploaded as a private, encrypted Oxy file of the sender's, answering its id;
- `url`: a URL that serves an Oxy file's bytes;
- `delete`: removes an upload whose message could not be sent.

Allo's app wraps its host in `alloAttachmentsFor(host, inFront:)`, which refuses to upload, read or delete once that
account is no longer the one in front. Mention checks the account the same way in its own host.

`AlloChat.sendAttachment(_:in:caption:)` seals the encoded file on the device in 1 MiB chunks under a fresh AES-256-GCM key
(the engine's `fileSeal`), at most 100 MiB (`ALLO_ATTACHMENT_MAX_BYTES`). Only the ciphertext reaches Oxy. The key, the real name
and type, a small JPEG thumbnail and a BlurHash travel only inside the MLS message. `openAttachment` fetches and opens it
into a local file, `saveAttachment` saves it, and `releaseAttachments()` lets the opened copies go when the conversation
closes. The screens show the progress (`sendingProgress`, `attachmentState`); the picker is offered only when
`canAttach`.

## Chats and groups

- **1:1**: `send(_:to:)` writes to a person by Oxy account id, in the conversation with them, made or joined first. It
  answers `AlloSendOutcome`: `.sent`, `.queued` (they have no device yet), `.unavailable` (this installation cannot be a
  device: hand Allo a link instead) or `.failed(code)`. `reply(_:in:)` writes into a conversation this device is in.
- **Requests**: a chat from someone the person does not follow lands in `requests`, not `inbox`. `accept`,
  `deleteRequest`, `requestsWaiting()` (a count, with only the Oxy session), and `acceptance(of:)` to tell whether this
  account may start a chat with someone. `setWhoCanMessage` and `setShowOnlineStatus` are the person's privacy settings.
- **Groups** (#496): `createGroup(_:name:)` makes one with this account as its admin. Every device the log lists of every
  account is added, and an account with none is still a member whose devices join later. `setGroupMembers(_:accounts:name:)`
  and `renameGroup(_:name:)` are the admin's commits (the engine refuses a member's), and `leaveGroup(_:)` leaves. A group is
  an `AlloConversation` with `group` true, its `name`, `members` and `admins` read from the group's own MLS context, and
  `reply(_:in:)` sends into it.
- **Devices**: `devices()` and `removeDevice(_:)` (`AlloDevicesList` draws them). Nothing about devices is said in the
  chats.

## Channels

Channels are two different things (ADR 0004):

- A **standard** channel is public and not end to end: the server stores its posts. `AlloChannels` reads and runs it over
  the person's Oxy session: `loadFollowed`, `discover`, `open`, `loadFeed`, `setFollowing`, `setMuted`, `react`, and for
  its admins `publish`, `edit`, `delete`, `update`, `remove`, `loadRequests` and `decide`. Signed out, the public reads
  only.
- A **private** channel is an MLS group of the admins' and approved followers' devices, so its posts come from the host's
  `AlloChat`, never from `/v1/channels`: `createChannel` (or `makeChannel`, which returns the failure instead of throwing),
  `joinChannel`, `publishPost`, `react(_:to:inChannel:)`, and the admin's `reconcileChannel` to write Allo's admins and
  approved followers into the group. The engine refuses a follower's post. `alloPrivateChannelFeed(chat)` hands those to
  `AlloChannels` as the host's `privateFeed`.

Private channels are in `AlloChat.channels`, never in `conversations`. In the screens a channel is a row of the chats and
opens in the conversation's channel mode. Mention only reads channels (`administers: false`). Allo's app makes private
channels only on Android and iOS (`privateMaker` is not set on the web).

## What is not built yet

- **Group screens.** `AlloChat` makes and runs groups, but no screen makes a group, names it or changes its members, and
  the chat list and the conversation draw a conversation as one person's.
- **More than text and attachments in a chat.** `AlloChat` sends text, attachments and (in private channels) reactions. It
  has no edit, delete, reply-to, reaction in a chat, read receipts or typing.
- **Backup** for someone who lost every device (ADR 0003 §4.3), and **secret chats** (§6).
- **Calls and status updates** in the SDK: the backend has routes (ADR 0002), and no client uses them.
- **Push previews**: a chat's push says "New message" and nothing else.
- **An iOS app.** The engine builds for iOS in CI; no app ships there.
- **A Content Security Policy for allo.you.** Allo's `bloom.json` declares none yet, though its pages run the engine (Mention's
  does).

A screen for any of these waits for the code under it.

## Changing AlloSDK

Mention builds AlloSDK and the engine at one Allo commit, its `packages/frontend/pins/Allo.pin`, never at Allo's
`main`. Allo's `main` reaches Mention only through the pull request that moves that pin, whose CI runs first (oxy's
[the SDK pins](https://github.com/OxyHQ/oxy/blob/main/docs/engineering/build-and-deploy.md#the-sdk-pins)).

**A breaking change lands new beside old.** Never remove or reshape something a host uses in one step. Add the new API
beside the old one, move each host to it (Allo's app in the same pull request, Mention in its own or in its pin bump), and
remove the old one only once no host uses it. Why: #458 made `apiURL` required after Allo and Mention passed it, but a
Mention caller added in between had none, and Mention's `main` broke with no Mention change (OxyHQ/Mention#3052).

**The consumer guard holds that line before merge.** `consumers.json` at this repository's root lists every app that reads
Allo by path (Mention's `packages/frontend`, web and Android with its Kotlin) and what it compiles of it
(`packages/sdk/bloom`, `packages/engine`). `.github/workflows/sdk-consumers.yml` runs oxy's reusable workflow on every pull
request: Mention at its `main`, with its other pins, and Allo at this change, through `bloom check`, `bloom test` and
`bloom build android --check-only`. A red guard means the change breaks Mention: keep the old API working beside the new one.
An app that starts reading Allo by path goes into `consumers.json` in the same step, or the guard's honesty check fails (oxy's
[the SDK consumer guard](https://github.com/OxyHQ/oxy/blob/main/docs/engineering/build-and-deploy.md#the-sdk-consumer-guard)).

Checks for an SDK change: `bloom check` and `bloom test` in `packages/sdk/bloom` (the tests need the engine's test wasm,
`packages/engine/scripts/build-wasm.sh --test-log`), and the same in `packages/frontend`.
