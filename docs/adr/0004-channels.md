# ADR 0004: Channels: one account publishes, people follow and react

Status: Accepted (feature approved by the owner, 2026-12-11; live in production since migration `0015_channels`).
Revised 2026-12-15 (the owner): a channel the reader follows or runs is a row of Mention's chats too, opened in the
conversation's channel mode to read; Mention still has no Channels section, Discover, creation or posting.
Revised 2026-12-14 (the owner): Mention keeps nothing of channels of its own, channel posts notify followers by default, and the
admin screens below are approved. Extends ADR 0003 (private channels are MLS groups of its engine) and is bound by
`docs/platform/threat-model.md`.

## Resumen para el dueño

1. Un **canal** es como los Canales de WhatsApp: una cuenta de Oxy (personal o de organización) publica, la gente lo
   sigue y recibe las publicaciones; quien sigue solo puede reaccionar, nunca responder.
2. Publican los **administradores**: las personas que operan esa cuenta en Oxy. Allo no guarda una lista propia; se lo
   pregunta a Oxy en cada publicación.
3. Dos tipos. **Estándar** (el de siempre): público, sin cifrado de extremo a extremo; cualquiera lo sigue, se comparte
   con un enlace, aparece en Descubrir y se lee en la web en `allo.you/ch/<handle>`, con vista previa al compartirlo.
4. **Privado**: cifrado de extremo a extremo con el mismo motor MLS de los chats; para seguirlo hay que pedirlo y un
   administrador aprueba; no está en la web ni en Descubrir ni tiene vista previa. Límite: **2.000 seguidores**.
5. Publicaciones: texto, fotos y vídeos (en el almacenamiento de Oxy) y enlaces. Reacciones con su recuento (en los
   privados, cifradas). Los administradores editan y borran. Se ve el número de seguidores.
6. **Notificaciones**: cada publicación nueva avisa a los seguidores, activado por defecto; cada seguidor las apaga
   por canal ("Silenciar notificaciones"). Una importación con su fecha antigua no avisa a nadie.
7. Las pantallas viven una sola vez en **AlloSDK** (la lista, el canal, el compositor, los ajustes del canal, las
   solicitudes de un canal privado y la página de una publicación) y la app de Allo las aloja. **En Mention, los canales
   son filas de su lista de chats** (con Allo detrás, decisión del dueño, 2026-12-15): los que sigues o diriges salen
   junto a tus conversaciones y se abren en la misma pantalla de conversación, en modo canal, para leer, seguir,
   reaccionar y silenciar (en un móvil con Allo instalado, se abre en Allo en ese canal). Mention **no** tiene sección de Canales, ni Descubrir, ni crear, ni publicar: eso es de Allo.
8. **Mudanza del canal de Mention** (`@notasdenate`, 99 publicaciones): cada publicación pasa, en orden y con su fecha,
   a un canal estándar de Allo (aprobada el 2026-12-14, desde el CI de Mention). Borrarlas de Mention necesita otro "sí"
   tuyo después de revisar el canal en Allo; entonces sus enlaces `/p/<id>` dan 404, sin redirecciones. `@notasdenate`
   sigue en Mention como un perfil normal (diseño Publicación), sin esas publicaciones.
9. Coste extra: cero (el Postgres y el backend que Allo ya tiene; los medios en Oxy).

## 1. What a channel is

| | Standard (default) | Private |
| --- | --- | --- |
| Encryption | None end to end (TLS only); the server stores the posts | End to end: an MLS group of ADR 0003's engine |
| Follow | Anyone, at once | A request an admin approves |
| Found by | Its link, Discover, search engines | Its link only (signed in) |
| The web | `allo.you/ch/<handle>` and `allo.you/ch/<handle>/<postId>`, server-rendered, indexable, Open Graph previews | Never; 404 to anyone outside the app |
| Reactions | One per person per post, counts public | Encrypted reaction messages, counted on each device |
| Size | Unbounded | 2,000 followers (5) |

