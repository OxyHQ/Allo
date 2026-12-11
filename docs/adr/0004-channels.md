# ADR 0004: Channels: one account publishes, people follow and react

Status: Accepted (feature approved by the owner, 2026-12-11). Being built on `bloom`; nothing reaches production until
`main` (the new tables need the owner's approval before they merge there). Extends ADR 0003 (private channels are MLS
groups of its engine) and is bound by `docs/platform/threat-model.md`.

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
   privados, cifradas). Los administradores editan y borran. Cada seguidor puede silenciar un canal. Se ve el número de
   seguidores.
6. Las pantallas viven una sola vez en **AlloSDK** (`AlloChannelsScreen`, `AlloChannelScreen`, el compositor) y Allo y
   Mention (`/channels`) solo las envuelven.
7. **Mudanza del canal de Mention** (preparada, sin ejecutar): cada publicación pasa, en orden y con su fecha, a un canal
   estándar de Allo; después se borra de Mention, corte limpio: los enlaces antiguos `/p/<id>` dan 404, sin
   redirecciones. Solo se ejecuta cuando los canales estén en producción y tú lo digas.
8. Coste extra: cero (el Postgres y el backend que Allo ya tiene; los medios en Oxy).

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

Standard channels need no device: Mention web, which is not a device, follows and reads them. The instance signature
stays for the messaging platform; a private channel's posts travel through the signed conversation routes.

| Route | Who | What |
| --- | --- | --- |
| `POST /v1/channels` | An operator of `ownerAccountId` | Create `{ ownerAccountId, handle, name, description?, avatarUrl?, kind }`; a private one also `conversationId` of a `channel` conversation its device created |
| `GET /v1/channels/:idOrHandle` | Signed in | The channel, `viewer: { following, requested, muted, admin }`; a private one shows its name to anyone with the link, its posts only to members |
| `PATCH /v1/channels/:id` | Admin | Name, description, avatar |
| `DELETE /v1/channels/:id` | Admin with `account:delete` (owner) or the person themself | `state = deleted`; every page 410 |
| `GET /v1/channels?followed=1` | Signed in | The channels the reader follows (and requested), latest post first |
| `GET /v1/channels/discover?q=&cursor=` | Signed in | Standard channels by followers, search by handle and name |
| `GET /v1/channels/admin` | Signed in | Channels of accounts the reader operates (accounts listed by the client, checked with Oxy) |
| `POST /v1/channels/:id/follow` | Signed in | Standard: `following`; private: `requested` (refused at the limit) |
| `DELETE /v1/channels/:id/follow` | Signed in | Unfollow (a private one also leaves its conversation) |
| `PUT /v1/channels/:id/mute` | Follower | `{ muted }` |
| `GET /v1/channels/:id/requests` · `POST …/requests/:accountId/approve` · `…/decline` | Admin (private) | Approving adds the account to the conversation as `member`; its devices join by external commit (ADR 0003, 3.1) |
| `GET /v1/channels/:id/posts?cursor=` | Signed in (standard) | Newest first, `reactions: [{ emoji, count }]`, `myReaction` |
| `POST /v1/channels/:id/posts` | Admin (standard) | `{ text, media?, sourceRef?, publishedAt? }`; `publishedAt` (in the past) only with `sourceRef` (imports); the same `sourceRef` answers the existing post (200) |
| `PATCH /v1/channels/:id/posts/:postId` · `DELETE …` | Admin | Edit (`edited_at`) · delete (tombstone) |
| `PUT /v1/channels/:id/posts/:postId/reaction` · `DELETE …` | Follower or any signed-in reader (standard) | `{ emoji }`, one per person |
| `GET /public/channels/:handle` · `/public/channels/:handle/posts?cursor=` · `/public/channels/:handle/posts/:postId` · `/public/channels?q=` | Anyone | Standard channels only (a private or deleted one: 404 / 410), `Cache-Control: public, max-age=60` |

Socket: `channel.post` (`{ channelId, postId }`) to connected devices of followers who are not muted; push of channel
posts waits for the `notify` rule (ADR 0003, 5.2) and is a later step.

## 4. The web page (`allo.you/ch/…`)

The allo.you Worker (`packages/frontend/worker`) renders `/ch/<handle>` and `/ch/<handle>/<postId>` itself from the
public API: plain HTML (channel header, posts, reactions counts, "Follow in Allo"), `<link rel="canonical">`, Open
Graph and Twitter tags (title, description, the first image), JSON-LD (`SocialMediaPosting` / `ProfilePage`),
indexable; a private or missing channel is the 404 page, a deleted post 410. `robots.txt` allows `/ch/`.

## 5. Private channels (end to end)

A private channel is a conversation of kind **`channel`** (a new value of `CONVERSATION_KINDS`) whose MLS group holds
every verified device of its admins (role `admin`) and of each approved follower (role `member`).

- **Who may send** (the server, which sees the submitting device and its role): admins submit commits and application
  messages; a follower submits only its own external join and resync (ADR 0003, 3.1) and application messages of at
  most one padded block (1 KiB), which is the size of a reaction. Every other commit or proposal from a follower is
  `forbidden`.
- **Who may say what** (the engine, which reads the content): the group carries an `allo-channel` GroupContext
  extension `{ channelId, admins: [accountId] }`, required by every member, changed only by a commit whose sender is an
  admin. A device opens an application message from a non-admin only if it is a `reaction`; anything else is dropped
  and counted. A device that is not an admin can seal only reactions. Admin changes in Oxy are written into the
  extension by the next admin device that publishes (it compares Oxy's answer with the group's list).
