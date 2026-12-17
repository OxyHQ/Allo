# ADR 0002: calls, status updates and presence

Date: 2026-09-19. Status: accepted, being built.

> **The SDK this ADR builds on is gone.** `@allo/core` was deleted in #475, and with it the client half described here
> (Decision 5); the backend's routes remain. The SDK today is AlloSDK ([`docs/platform/sdk.md`](../platform/sdk.md)),
> which has no calls or status client yet.

Supersedes nothing. Extends `0001-clean-break-platform.md`, and is bound by
`docs/platform/threat-model.md`: anything here that the server can see is
listed there in the same change that builds it.

## Context

Phase 2 of the app shipped calls, status updates and presence as **frontend
only** — real screens over `packages/frontend/lib/phase2/`, each saying in its
own words that nothing is connected. That was honest, and it is not a product.
This ADR decides what the platform behind them is.

The three are not one feature. They share only that each is a way of reaching
somebody outside the ordered, durable, per-conversation event stream that
`@allo/core` already has, and each therefore needs the server to know something
it does not know today. What that something is — and what it is not — is the
whole decision.

The designs below follow what WhatsApp, Signal, Apple and Cisco publish about
their own systems, because the failure modes here are well explored and none of
them are worth rediscovering. Where we depart, the departure is stated.

## Decision 1: a call is keyed by MLS and rung by the server

**Signalling travels inside the E2EE channel; the media keys follow from it.**
Every offer, answer and batch of ICE candidates is an encrypted `call` message
in the conversation — a control kind, so a client that does not know it ignores
it. The server relays ciphertext and learns that a call is being set up, which
it has to know anyway to ring the other side.

For a **1:1 call** the media is DTLS-SRTP, and what makes that end to end is
that the DTLS fingerprints ride inside the encrypted offer and answer: a server
that swapped one would be swapping a value the MLS group already authenticated.
This is Signal's shape, and on React Native it is also the only shape — no
WebRTC binding there lets an application hand SRTP a master secret of its own,
so WhatsApp's "the caller picks the key" is not available to us and saying we
did it would be a lie in a document about what we did.

For a **group call** through the SFU the frame key is **per sender, random, and
distributed by its owner** over the same encrypted channel — again Signal's
model, and the reason is RFC 9605's: SFrame gives no per-sender
authentication, so the only thing that stops one participant producing media
attributed to another is that nobody else can derive their key. A key derived
from the MLS group would be derivable by every member and would throw that
away. Keys rotate when the membership changes, and the new one is used a few
seconds after it is distributed so a receiver has it before it is needed.

**So the MLS exporter is not used, and that is a change from this ADR's first
draft.** It would have been elegant — one epoch-bound secret every member can
derive — and it is exactly wrong for the property that matters here.

**The server runs the state machine, and we say so.** It holds a `calls` row
(conversation, initiator, mode, state, timestamps, end reason) and a
`call_participants` row per rung device. It needs them to fork the ring across
a callee's devices, to enforce first-to-answer-wins, to cancel the losing
devices, and to expire a ring nobody answered. WhatsApp's whitepaper says the
same thing about its own server in almost the same words. This is call metadata
in a database, it is subpoenable, and `threat-model.md` §5 gains a line for it.

**The call log is not that table.** What the user sees is an E2EE record synced
between their own devices, Signal's six fields — conversation, call id, time,
kind, direction, outcome. "Missed" is derived from "incoming and not accepted",
not stored. The server's rows are operational and are swept; the log is the
user's and lives in their timeline.

**Ringing.** One VoIP push per device, never a cancel push: Apple terminates an
app that fails to report a VoIP push to CallKit, so a cancel that arrives as a
second push has nowhere to go. Cancellation travels over the socket, with a
plain "missed call" alert push as the after-the-fact fallback. On Android the
ring is a high-priority data message into a `phoneCall` foreground service, not
a microphone one, because Android 14 forbids starting a microphone service from
the background.

**Who may cause a ring.** Only a joined member of the conversation, and never a
blocked account. A ring is the loudest thing this system can do to a device
and it is the one primitive worth rate-limiting hard.

**Two media paths, and the person chooses between them.**

A 1:1 call goes peer to peer over ICE with DTLS-SRTP, which is the best
latency and costs the server nothing, and falls back to a relay for the
fifteen per cent or so of calls a NAT will not let through. Peer to peer means
each side learns the other's IP address — true of every calling app, and the
thing WhatsApp eventually shipped a switch for.