A channel **belongs to one Oxy account** (`owner_account_id`): a personal account, an organization, or a channel/
publication account (Mention's channels are Oxy accounts of kind `channel`). Its **admins are that account's
operators, as Oxy answers them** (`oxy.accountAccessFor(req, owner)` with the caller's own bearer, fresh every time):
the person themself for a personal account, `account:act_as` for an act-as-eligible account (organization, project,
bot), membership (`account:read`) for an account that can never be acted as (channel, community). The same rule as
Mention's `publishAsAccount.ts`, for the same reasons; Allo stores no admin list, so a member removed in Oxy stops
publishing at once. An Oxy outage refuses with 503 (never "not an admin", never "allowed").

The **channel is the author** of every post, as in Mention: the writer's account is stored (`written_by_account_id`,
for audit and the owner's moderation) and never sent to readers.

## 2. Data (Postgres, migration `0015_channels`, phase `pre`, additive)

- `channels`: `id`, `owner_account_id`, `handle` (unique, `^[a-z0-9_]{3,32}$`, lowercase), `name` (≤ 80),
  `description` (≤ 500), `avatar_url` (an Oxy Cloud URL or null), `kind` (`standard` | `private`), `state`
  (`live` | `deleted`), `conversation_id` (private: its MLS conversation), `follower_count`, `created_by_account_id`,
  `created_at`, `updated_at`.
- `channel_follows`: `channel_id`, `account_id`, `state` (`following` | `requested`), `muted`, `created_at`; unique
  (channel, account). `follower_count` counts `following` rows, kept in the same transaction.
- `channel_posts` (standard only): `id` (uuid v7), `channel_id`, `written_by_account_id`, `text` (≤ 4,096), `media`
  (jsonb, ≤ 10 items: `{ kind: image|video|file, url, mime, width?, height?, alt?, bytes? }`, each `url` on Oxy Cloud),
  `state` (`live` | `deleted`), `published_at`, `edited_at`, `source_ref` (unique per channel: the import's key and
  the client's idempotency key), `created_at`. A deleted post keeps its row (text and media cleared) so its URL
  answers 410 rather than a recycled id.
- `channel_post_reactions`: `post_id`, `account_id`, `emoji` (≤ 16 chars), `created_at`; unique (post, account): one
  reaction per person, a new one replaces it.

Links are kept in the text and detected by the client; the server never fetches a URL (no SSRF surface, no unfurler).
"Link previews" means the channel's and each post's own page carry Open Graph and Twitter tags.

## 3. API (`/v1/channels`, the Oxy session; public reads under `/public/channels`, no session)

Standard channels need no device: a signed-in reader with no chat device (the web before its device registers) follows
and reads them. Every route takes the reader's Oxy session alone, except four that also take an Oxy first-party
service acting for a person (oxy ADR 0066 `actingFor`, verified by Oxy; the admin check then runs on that person):
`GET /v1/channels/:id`, `POST /v1/channels` and `POST /v1/channels/:id/posts`, the ones the move of Mention's channel
(§8) calls, and `POST /v1/channels/:id/follow` for the person themselves only (never through an account they
operate), with which the move follows the channel for the people who followed it on Mention. The instance signature
stays for the messaging platform; a private channel's posts travel through the signed conversation routes.

| Route | Who | What |
| --- | --- | --- |
| `POST /v1/channels` | An operator of `ownerAccountId` | Create a standard channel `{ ownerAccountId, handle, name, description?, avatarUrl? }`; a private one is refused here (it is made with its conversation, below) |
| `POST /v1/conversations` (kind `channel`, signed by the device) | An operator of `channel.ownerAccountId` | A private channel and its MLS conversation in one transaction: the group's creation carries `channel: { ownerAccountId, handle, name, description?, avatarUrl? }` and names no other account; a taken handle refuses both (`handle_taken`), so no group is left behind; the answer carries the `channel` |
| `POST /v1/channels/:id/seat` | An operator, as Oxy says now (private) | Their admin seat: a `joined` member of the conversation with role `admin`, so their devices join it by external commit; 204 |
| `GET /v1/channels/:idOrHandle` | Signed in | The channel, `viewer: { following, requested, muted, admin }`; a private one shows its name to anyone with the link, its posts only to members |
| `PATCH /v1/channels/:id` | Admin | Name, description, avatar |
| `DELETE /v1/channels/:id` | Admin with `account:delete` (owner) or the person themself | `state = deleted`; every page 410 |
| `GET /v1/channels?followed=1` | Signed in | The channels the reader follows (and requested), each with `lastPost: { text, media, publishedAt }` and `viewer.unread` (the reader's chats) |
| `PUT /v1/channels/:id/read` | Follower | The reader opened it: its posts until now are read (`channel_follows.last_read_at`, migration `0020`); 204, a no-op for anyone else |
| `GET /v1/channels/discover?q=&cursor=` | Signed in | Standard channels by followers, search by handle and name |
| `GET /v1/channels/admin` | Signed in | Channels of accounts the reader operates (accounts listed by the client, checked with Oxy), with `lastPost` and `viewer.unread: 0` |
| `POST /v1/channels/:id/follow` | Signed in | Standard: `following`; private: `requested` (refused at the limit) |
| `DELETE /v1/channels/:id/follow` | Signed in | Unfollow (a private one also leaves its conversation: nothing more is delivered to the account's devices, nor sent or read by them, from that moment) |
| `PUT /v1/channels/:id/mute` | Follower | `{ muted }` |
| `GET /v1/channels/:id/requests` · `POST …/requests/:accountId/approve` · `…/decline` | Admin (private) | Approving adds the account to the conversation as `member`; its devices join by external commit (ADR 0003, 3.1) |
| `GET /v1/channels/:id/posts?cursor=` | Signed in (standard) | Newest first, `reactions: [{ emoji, count }]`, `myReaction` |
| `GET /v1/channels/:id/posts/:postId` | Signed in (standard) | One post with its reactions and `myReaction` (the app's post page); a deleted one 410 |
| `POST /v1/channels/:id/posts` | Admin (standard) | `{ text, media?, sourceRef?, publishedAt? }`; `publishedAt` (in the past) only with `sourceRef` (imports); the same `sourceRef` answers the existing post (200) |
| `PATCH /v1/channels/:id/posts/:postId` · `DELETE …` | Admin | Edit (`edited_at`) · delete (tombstone) |
| `PUT /v1/channels/:id/posts/:postId/reaction` · `DELETE …` | Follower or any signed-in reader (standard) | `{ emoji }`, one per person |
| `GET /public/channels/:handle` · `/public/channels/:handle/posts?cursor=` · `/public/channels/:handle/posts/:postId` · `/public/channels?q=` | Anyone | Standard channels only (a private or deleted one: 404 / 410), `Cache-Control: public, max-age=60` |

Socket: `channel.post` (`{ channelId, postId }`) to connected devices of followers who are not muted.

**Push (owner, 2026-12-14): on by default, off per channel.** A new standard post (not an import: one with
`publishedAt` is never announced) is pushed to every active device of each follower who has not muted the channel and
that holds a push token, through the one push service (`services/push`, FCM on the shared `oxy-apps` project): the
channel's name as the title, the post's opening words (or "Photo", "Video") as the body, and `{ channelId, handle,
postId, url }` as data, so a tap opens `/ch/<handle>/<postId>`. A standard channel is public, so its words may travel
in a push. `muted` on the follow is the one switch ("Turn off notifications"); there is no second flag. A private
channel's posts are conversation messages and take the chats' generic push ("New message", ADR 0003 8.4), which also
skips a follower who muted it.

The push goes through a durable outbox (`push_outbox`, migration 0023, 2026-12-16), as the chats' does: the post's
fan-out row is written in the transaction that writes the post, and the delivery worker expands it a page of followers
at a time into one row per device, each retried on its own with the chats' backoff and dead letter. A deploy or a crash
between the write and the send no longer loses the push; a post deleted before its push goes out is not pushed.

## 4. The web page (`allo.you/ch/…`)

The allo.you Worker (`packages/frontend/worker`) renders `/ch/<handle>` and `/ch/<handle>/<postId>` itself from the
public API: plain HTML (channel header, posts, reactions counts, "Follow in Allo"), `<link rel="canonical">`, Open
Graph and Twitter tags (title, description, the first image), JSON-LD (`SocialMediaPosting` / `ProfilePage`),
indexable; a private or missing channel is the 404 page, a deleted post 410. `robots.txt` allows `/ch/`.

## 5. Private channels (end to end)

A private channel is a conversation of kind **`channel`** (a new value of `CONVERSATION_KINDS`) whose MLS group holds
every verified device of its admins (role `admin`) and of each approved follower (role `member`).

- **Made in one write** (2026-12-15): the creating device's `POST /v1/conversations` carries the channel's fields, and the
  conversation and the channel are inserted in one transaction after Oxy says the caller operates the owner account. A
  taken handle refuses both, so no orphan group is left on a taken handle; the device drops its prepared group.
- **Admins are data, not a list** (§1, 2026-12-15): the creation names nobody but its creator. Every other operator takes a
  seat (`POST /v1/channels/:id/seat`) when Oxy says, at that moment, that they operate the owner account; their device
  then joins by external commit. Before any event an admin's device sends to the conversation, the server asks Oxy again:
  an admin Oxy no longer names gives the seat up first (a follower stays a `member`, anyone else is `removed`), so they
  stop publishing at once. The group follows the seats (engine rule 7, ADR 0003): whenever they change (a seat taken or
  given up, a follower approved or gone) the server wakes the seated admins' devices, and an admin's device writes the
  conversation's joined `owner`/`admin` accounts into the extension's `admins` and its joined `member`s into its
  `members` (`AlloChat.reconcileChannel`, only what differs, the followers first), also right after an approval and
  before each post. A dropped follower's leaves go in that same commit. Limit: Oxy answers only for the person asking,
  so a former operator who never sends again keeps the seat, and keeps receiving the posts, until their next send to the
  conversation, when Oxy is asked again.
- **Delivery follows membership** (2026-12-15): an event reaches the active leaves of `joined` accounts only, and only a
  `joined` member sends or reads the log. A follower who unfollows (`left`) or an admin who lost the seat (`removed`) gets
  nothing more at once, even while their leaves wait for the elector's Remove commit; that commit alone still reaches the
  leaves it removes.

- **Who may send** (the server, which sees the submitting device and its role): admins submit commits and application
  messages; a follower submits only its own external join and resync (ADR 0003, 3.1) and application messages of at
  most one padded block (1 KiB), which is the size of a reaction. Every other commit or proposal from a follower is
  `forbidden`.
- **Who may say what** (the engine, which reads the content): the group carries an `allo-channel` GroupContext
  extension `{ channelId, admins: [accountId] }`, required by every member, changed only by a commit whose sender is an
  admin. A device opens an application message from a non-admin only if it is a `reaction`; anything else is dropped
  and counted. A device that is not an admin can seal only reactions. Admin changes in Oxy are written into the
  extension by the next admin device that publishes (it compares Oxy's answer with the group's list).
- **Joining**: a request is a `requested` follow; approval makes the account a `member` participant, and an admin's
  device writes it into the extension's `members` (`channelMembers`, a commit); only then do its devices join by
  external commit, admitted by every member against the extension (admins and `members`, never another account, whatever
  the server says) and its verified device list. Dropping an account from `members` removes its leaves in that commit. Unfollowing or removal makes
  an admin's device commit the removal of its leaves (the elector), which re-keys the group.
- **The limit: 2,000 followers.** Every follower brings each of their devices (two or three) as a leaf, so 2,000
  followers is about 6,000 leaves: a ratchet tree of roughly 2–3 MB that every joiner downloads in the GroupInfo and
  every device keeps, and a commit path of 13 levels. Beyond that a phone's join and memory are the cost, not the
  server. `PRIVATE_CHANNEL_MAX_FOLLOWERS = 2000` is enforced when a request is made and when it is approved.
- Not on the web, not in Discover, no previews; push stays generic (ADR 0003, 8.4).
- **In the engine** (`allo-engine`, built): the extension is type `0xF0A1` (private use), canonical JSON
  `{"admins":[...],"channelId":"..."}`, listed in the group's required capabilities; every Allo leaf (key packages, a
  group's creator, an external joiner) advertises it, so chats are unchanged and a device that cannot keep the rules
  cannot be in a channel. `prepareChannel` adds only admins' verified devices; `channelAdmins` is an admin's
  GroupContextExtensions commit; `channelInfo` reads the group. Every member refuses (`forbidden`, group untouched) a
  commit or proposal whose sender is not an admin, and any commit that drops the extension or changes its channel id;
  an external commit (a follower's own join or resync) may not change the admins. A follower's device therefore never
  commits a key update of its own: its leaves are refreshed by admins' commits. The dropped-message count lives in
  memory (`channelInfo.dropped`), not in the saved state. AlloSDK's `AlloChat` has `createChannel`, `joinChannel`,
  `publishPost(_:inChannel:)`, `react`, `reactions(to:inChannel:)`, `channelAdmins` and `syncChannelAdmins` (the host calls
  it with Oxy's answer before an admin publishes); private channels are `chat.channels`, never in the inbox's
  `conversations`.
- **GroupInfo size**: `GROUP_INFO_MAX_BYTES` (256 KiB) holds a tree of roughly 600 leaves, so a `channel`
  conversation takes up to `CHANNEL_GROUP_INFO_MAX_BYTES` (2.5 MiB, about 7,000 leaves at roughly 350 bytes each),
  which still fits base64-encoded in the 4 MiB JSON body beside its commit. The server holds every other kind to
  256 KiB (`payload_too_large`).

## 6. Screens (AlloSDK, three layers)

- **Logic** (`state/allo-channels`): `AlloChannels`, over the host's Oxy session (`AlloPeople.fetch`-style host
  functions for Allo's API), the followed list, Discover, one channel's feed, follow, mute, react, and the admin's
  publish, edit and delete; private channels read their posts through host functions (`AlloPrivateChannelFeed`,
  the host's `AlloChat`), so the module never imports the engine and a host with no chat device builds without it.
- **Screens** (`components/allo-channel-screens`, a folder name of its own: two folders of one name are one module): `AlloChannelsScreen` (Discover and New channel).
- **The channels are rows of the chats** (owner, 2026-12-14, as Telegram's): the ones the reader follows or runs are in
  the same list as their conversations (`AlloInboxScreen`, given the host's `AlloChannels`), by latest activity, with their
  unread count (posts since `PUT /v1/channels/:id/read`, which the conversation's channel mode sends while it is open),
  the muted mark and the channel mark. One list component, one source: the SDK merges the chats' rows and the channels'
  (`alloInboxMerged`); there is no list or tab of followed channels.
- **A private channel's posts are the device's** (2026-12-15): `alloPrivateChannelFeed(chat)` (`state/allo-channel-feed`)
  is the host's `privateFeed`. The channel's conversation reads the `channel` conversation's messages as its posts (their
  reactions and the reader's own from the group), its admins publish into the group, everyone reacts; a device not in the
  group yet (an approved follower, an admin's other device) joins it by itself when the channel is opened, by the
  `conversationId` Allo gives members. Its row in the chats takes its unread count and newest post from the same
  conversation record a chat's row does (`AlloConversation.unread`, `lastAt`), and opening it reads it there: the server
  cannot count what it cannot read, and one count for every conversation of the engine keeps a chat and a private channel
  alike (a post read on one device is still unread on another, as a chat's message is). `AlloChannels.inChats` puts it
  in the channel's row, so the merge stays in one place. A follower sees the posts from when its device joined: the
  group's earlier keys are not its (MLS forward secrecy).
  Bloom's bases only (Button, Surface, TopToolbar, ListItem, Avatar, Skeleton, EmptyState); pure flow layout; the theme
  is the host's; no shadows; strings in the SDK's locales.
- **One channel is the conversation** (owner, 2026-12-14, replacing `AlloChannelScreen`, `AlloChannelComposer` and
  `AlloChannelPostScreen`): Allo's one conversation screen (`AlloConversationView`, `components/allo-inbox`) in its channel
  mode, as WhatsApp's channels are. The posts are the thread's messages, drawn by the chats' own pieces (the thread's
  lines and day labels, BloomUI's bubble with its reactions, the long press's menu: quick reactions, Copy, Share, and Edit
  and Delete for an admin; photos in the media viewer). The toolbar is the chat's: the channel's picture, name and
  followers; a press opens the channel's info (about, Share, notifications, Follow / Unfollow, and for admins its
  settings and a private channel's requests). The bar: the composer only for the owner and the admins it added
  (`POST /v1/channels/:id/posts` checks it again; `AlloChannels.publish` sends nothing for anyone else; a private
  channel's conversation takes no `reply` or attachment from the chats' bar, and its engine seals a follower's reactions
  only); for everyone else the channel's state, Following with its notifications or Follow. A standard channel has no
  conversation in the engine: the mode hands the API's posts to the thread as its messages (no conversation is made on
  the server). `/ch/<handle>/<postId>` opens the channel's conversation with that post read and highlighted, and the thread taken to it
  once its row is there (Bloom's `\.scrollTo`, Bloom #2135; a chat's `/c/<id>/<messageId>` does the same for a message).
- **Admin screens** (approved 2026-12-14): `AlloChannelSettingsScreen` (name, about and picture, `PATCH`; delete the
  channel behind a confirmation, `DELETE`, then the host goes back to the list), `AlloChannelRequestsScreen` (a
  private channel's follow requests, approve or decline; an approved account's devices join the group by themselves,
  ADR 0003 3.1, so approving needs no device call), as `AlloChannelSettingsForm` and `AlloChannelRequestsList`, pages
  of the channel's info sheet.
- **Hosts** own navigation and theme. The Allo app is the host: `/channels` (a root destination), `/ch/<handle>`,
  `/ch/<handle>/<postId>` (both the channel's conversation), and the admin sheets from the channel's info. **Mention's chats
  are a host too** (owner, 2026-12-15): its Allo-powered chat list (`AlloInboxScreen` with the reader's `AlloChannels`)
  shows the channels the reader follows or runs as rows, and one opens at `/chat/ch/<handle>` in the conversation's channel
  mode, to read, follow, react and turn notifications on or off. It hosts no Channels section, Discover, creation or
  posting: its `AlloChannelsHost` says `administers: false` (no composer, Edit, Delete, settings or requests for anyone),
  gives no `privateMaker` and no `media`, and its old `/channels` addresses still answer 404. A private channel reads from
  Mention's own device (`alloPrivateChannelFeed`), as a chat does. On a phone with Allo installed the chats are Allo's
  (ADR 0003, 5.1), so `/chat/ch/<handle>` hands over to Allo at that channel (`AlloChatsInAlloScreen(channel:)`,
  `alloChannelLinks`: `allo://ch/<handle>`, `https://allo.you/ch/<handle>`), as a conversation's address hands over to
  that conversation. New posts and messages reach the list on every screen: Allo's socket is kept once for the session
  by AlloSDK's `AlloChatListener` at the host's root (Mention: its deferred root reader), never by a screen. Built in
  Mention #3052. No app-specific branch inside the SDK; the screens load lazily.
- **Built** (2026-12-11): the screens and the logic, 17 `bloom test` cases over a fake host. The create form
  (`AlloChannelCreateForm`, from the list's toolbar): the owner (the reader or an account they operate), name, handle
  checked as typed (`handle_taken` said on the field), about, picture, standard or private; private is offered only
  with a private-channel maker and says why otherwise.
- **The device's conversation of a private channel** is found by the `conversationId` Allo gives members, never by the
  group's own channel id (the handle's key it was made with, `channel:<handle>`), so the posts, the unread count and
  the reactions show for its creator and for every follower.
- **How a host wires the screens** (the Allo app): `AlloChannelsHost.http` with the
  Oxy session's `Authorization`; `operatedAccounts` from Oxy's `GET /accounts` with the reader first; `media` as
  Oxy services' file selector (`FileManagementScreen`, `use: .pick`, Oxy Files, public visibility: `OXY_AVATAR_PICK`
  for a picture, images and videos for a post) handed back as `https://cloud.oxy.so/…` URLs; `privateMaker` as
  `alloPrivateChannelMaker(chat)` (the host's `AlloChat`, on Android and iOS; the web gives none); `root` and `leading` for
  a root destination (its shell's menu instead of Back). The SDK imports nothing of Oxy's or the host's.

## 7. Threat model additions

Standard channels are public by design: the server holds their posts, reactions and followers in the clear and the
web shows them. For private channels the server learns what it learns for a group (members, sizes, timing) plus that
the conversation is a channel and who its admins are; it cannot read posts or reactions. A follower's device could
send a non-reaction message of one block; every other device drops it. MLS credentials name each leaf's account, so
a private channel's followers see one another (WhatsApp hides its channels' followers; a private channel here is a
group, and says so in its screen). Listed in `threat-model.md` §5.

## 8. The migration of Mention's channel

The owner's single Mention channel (`@notasdenate`: 99 posts, 3 followers, all local; none on the fediverse or
Bluesky) moves to an Allo standard channel owned by the same Oxy account. The script lives in Mention
(`packages/backend/src/scripts/moveChannelToAllo.ts`) because Mention's database is the source; the procedure is
Mention's `docs/channel-move-to-allo.md`. It runs only from Mention's CI, never from a laptop: the plan
(`run-channel-move-plan.yml`, run 2026-12-14: 99 posts to move, 0 skipped, 24 media re-linked) and the apply
(`run-channel-move.yml`, approved by the owner 2026-12-14, a dry run first). The delete pass still needs the owner's
separate go, after he has checked the channel in Allo. Three passes, each its own run with its own JSON report:

1. **Plan** (`--mode=plan`, the default): read the channel account's posts (oldest first; replies, boosts and deleted
   posts excluded) and say what each becomes (text, links, media to re-link or copy) and what is skipped and why.
   Nothing is written anywhere.
2. **Apply** (`--mode=apply --confirm=moveChannelToAllo --allo-api-url=…`; approved 2026-12-14). Mention's backend
   calls Allo as itself, acting for the operating person (oxy ADR 0066 `actingFor`: Mention declares Allo, `write`,
   in oxy's first-party registry, oxy#2690); no person's session is handed over (`ALLO_OPERATOR_TOKEN` is gone).
   Find or create the
   Allo channel, then for each post `POST /v1/channels/:id/posts` with `sourceRef = mention:<postId>` and `publishedAt`
   = its original date. A rerun answers the same posts (200). Media already on Oxy Cloud is re-linked by URL; anything
   else is copied to Oxy storage first. Each success is a row of Mention's `channel_moves` (migration `0198`, `pre`:
   `mention_post_id` → `allo_channel_handle`, `allo_post_id`, `moved_at`): the move's own record, for the report, the
   rerun and the rollback, never a redirect table.
   **Followers** (owner, 2026-12-14): the channel's local Mention followers follow it on Allo too. A one-shot of its
   own (Mention's `moveChannelFollowersToAllo`, plan first) acts for each follower themselves (`actingFor` with no
   requester) and calls `POST /v1/channels/:id/follow`, which already-following answers unchanged. Federated
   followers and accounts that are not a person's are skipped.
3. **Delete** (`--mode=delete --confirm=moveChannelToAllo`, a separate go): only posts with a `channel_moves` row, through
   Mention's own deletion path (`DELETE /posts/:id`'s), so caches and federation tombstones behave.

**No redirects (owner, 2026-12-11, confirmed 2026-12-14: a clean cut)**: a moved post is deleted from Mention and its
old `/p/<id>` answers Mention's ordinary 404 for a deleted post; Mention's `/channels` and `/c/…` addresses answer 404
too. Nothing in Mention points readers to Allo. `@notasdenate` stays in Mention as an ordinary profile laid out as a
Publication, without the moved posts; its ActivityPub actor is kept (no actor Delete).

**Rollback**: before the delete pass nothing is lost (delete the Allo posts by their `sourceRef`, drop the rows). After
it the posts can be restored from the Allo copies and the reports (text, media URLs, dates), but their likes, replies
and reposts in Mention are gone: the owner chose "move", so the delete waits for his explicit go after he has checked
the Allo channel.

## 9. Decisions

| # | Decision | Why |
| --- | --- | --- |
| 1 | Two kinds, standard by default | WhatsApp's channels are public; privacy is opt-in where it costs size |
| 2 | Admins = Oxy operators, asked live | One source of truth; no list to go stale |
| 3 | Standard posts in the clear on the server, readable on the web | Public broadcast is the product; encryption to everyone is no secrecy |
| 4 | Private = an MLS `channel` group, server + engine enforce who sends what | Reuses ADR 0003 whole; the server cannot read the kind, the engine can |
| 5 | 2,000 followers for private | Tree size and joins on a phone (5) |
| 6 | No server-side link unfurling | No SSRF surface; pages carry their own Open Graph |
| 7 | Screens once in AlloSDK, the Allo app hosts them; Mention's chats show the reader's channels to read, nothing to run them | The owner's SDK rules; channels belong to Allo (2026-12-14), and a channel is a chat wherever the chats are (2026-12-15) |
| 8 | Mention's channel moves (not copies), a clean cut with no redirects | The owner chose "move" and prefers clean cuts; old links 404 |
| 9 | Push of new posts on by default, `muted` turns it off per channel | WhatsApp's channels notify; one switch, no second flag (2026-12-14) |

## 10. What needs the owner

- Done: migration `0015_channels` (in production), the move's apply (2026-12-14), the admin screens and push.
- Open: the go for the delete pass in Mention, after he has checked the channel in Allo.