- **Joining**: a request is a `requested` follow; approval makes the account a `member` participant, and its devices
  join by external commit, admitted by every member against its verified device list. Unfollowing or removal makes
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
  `publish(_:inChannel:)`, `react`, `reactions(to:inChannel:)`, `channelAdmins` and `syncChannelAdmins` (the host calls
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
  the host's `AlloChat`), so the module never imports the engine and Mention web builds without it.
- **Screens** (`components/allo-channel-screens`, a folder name of its own: two folders of one name are one module): `AlloChannelsScreen` (followed + Discover), `AlloChannelScreen` (header,
  follower count, Follow / Following, mute, the feed, reactions; the composer for admins), `AlloChannelComposer`.
  Bloom's bases only (Button, Surface, TopToolbar, ListItem, Avatar, Skeleton, EmptyState); pure flow layout; the theme
  is the host's; no shadows; strings in the SDK's locales.
- **Hosts** own navigation and theme: Mention's `/channels` and `/channels/<handle>` are thin route wrappers, and so is
  the future Allo app. No app-specific branch inside the SDK; the screens load lazily.
- **Built** (2026-12-11): the screens and the logic, 17 `bloom test` cases over a fake host; Mention's `/channels`
  (a root destination: the drawer's button, no Back) and `/channels/<handle>` (pushed, Back) wrap them; its own
  channel-account management stays behind a toolbar button until the Publication profile type lands. The create form
  (`AlloChannelCreateForm`, from the list's toolbar): the owner (the reader or an account they operate), name, handle
  checked as typed (`handle_taken` said on the field), about, picture, standard or private; private is offered only
  with a private-channel maker and says why otherwise.
- **How a host wires the screens** (Mention today, the Allo app later, the same way): `AlloChannelsHost.http` with the
  Oxy session's `Authorization`; `operatedAccounts` from Oxy's `GET /accounts` with the reader first; `media` as
  Oxy services' file selector (`FileManagementScreen`, `use: .pick`, Oxy Files, public visibility: `OXY_AVATAR_PICK`
  for a picture, images and videos for a post) handed back as `https://cloud.oxy.so/…` URLs; `privateMaker` from the
  host's `AlloChat.createChannel` (the Allo app on Android and iOS; Mention gives none yet); `root` and `leading` for
  a root destination (its shell's menu instead of Back). The SDK imports nothing of Oxy's or the host's.

## 7. Threat model additions

Standard channels are public by design: the server holds their posts, reactions and followers in the clear and the
web shows them. For private channels the server learns what it learns for a group (members, sizes, timing) plus that
the conversation is a channel and who its admins are; it cannot read posts or reactions. A follower's device could
send a non-reaction message of one block; every other device drops it. MLS credentials name each leaf's account, so
a private channel's followers see one another (WhatsApp hides its channels' followers; a private channel here is a
group, and says so in its screen). Listed in `threat-model.md` §5.

## 8. The migration of Mention's channel (prepared, not run)

The owner's single Mention channel moves to an Allo standard channel owned by the same Oxy account. The script lives in
Mention (`packages/backend/src/scripts/moveChannelToAllo.ts`) because Mention's database is the source.

Built in Mention's draft pull request #2634 (branch `channel-move-to-allo`, not merged); the procedure is
`docs/channel-move-to-allo.md` there. Three passes, each its own run with its own JSON report:

1. **Plan** (`--mode=plan`, the default): read the channel account's posts (oldest first; replies, boosts and deleted
   posts excluded) and say what each becomes (text, links, media to re-link or copy) and what is skipped and why.
   Nothing is written anywhere.
2. **Apply** (`--mode=apply --confirm=moveChannelToAllo --allo-api-url=…`, the operator's Oxy bearer in
   `ALLO_OPERATOR_TOKEN`; only when Allo channels are live in production and the owner says go): find or create the
   Allo channel, then for each post `POST /v1/channels/:id/posts` with `sourceRef = mention:<postId>` and `publishedAt`
   = its original date. A rerun answers the same posts (200). Media already on Oxy Cloud is re-linked by URL; anything
   else is copied to Oxy storage first. Each success is a row of Mention's `channel_moves` (migration `0190`, `pre`:
   `mention_post_id` → `allo_channel_handle`, `allo_post_id`, `moved_at`): the move's own record, for the report, the
   rerun and the rollback, never a redirect table.
3. **Delete** (`--mode=delete --confirm=moveChannelToAllo`, a separate go): only posts with a `channel_moves` row, through
   Mention's own deletion path (`DELETE /posts/:id`'s), so caches and federation tombstones behave.

**No redirects (owner, 2026-12-11: a clean cut)**: a moved post is deleted from Mention and its old `/p/<id>` answers
Mention's ordinary 404 for a deleted post. Nothing in Mention points readers to Allo; the channel's own Mention profile
can say where it went, if the owner wants.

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
| 7 | Screens once in AlloSDK, hosts wrap them | The owner's SDK rules |
| 8 | Mention's channel moves (not copies), a clean cut with no redirects | The owner chose "move" and prefers clean cuts; old links 404 |

## 10. What needs the owner

- Approval of migration `0015_channels` before it reaches `main` (and so production).
- The go for the Mention move, after channels are live in production; then a separate go for the delete pass.
- Approval of Mention's draft pull request #2634 (the script and its `channel_moves` migration) before it
  merges into Mention's `main`.
