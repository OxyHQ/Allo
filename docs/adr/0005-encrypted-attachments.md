# ADR 0005: Photos, videos and files in a chat, end to end, on Oxy files

Status: Accepted (feature approved by the owner, 2026-12-12, with the binding decision that attachments use Oxy files
exactly as every Oxy app does). Extends ADR 0003 (the engine, the MLS application message) and replaces its 8.5 for the
Bloom path. Bound by `docs/platform/threat-model.md`.

## Resumen para el dueño

1. En un chat se mandan **fotos, vídeos y cualquier archivo**, cifrados de extremo a extremo, en la app Allo y en el chat
   de Mention (las dos con las pantallas de AlloSDK).
2. Se eligen con **el mismo selector de Oxy** que usa Mention (`FileManagementScreen`), en un modo que devuelve el archivo
   del dispositivo sin subirlo. Una foto o un vídeo se **codifica primero** con la calidad de subida de la app (Estándar,
   HD), **después se cifra**, y solo entonces se sube.
3. Cada archivo tiene **su propia clave aleatoria** (AES-256-GCM) que viaja **solo dentro del mensaje MLS**, con una
   miniatura JPEG pequeña y un BlurHash. El servidor de Allo no ve ni el archivo ni la clave.
4. Lo cifrado se guarda en **Oxy files** como un archivo **privado y cifrado** del remitente: Oxy no hace variantes ni
   miniaturas, no lo sirve por la CDN pública, y solo lo entrega a una cuenta con sesión que tenga su id. Sin la clave del
   mensaje son bytes sin sentido.
5. Lo que el servidor sabe: que una cuenta subió un archivo de cierto tamaño a cierta hora, y quién lo descargó. No sabe
   qué es, cómo se llama ni a qué conversación pertenece.
6. Límite: **100 MB** por archivo, ya codificado. Sin caducidad: el archivo vive en el Oxy files del remitente hasta que
   lo borre.
7. Los clientes de antes ignoran el mensaje nuevo en silencio (no muestran error): no es un cambio incompatible.

## 1. The decision

An attachment is three things:

- **The bytes**, encoded at the host's upload quality (images and videos; anything else as it is), sealed on the device
  under a fresh 32-byte key (2), and uploaded as an Oxy file of the sender's: private, `encrypted`, mime
  `application/octet-stream`, a neutral name (4).
- **The message**, an MLS application message of kind `attachment` (3) carrying the Oxy file id, the key, the sizes, the
  real name and type, the dimensions, a small JPEG thumbnail and a BlurHash. The key never exists outside such messages
  and the devices that sent or received them.
