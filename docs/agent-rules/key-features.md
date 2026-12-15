# Key features

What Allo does today, where each piece lives, and the rules each one keeps. The chat transport, MLS and keys are in
[`the-allo-platform.md`](./the-allo-platform.md); the app's shape is in [`frontend-architecture.md`](./frontend-architecture.md).

- **Authentication.** Every request carries an Oxy token in `Authorization: Bearer`, read by `oxy.middleware.auth()`
  only from a header beginning with the exact string `"Bearer "`. A route that acts as a device also carries the
  device's Ed25519 signature (`X-Allo-Instance`, `X-Allo-Timestamp`, `X-Allo-Signature`, checked by
  `middleware/instanceAuth.ts`, made by the engine's `signRequest`). The `/v1` socket's handshake needs the same Oxy
  token and a device signature (`signSocket`).
- **Chats are 1:1 and one per pair.** A direct conversation's `dm_key` is `dm:<a>:<b>` (the two account ids in order,
  no app), unique, so Allo and Mention share one chat per pair; a person who left it is a member again when either
  writes. AlloSDK makes 1:1 conversations and private channels; group chats are not built in AlloSDK (the backend's
  `group` kind is the retired app's). A device keeps the last 200 messages of each conversation
  (`ALLO_MESSAGES_KEPT`); unread counts live on the device.
- **Who can message you, and Requests.** `chatAcceptance.ts` decides once, where a conversation or a pending chat is
  made: a block either way (Allo's own and Oxy's) stops it; the recipient's `privacy_who_can_message` (`everyone`,
  `following`, `nobody`) applies; a chat from someone the recipient does not follow lands in their Requests. Apps ask
  the same decision first with `GET /api/chat-privacy/accepts/:accountId`, and the Requests count with
  `/api/chat-privacy/requests`. No push is sent for a request.
- **Photos, videos and files** (ADR 0005): picked with Oxy's file selector, encoded at the person's upload quality
  (Settings → Chats; Original needs Allo Plus, `GET /api/plus`), sealed on the device and stored as a private, encrypted
  Oxy file of the sender's. The key travels only inside the MLS message.
- **Deferred delivery.** A message to someone with no device waits, sealed, on the sending device; the server holds
  only the pair (`pending_chat_requests`) and tells the sender when the recipient's first device is published. Mention
  tells the recipient through its own content-free notification (`AlloChatHost.tellRecipient`).
- **Channels** (ADR 0004). A standard channel is public and not end to end: one Oxy account publishes (its admins are
  whoever operates that account in Oxy, asked on every publish), anyone follows, followers react; allo.you serves its
  pages (`/ch/<handle>`, `/ch/<handle>/<postId>`) from `routes/webDocuments.ts` for search engines and link previews.
  A private channel is an MLS group: follow by request, an admin approves, at most 2,000 followers, and it is made only
  on Android and iOS. Channels the reader follows or runs are rows of the chats list.
- **Devices.** Settings → Devices lists the account's devices (`GET /v1/devices`) with Remove (`DELETE /v1/devices/:id`).
  Nothing about devices appears in the chats.
- **Push** (Android only today): a signed-in phone asks for the system permission once and gives its token
  (`PUT /v1/devices/me/push`, `state/allo-push`). A chat's push is "New message" and two ids; a standard channel's new
  post pushes its followers by default, with one mute switch per channel. The web and iOS take no push yet.
- **Privacy settings.** Online status (one switch, `showOnlineStatus`), Blocked (`/api/profile/blocks`; a block stops
  new direct messages both ways and cuts presence both ways) and Who can message you. Allo shows no setting it does not
  enforce. The `user_settings` table still carries Mention-era columns nothing reads (profile visibility, hidden words,
  restricted users, the `hide*Counts` and `allowTags` flags) and the `restricts` table with its
  `/api/profile/restricts` routes; dropping them is a `post`-phase migration of its own.
- **People.** The app and AlloSDK read people from Oxy as the person (`AlloPeople`, `AlloApp.people()`).
  `/api/directory/*` (`routes/directory.ts`) answers the same lookups for a caller with no Oxy client of its own, through
  Allo's workload service token; `by-ids` answers 502 when Oxy could not answer for an id (an outage is never "no such
  account"), and the responses are a projection (`DirectoryUser` in `@allo/shared-types`), never Oxy's `User`, which
  carries email, phone, address and birthday. No app calls it today.
- **Moderation:** CrowdSource for account reports (`services/moderation/`, `POST /api/reports`). Message content is
  never sent for review. The app has no report screen yet.
- **Strings:** the app's in `packages/frontend/locales/` (en, es, it), AlloSDK's in `packages/sdk/bloom/locales/`
  (15 languages); keys are nested objects (`{"auth":{"signIn":"…"}}`), never one flat dotted string.

## Built on the backend, with no client yet

ADR 0002's calls, status updates and presence run on the backend (`/v1/calls`, `/v1/statuses`, `/v1/presence`, with
`calls.realdb.test.ts`, `statuses.realdb.test.ts`, `presence.realdb.test.ts`), but no Bloom client uses them: the
TypeScript client half was the retired app's. Their server rules stand for the client that comes:

- **Presence is a watch set, and it is reciprocal** (`presenceService.ts`): a client says which accounts it is showing
  and hears about those only; an account that hides its own presence receives nobody else's; you may ask only about
  accounts you share a conversation with; a block cuts both directions; and hidden, blocked, unknown and offline are the
  same answer.
- **A status update is one ciphertext and a key sealed per device** (`statusService.ts`): never an MLS group (the tree
  would publish the audience to the audience); the server refuses a recipient that is not there, shares no
  conversation or is blocked either way, and names them back.
- **Calls** (`callService.ts`): the backend decides who may ring (a joined member, never across a block), forks the ring
  across the callee's devices, lets the first answer win with a guarded UPDATE, and decides whether media is relayed;
  the offer, candidates and frame keys are encrypted messages it never reads. `GET /v1/calls/:id/token` is the SFU
  ticket: none for a 1:1 call, none for an ended call, and only for a device that answered.
- **The relay and the SFU are read at boot, in `runtimeApp.ts`, or not at all.** A lazy read parsed an empty
  environment and every deployment served STUN alone; `mediaConfigWiring.test.ts` holds that line, including that a
  half-configured relay or SFU fails the boot. `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` are shared across Oxy
  (`/oxy/_shared/`, owned by oxy-infra): never `sync_secret` them from Allo's workflow, which would overwrite the value
  every other app uses. coturn is `terraform-uswest2/allo-turn.tf` (manual apply), enabled for the app only with
  `ALLO_TURN_ENABLED=true`; see `docs/platform/turn-connectivity.md`.