So Allo ships the switch: **"Hide my IP address in calls"**. With it on, the
client offers no host and no server-reflexive candidate, so every packet goes
through the relay and the other side sees only the relay's address. Two rules
follow, and both are the server's to enforce because a client cannot:

- **Either side asking is enough.** A connection cannot be half relayed, so if
  one participant hides, the call is relayed for both — and the other side is
  told the call is relayed, not who asked for it.
- **A group call is always relayed**, because it goes through the SFU. The
  question does not arise there, and the setting says so rather than implying
  it is doing something in a group.

**Group calls go through the SFU now.** Oxy already runs LiveKit; a mesh would
have been less to build and would have capped the feature at four people.
RFC 9605's warning stands and shapes the design rather than deferring it: a
single shared frame key gives NO per-sender authentication — any participant
can emit media attributed to any other — so the group key is derived per
sender, rotated when the membership changes, and the rotation is what a joiner
and a leaver both trigger.

## Decision 2: a status update is sealed per device, not posted to a group

A status update goes to an **audience**, which is not a group and must not
become one. The decisive reason is in RFC 9420 itself: every member of an MLS
group holds the full ratchet tree, so "my contacts except Ana" implemented as a
group would publish the audience — and Ana's exclusion — to everyone in it.

So: the poster encrypts the update once under a random per-status key, uploads
the ciphertext as an ordinary blob, and seals that key to each recipient
**instance** with HPKE against the transfer key the instance already publishes.
One body, one key, `N` sealed copies of 32 bytes. This is the shape of Signal's
sealed-sender fan-out and of WhatsApp's "the first status to a given set of
devices", expressed in the primitive Allo already uses to hand an archive key
to a new device.

The transfer key's documented purpose widens from "receives an archive key" to
"receives a key sealed to this device", and the two uses stay cryptographically
separate by their HPKE `info` string. `crypto.md` §12 says so in the same
change.

**Audience modes are Signal's three**: only these people, everyone except
these people, everyone. "Everyone" means every account this account has a
conversation with, minus blocks, resolved on the device at post time — the
server is never asked who your contacts are.

**The server learns the audience.** It must: it delivers to the devices in it.
Both WhatsApp and Signal accept the same leak. `threat-model.md` §5 gains it.

**Expiry is 24 hours and the client enforces it.** The server drops the row and
the blob on the same deadline, which is what the existing expiry sweep is for,
but the honest statement is that a decrypted status already on a device is that
device's, and the screen says so rather than implying a remote delete.

**View receipts are their own setting**, not a rider on read receipts, and they
are coalesced and jittered for the reason in decision 3.