- **The opened copy**, decrypted on the receiving device into a file the app owns (a `blob:` URL on the web, a file in the
  app's cache on Android) only while the conversation shows it, and released after (5).

Oxy files is the store, as the owner decided: one storage, one picker, one upload path for every Oxy app, with E2E on
top. It is the only one: Allo's own blob store (`/v1/blobs`), kept for the legacy TypeScript client and the history
archive, was deleted with its tables once neither had a caller (#493, 2026-12-17).

**Statuses use Oxy files exactly as chats do.** When status updates are built (ADR 0002), a status's photo or video is
sealed on the device under its own key and uploaded as an Oxy file of the poster's, by this same mechanism (2, 4); the
status envelope names the file (`statusMediaSchema.fileId` in `@allo/shared-types`), as the `attachment` message does.
One mechanism for every file a person sends: Allo has no store of its own, and nothing brings one back.

## 2. The cipher

The engine (`packages/engine/src/file.rs`, ops `fileKey`, `fileSeal`, `fileOpen` in `api.rs`) seals a file a chunk at a
time, so no host ever holds a large file whole or pushes it through the JSON binding in one string:

- **Key**: 32 random bytes from the engine's provider (`fileKey`), one per file, never reused.
- **Chunks**: the plaintext is cut into chunks of `chunk` bytes (1 MiB by default; the message says which), the last one
  shorter and possibly empty (an empty file is one empty chunk). Each is sealed with AES-256-GCM (the same AEAD the engine
  seals its state with), additional data `allo-file-v1`, and nonce `0x000000 || be64(index) || last` with `last` = 1 on
  the final chunk only: the STREAM construction (Hoang, Reyhanitabar, Rogaway, Vizár). A sealed chunk is its plaintext
  plus a 16-byte tag; the file's ciphertext is the sealed chunks back to back.
- **What it guarantees**: a wrong key, any changed byte, a chunk moved, dropped or repeated, and a file cut short at a
  chunk boundary all fail to open (`decrypt`). The message carries the ciphertext's exact size, so the receiver knows the
  number of chunks and which is last before it reads one. No separate digest is needed: every chunk is authenticated
  under a key only the conversation has.
- **The binding**: a call carries one chunk as base64 (at most 8 MiB, enforced by the engine). The host reads a slice of
  the encoded file (`FileBytes.read`), seals it (`MlsEngine.fileSeal`), and appends it to a file it owns
  (`FileWriter`); opening is the same in reverse. Bloom's `FileBytes`/`FileWriter` are the only byte-level file I/O the
  SDK uses.

Tests: `packages/engine/tests/file.rs` (round trip at chunk boundaries and empty files; wrong key; flipped ciphertext and
tag bits; chunks swapped and dropped; truncation; a last chunk opened as not last) and `MlsEngine.test.bloom` over the
wasm binding.

## 3. The message

A new kind of the Bloom path's application message (`AlloChat.bloom`), JSON, `v: 1`:

```json
{
  "v": 1,
  "t": "attachment",
  "file": {
    "id": "<Oxy file id of the ciphertext>",
    "key": "<32 bytes, base64>",
    "chunk": 1048576,
    "size": 2345678,
    "plain": 2345614,
    "kind": "image",
    "mime": "image/jpeg",
    "name": "IMG_0042.jpg",
    "width": 1600,
    "height": 1200,
    "duration": 0,
    "thumb": "<JPEG, base64>",
    "blurhash": "LEHV6nWB2yk8pyo0adR*.7kCMdnj"
  },
  "body": "optional caption"
}
```

- `kind` is `image`, `video` or `file` (from the encoded file's MIME type), and decides only how the bubble draws it.
- `size` is the ciphertext's length, `plain` the plaintext's; `chunk` is 1 KiB to 8 MiB. A receiver refuses a message
  whose numbers do not agree (`size` must equal `plain` + 16 × chunks) and shows it as an attachment it cannot open.
- `width`/`height` (pixels, upright) and `duration` (seconds) when known; `0` otherwise.
- `thumb` is a JPEG at most 240 px on its longer side, at most 48 KiB of base64, absent when none could be made (a
  generic file). `blurhash` is 4 × 3 components from the thumbnail, absent with it. Both are inside the encrypted message
  and nowhere else: the server never stores a preview.
- `name` and `mime` are the real ones (the Oxy file's are neutral). `body` is a caption (up to 4096 characters).

**Older clients.** A Bloom client before this one drops an application message whose `t` it does not know without a
word (no "could not decrypt" row): it ignores the attachment and loses nothing it could have shown. The legacy
TypeScript client (`@allo/core`, since deleted in #475) never read the Bloom path's conversations. So the kind is additive: no change to the
engine's ABI (three new ops on the same JSON boundary), to Allo's API, or to an existing message.

A whole message stays far below the event cap (`MAX_EVENT_PAYLOAD_BASE64_LENGTH`, 1 MiB of base64): the thumbnail is
the only large field.

## 4. Where the bytes live: Oxy files

- **Upload**: the ciphertext file goes up with `uploadEncryptedOxyFile` (OxyServices), the multipart `POST
  /assets/upload` or, above its cap, the large upload, with `encrypted=true`. Oxy stores it `private`, forces
  `application/octet-stream`, keeps `metadata.encrypted` as a server-owned key no caller can set or clear, runs no
  variant, probe or thumbnail job, and never serves it from the public CDN. Its name is neutral
  (`allo-<random>.bin`), so Oxy's large-upload type filter and its metadata learn nothing.
- **Download**: a private encrypted file is readable by any signed-in Oxy account that has its id (bytes are ciphertext),
  under Oxy's usual supervision, block and restriction rules; never anonymously. The receiver asks `GET /assets/:id/url`
  for a short-lived media-token URL and fetches it into a file it owns (`FileBytes.fetch`).
- **Picking**: the same `FileManagementScreen` as Mention, in its hand-off mode: a file from the device comes back as a
  local document (nothing uploaded); a file already in the person's Oxy files is fetched to the device and then sealed
  and uploaded like a new one, so the chat never points at plaintext in Oxy.
- **Order**: pick → encode at the host's level (`encodedForUpload(document, quality:)`; Allo: `alloUploadLevel()`,
  Mention: `MentionUploadQuality.shared.level()`) → thumbnail and BlurHash from the encoded file → seal → upload → send
  the message. Only ciphertext leaves the device.
- **The SDK owns the path once.** AlloSDK's `AlloChat` runs the order above and the opening; the host hands it its Oxy
  session as `AlloAttachmentsHost` (the picker view, the encoder at its level, the upload, the URL of a file id, the
  delete), so Allo and Mention differ only in their account and their quality setting.

## 5. Limits, opening and release

- **Size**: 100 MiB per attachment after encoding (the SDK refuses more, with the reason on screen). Oxy's multipart path
  takes up to its cap and the large upload the rest; the engine is called once per MiB.
- **Opening**: a photo opens on its own when its bubble shows (the thumbnail, else the BlurHash, stands in meanwhile, as
  Bloom's skeleton would); a video or a file opens when tapped. The ciphertext is fetched into a file the app owns,
  opened chunk by chunk into another, and the ciphertext copy is released at once. The opened copies are held in memory
  by the conversation (at most 24; the oldest released first) and all released when it closes. A file the person wants
  to keep is saved with `FileBytes.save`.
- **Failure**: an upload that fails leaves nothing sent; an upload that succeeded before the message failed is deleted
  from Oxy. A file that cannot be fetched or opened shows "Couldn't open this attachment" with a retry.

## 6. Deletion and expiry

The ciphertext is the sender's Oxy file: it counts toward their Oxy storage and has no expiry, like everything else
they keep there. Deleting it in Oxy files makes the attachment unavailable to everyone ("This attachment is no longer
available"); the key in old messages then opens nothing. Delete-for-everyone of a chat message is not on the Bloom path
yet; when it comes, deleting the message also deletes its Oxy file.

Open (the owner's call): a sealed file shows in the sender's Oxy files library as an opaque `allo-….bin` file, and the
picker's library would offer it too (choosing it re-seals ciphertext, harmless but useless). Oxy could leave files with
`metadata.encrypted` out of the library listing; their storage would then count toward the quota without a row to show.

## 7. What the server learns

- **Allo's server**: an MLS ciphertext the size of a message with a thumbnail (its 256-byte padding steps), as for any
  message. Nothing names the Oxy file.
- **Oxy**: the uploading account, the time, the ciphertext's size (the plaintext's to within 16 bytes per MiB), the
  neutral name, and each signed-in account that fetches it and when. Combined with Allo's timing, an operator holding
  both can guess that an upload and a message belong together, and who in a conversation opened it. Oxy does not learn
  the content, the real name, the type, the dimensions or the conversation.
- **Anyone with only the id** learns nothing more than Oxy does, and needs an Oxy session to fetch even that.

## 8. Alternatives

- **Allo's blob store** (`/v1/blobs`): a second storage with its own retention, and Bloom has no binary request body;
  the owner chose Oxy files. Deleted in #493.
- **`unlisted` Oxy files**: readable anonymously, refused for supervised senders; the additive `encrypted` flag keeps
  the file private.
- **One AEAD call over the whole file**: a 100 MB string through the binding on every platform; chunking costs nothing.
- **The thumbnail as a second encrypted file**: one more upload and fetch for a few kilobytes; inline it is instant.