**Amended 2026-12-17 (#493): a status's media is an Oxy file.** The status
body stays inline (`statuses.payload`), and a photo or video it shows is sealed
on the device and uploaded to the poster's Oxy files exactly as a chat
attachment is (ADR 0005); the envelope names the file. Allo's blob store, the
"ordinary blob" above, is deleted, and so is the archive key: the transfer key
now receives the history a device's own account sends it (ADR 0003 §4) and a
status key.

## Decision 3: presence is a subscription, and it is reciprocal

Signal and iMessage expose no online indicator at all, and the published abuse
of the ones that do is severe — an online dot polled once a second reconstructs
sleep schedules, and correlating two accounts' dots infers who is talking to
whom. Allo already emits `presence` on the socket to every account that shares
any conversation with you, ignores `privacy_show_online_status` entirely, and
has no test.

We keep presence, and we make it cost something to abuse:

- **Reciprocal.** An account that does not publish its own presence does not
  receive anybody else's. This is WhatsApp's rule and it cannot be retrofitted
  later without taking a feature away from people who already have it.
- **A viewport subscription, not a graph broadcast.** A client says which
  accounts it is showing; the server answers for those and pushes changes for
  those. The current "fan out to every co-member of every conversation" is
  what does not scale and what feeds the scraper.
- **Derived from a TTL, not from a disconnect.** Online is a Redis key with a
  heartbeat behind it; offline is that key expiring. A disconnect event lies
  during a network flap and during every ECS rollout.
- **Blocked accounts see nothing and are seen by nothing.**
- **Last seen is coarse.** Minute granularity, and never for an account that
  publishes no presence.

**Receipts are hardened in the same change**, because they are the same oracle
with a better resolution: `delivered` is emitted on a jittered, coalesced
schedule rather than immediately, a receipt naming an event this device never
saw is discarded instead of acknowledged, and receipts are refused for accounts
that are not members of the conversation.

## Decision 4: a control message an old client meets is ignored, not broken

Today an `AppMessage` with an unrecognised `t` is decoded as a failure and
drawn in the timeline as an undecryptable bubble. Every kind this ADR adds
would therefore litter the conversations of every device that has not updated
yet.

So before any new kind ships, the envelope grows an ignorable-control
convention: a message whose `t` is unknown **and** whose shape marks it as
control is recorded and projected as nothing at all. This lands first, on its
own, so that the clients in the field learn to ignore before there is anything
to ignore.

## Decision 5: WebRTC does not live in `@allo/core`, and the seam is an adapter

The SDK cannot own the media, and it must own everything else about a call.

`@allo/core` is headless by construction: it runs in Node under `vitest`
against the fake server, and that is what makes the MLS paths, the outbox and
the sync engine testable at all. `RTCPeerConnection` does not exist there, and
neither does a microphone. So the call service splits the way every other
platform difference in this SDK already does — storage, secrets, the session
and the people directory are all injected — and the media is one more injected
adapter.

**`@allo/core` owns everything that is not platform-specific**, because all of
it is either protocol or security:

- the client state machine (`idle → ringing → connecting → active → ended`),
  reconciled against the server's, which is the authority on who answered;
- the HTTP calls, and signalling as encrypted `call` messages carried by the
  same outbox and sync path as any other message, so they inherit its
  ordering, retries and end-to-end encryption instead of reimplementing them;
- **the DTLS fingerprint check.** The fingerprint arrives inside the encrypted
  offer/answer. Core refuses a description without a fingerprint; WebRTC
  verifies its peer certificate against that authenticated SDP. There is no
  second fingerprint comparison in application code;
- per-sender group keys, distributed through MLS and bound to the authenticated
  envelope sender instance, which must currently be joined to the call. This
  phase ends the call on any MLS epoch change; a new call uses fresh keys.
- `CallView`, and the `call_log` message written when it ends.

**The app owns what cannot be anywhere else**: the `RTCPeerConnection` or the
LiveKit `Room`, the microphone and camera tracks, audio routing, and the
platform's own call UI (CallKit, Telecom).

The seam is one interface, `CallMediaAdapter`, supplied at construction like
`storage` and `secrets`. It is deliberately DUMB: every decision — whether the
call is relay-only, when to rotate a key, when candidates go out, which
fingerprint is acceptable — stays in core, and the adapter executes and
reports. A wide adapter is where this kind of code rots, so the interface
carries no policy.

A client built without one can still ring, be rung, decline and end; it simply
carries no audio. The app supplies its WebRTC/LiveKit adapter; headless tests
can omit it. Group calls refuse to start without an encrypted room adapter.

**Why not the alternatives.** Putting the state machine in the app duplicates
it per platform and moves the fingerprint check out of the one place it can be
got right once. Putting WebRTC into core behind an optional peer dependency
makes core untestable in Node, which is the property the whole package is
built around — it is what `matrix-js-sdk` does and what people complain about.
A separate `@allo/calls` package would be a sixth workspace package with its
own build and version for one consumer.

**One implementation, not two.** The frontend already targets web and native
from a single codebase, and `@livekit/react-native` registers the WebRTC
globals, so `lib/calls/` is written once; only registering those globals and
the audio session need a platform file.

**Platform encryption interoperability is an explicit verification boundary.**
The installed RN provider defaults to PBKDF2 even for byte-array keys; importing
those bytes as HKDF in the web provider creates incompatible keys. Allo uses
the same hexadecimal encoding of each random 32-byte sender key as the
PBKDF2 passphrase on both platforms, with AES-128 and the SDK's shared salt.
A refused native key installation fails the call before publication. Neither
platform falls back to plaintext. The older blanket claim that web/native
necessarily derive different keys is superseded by this explicit configuration.

[Upstream issue #88](https://github.com/livekit/react-native-webrtc/issues/88)
remains open as checked on 2026-10-15: it reports iOS-to-Android video decode
failure with E2EE on older SDKs. Web SFU verification does not settle that
hardware-specific report. Physical iOS↔Android and web↔native decode tests,
including audio, remain required before claiming native group video operational.

## Consequences

- The server gains three metadata surfaces it did not have: call sessions,
  status audiences, presence. Each is written into `threat-model.md` §5 in the
  change that builds it, and none of them is a key.
- `privacy_show_online_status` and the `blocks` table stop being written and
  never read. Presence, status and calls all consult them, and the privacy
  screens stop saying "nothing acts on this yet" for the settings that now act.
- The frontend's `lib/phase2/` stores are replaced by SDK-backed hooks in the
  order the platform lands, and each file's "what a transport must supply"
  header is deleted with the store it describes.
- TURN and the native call UI are the two places this design needs something
  the repository cannot provide: a relay with a bill attached, and a dev build
  carrying CallKit and Telecom. The relay now has a dedicated EC2/EIP and TLS
  443 endpoint in oxy-infra (`allo-turn.tf`), keeping its traffic, quotas and
  credential custody independent of the shared SFU. It is prepared for manual
  deployment, not applied. See `../platform/turn-connectivity.md` for actual
  coturn/browser verification and remaining external gates. Native ring remains
  CallKit and Android Telecom in a development build, with the Play Console
  declaration that implies.
- `privacy_relay_calls` joins `privacy_show_online_status` and
  `privacy_status_view_receipts` as a setting the platform actually acts on.

## What this ADR does not decide

Federation of any of the three. Status replies. Call recording, which is
deliberately not a feature. Calls between an Allo account and a phone number,
which is not a thing this platform has.

## Native incoming-call implementation (October 2026)

Incoming calls now have a dedicated push channel per enrolled instance. The
normal notification registration remains independent: an APNs alert token is
not a PushKit token. `PUT/DELETE /v1/instances/me/call-push` use the existing
instance signature plus Oxy session. Claiming a rotated token atomically removes
its previous binding, including a previous account on the same installation;
revocation clears both channels. The token is a protected database column.
Migration `0012_native_call_push` is additive and must run before the new image.

The ring worker leases pending participant rows with `SKIP LOCKED`, retries
transient provider failures, and stops sending after the ring deadline. Delivery
is at least once: both native implementations deduplicate call IDs and retain
short-lived terminal tombstones. APNs receives `voip`, the `.voip` topic and
expiration zero only for incoming rings. Android receives high-priority data-only
FCM; ordinary messages continue through Expo's existing notification service.
Terminal hints use ordinary background APNs/FCM, never a second VoIP push. These
hints are best effort; the native deadline and authenticated SDK reconciliation
remain necessary when background notifications are throttled.

The local Expo module is `packages/frontend/modules/allo-native-calls`. An iOS
AppDelegate subscriber starts PushKit before JavaScript and reports calls to
CallKit immediately. Android's native FCM service delegates non-call messages to
Expo and registers incoming calls with a self-managed `ConnectionService`; a
`phoneCall` foreground service owns the call notification. Answering enables the
microphone foreground type after user interaction. Notification actions target
an Activity directly rather than a prohibited notification trampoline. Android
requires API 26 or newer for this implementation.

Native storage contains only routing IDs, deadlines, the push token and pending
OS actions. It contains no Oxy bearer, identity secret, decrypted message, SDP or
media key. A generic `Allo` caller label protects lock-screen identity. Oxy cold
restore and the enrolled Allo instance must be ready before an action executes.
`calls.restoreIncoming(id)` reads current server state, rejects cancelled,
expired, revoked and other-device answers, and recovers an already-acknowledged
encrypted offer from the encrypted local event store. The server serializes
answer/decline on the call row and replays an answer from its winning device.
Native action timeouts fail the OS action and retain an end intent for recovery.
Pending handoffs expire after the call's 24-hour operational retention window.

Call routes reached from native handoffs, incoming banners or the active-call
pill carry `incomingCallId`; they never dial when state is absent. Explicit
outgoing calls and history callbacks remain the dialler entry points. Account
changes immediately retire the local binding, and cleanup is conditional on the
old instance so a late cleanup cannot erase the new account's binding. Session
gaps stop the client without deleting its keys.

### Configuration and release validation

- Use a native development/production build, not Expo Go. Run Expo prebuild to
  autolink the local module and apply `plugins/withNativeCalls`.
- iOS needs the app's push entitlement, `voip`, `audio` and remote-notification
  background modes, a matching Apple provisioning profile, and existing
  `ALLO_APNS_*` credentials. `ALLO_APNS_TOPIC` remains the bundle identifier;
  the sender appends `.voip` for the call token only. Match sandbox/production
  APNs to the provisioning environment. Native CallKit audio activation is
  forwarded to the existing LiveKit WebRTC audio session.
- Android needs the app's real `google-services.json` and existing backend
  Firebase credentials from the same project. Expo Notifications is built from
  source so the local FCM subclass has a version-matched dependency. Permit
  notifications and full-screen call notifications where Android requires it.
- Test signed release builds on physical iOS and Android phones: terminated
  process, locked screen, delayed Oxy restore, answer/decline, cancellation,
  two-device answer race, token rotation, account switch/sign-out, unavailable
  network, duplicate/late push, and normal message notifications. A force-stop
  chosen in Android settings suppresses FCM until the user reopens the app.
- No physical phones or Xcode were available during this implementation. Unit,
  database and Android compiler checks do not establish APNs/FCM delivery,
  lock-screen audio, OS policy acceptance or physical closed-app behavior. Keep
  this feature pending device/provider validation until that matrix passes.

Native platform requirements were checked against Apple's
[PushKit incoming-call guidance](https://developer.apple.com/documentation/pushkit/responding-to-voip-notifications-from-pushkit)
and Android's [ConnectionService contract](https://developer.android.com/reference/android/telecom/ConnectionService).

Local verification on the cumulative managed-team foundation: 62 backend
call/push tests, 19 managed-team/schema tests over real PostgreSQL, six core call
tests (including an encrypted offer recovered after restart), and 14 frontend
handoff/session/route tests. TypeScript builds and scoped Biome/Expo ESLint pass.
Android Expo prebuild, `:allo-native-calls:compileDebugKotlin` and
`:app:processDebugMainManifest` passed; the merged manifest contains API 26,
one Allo FCM handler replacing Expo's handler, the protected Telecom service,
and `phoneCall|microphone`. The iOS JavaScript/Hermes export passed. This is
**not an iOS Swift/Xcode build, APK device test or provider delivery test**.


## Implemented media and verification (2026-10-15)

The call route uses Bloom video slots with a muted HTML video on web and
`RTCView` on native. One account-scoped web audio host stays mounted across
navigation and minimisation; video previews never also play audio. Browser
autoplay denial exposes an explicit enable-audio action. Views detach streams
without stopping tracks; the adapter alone stops capture and closes media.

Capture preparations carry a generation token, so a permission prompt resolved
after end, replacement, or account retirement stops its resulting tracks.
Streamless `ontrack` events are projected, duplicate tracks deduplicate, and
candidates preserve their SDP mid/m-line. Connection failure ends the call;
a temporary disconnect gets a 20-second grace period on P2P. Native call ring
and audio activation remain owned by the existing native bridge.

Groups join the existing signed SFU ticket endpoint with per-instance E2EE.
There is no auto-subscription: a remote publication must advertise encryption
and have an authenticated joined sender's key. A different account answering
does not dismiss a remaining group's ring. Any MLS epoch change closes media
immediately, informs the server, and displays a localized restart notice. This
includes routine MLS self-updates; seamless in-call membership rotation is not
implemented. Old tickets, pending capture and late keys cannot resurrect the
closed call.

Reproducible browser verification:

```sh
bun install --frozen-lockfile
bunx playwright install chromium
bun run test:call-media:browser
# Optional real local SFU, using a downloaded official LiveKit server binary:
ALLO_CALL_LIVEKIT_BINARY=/absolute/path/livekit-server bun run test:call-media:browser
```

`ALLO_CALL_CHROMIUM_PATH` optionally selects an installed Chromium. The runner
uses fake camera/microphone input with real browser peer connections, actual
adapter and actual React video rendering; artifacts go under
`.local/call-media-browser/`. It binds the test SFU to localhost ports
55912–55914 with a development-only key and stops it afterward.

Measured: both P2P directions render 640-pixel video; remount keeps capture
alive and end stops tracks. Two Chromium clients through LiveKit 1.13.10
render encrypted video both directions, no key yields no subscription, a
wrong key yields zero decoded video, and an unencrypted third publication is
rejected even when its identity has a key. MLS tests cover three recipients,
identity binding, epoch closure and a delayed ticket. Web export, iOS Hermes
export and TypeScript checks are source/build evidence, not device evidence.
No physical devices, Xcode build, APNs/FCM delivery, production TURN network,
or deployment was validated by the video task.
