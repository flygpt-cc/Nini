# Image attachments and uploads

Status: contract frozen 2026-12-03; service + web landing in N85/N86, mobile in N87.
This document is the single definition of the image path. The protocol version stays
`v1`: every addition below is optional and backward compatible.

## Why an upload route

A prompt carries `attachments[]`, but a chat bubble does not carry megabytes of
base64 through the event stream. Images are stored once, outside the repository,
and referenced by an opaque id:

```
~/.nini/uploads/<sha256>.<ext>
```

(`NINI_HOME/uploads/`; the id `up_<sha256[:24]>` resolves back to that file.)

Nothing is written into the user's project. The daemon remains the only state
owner; deleting the workspace deletes its images with it.

## Routes (direct transport)

```
POST /api/uploads?name=<urlencoded filename>
Authorization: Bearer <token>
Content-Type: image/png | image/jpeg | image/webp | image/gif
Body: raw bytes (≤ 10 MiB)
→ 200 { "id": "up_...", "name": "shot.png", "mime": "image/png",
        "size": 123456, "sha256": "...", "width": 1280, "height": 800 }
```

```
GET /api/uploads/{id}?token=<token>
→ image bytes, Content-Type from the stored MIME,
  Cache-Control: private, max-age=31536000, immutable
```

`width` / `height` are optional: the service fills them when it can read the
header, the client may omit them. They exist only to reserve layout space before
the image loads.

Errors:

| HTTP | `code` | When |
| --- | --- | --- |
| 400 | `invalid_image` | magic bytes disagree with the declared MIME, or the format is not png/jpeg/webp/gif |
| 400 | `invalid_name` | the name is path-like (`.` / `..`) |
| 413 | `too_large` | body exceeds 10 MiB |
| 404 | `upload_not_found` | unknown id |
| 401 | `unauthorized` | missing or rotated token |

SVG is **rejected on purpose**: it is scriptable, and the console renders the
bytes inline.

### Storage and ids

- `sha256` is computed over the raw bytes; the id is `up_<sha256[:24]>` and the
  file is `<sha256>.<ext>`. Uploading the same bytes twice returns the same id
  and writes nothing new.
- Writes are atomic: temp file in `uploads/`, `fsync`, `rename`.
- The original filename is kept as metadata (display only); it never becomes a
  path.
- `GET` resolves `{id}` through a strict `^up_[a-z0-9]{1,64}$` check and serves
  only files under `uploads/`.

### Implementation notes (N85, server)

- Accepted `Content-Type` values are exactly `image/png`, `image/jpeg`,
  `image/webp`, `image/gif`; a parameter suffix (`; charset=…`) is ignored.
  The stored extension is `png`, `jpg`, `webp`, `gif`.
- Magic signatures: PNG `89 50 4E 47 0D 0A 1A 0A`; JPEG `FF D8 FF`; GIF `GIF87a`
  / `GIF89a`; WebP `RIFF????WEBP`. A body whose signature disagrees with the
  declared type, and every SVG, is `400 invalid_image`; an empty body is
  `400 invalid_image` too.
- Filename: the last path segment (both `/` and `\` separators), control
  characters removed, trimmed, at most 200 chars. Missing/blank becomes
  `image.<ext>`; `500+` chars are truncated rather than rejected; only `.`/`..`
  is `400 invalid_name`. The name is stored as metadata and never used as a path.
- `id` lookup scans `uploads/` for `<sha256>.<ext>` whose stem starts with the
  id suffix. Symlinks are refused and the resolved file must sit directly in
  `uploads/`; a malformed id and a missing/escaped file both answer
  `404 upload_not_found` (nothing about the filesystem leaks).
- `GET` headers: `Content-Type` from the extension, `Cache-Control: private,
  max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`.
- Writes use `os.link` as create-if-absent, so two concurrent uploads of the
  same bytes cannot replace each other; the directory is `0700`, files `0600`.

## Prompt shape

```json
{
  "text": "what is wrong with this screen?",
  "attachments": [
    {
      "type": "image",
      "id": "up_1a2b3c4d5e6f7a8b9c0d1e2f",
      "name": "shot.png",
      "mime": "image/png",
      "size": 123456,
      "sha256": "…",
      "width": 1280,
      "height": 800
    }
  ]
}
```

The runtime stores the attachment twice, for two different readers:

1. `messages.data.attachments` — the durable record used when rebuilding the
   provider transcript;
2. a `file` part (`state` = the attachment object) — what the UI renders.

Both are written before the turn starts, so a failed provider call still shows
the image the user attached.

## Relay transport

A relay client cannot reach the HTTP surface of the daemon, and the relay does
not proxy binary uploads. For relay connections the image travels inside the
prompt as base64:

```json
{ "type": "image", "name": "shot.png", "mime": "image/png",
  "size": 123456, "data": "<base64, no data-URI prefix>" }
```

Limits: **1.5 MiB per image, at most 2 images** (base64 adds 33 %, the relay
frame budget is 8 MiB, and the prompt must stay well below it). Direct mode
allows **4 images, 10 MiB each**.

A `data` value and an `id` are mutually exclusive; when both appear the service
prefers `id`.

## Model input

The agent turns image attachments on the **newest user message** into OpenAI
content parts:

```json
[
  { "type": "text", "text": "what is wrong with this screen?" },
  { "type": "image_url",
    "image_url": { "url": "data:image/png;base64,…" } }
]
```

- Only the newest user message carries images. Older attachments stay in the
  history as thumbnails, but are not re-sent on every turn: a long session must
  not accumulate an unbounded vision bill.
- Text-only messages keep the existing `content: "…"` string, byte for byte.
- If a provider rejects images (`400` / `model_not_found`), the turn fails with
  the provider's message; Nini does not silently drop the image.
- Images are not counted by the character budget. The practical cap is the
  per-message limit above.

## Privacy

- Bytes live under `NINI_HOME/uploads/`, mode `0600`, never in the project tree.
- `GET` requires the workspace token; there is no public URL.
- The relay never sees an upload in direct mode. In relay mode it sees the
  encrypted base64 payload like every other business frame.
- No thumbnailing service, no external CDN, no telemetry.

## Cleanup

V1 keeps every uploaded file referenced by a message. Orphans (uploaded, never
sent) are candidates for a future `nini gc`: scan `messages.data.attachments`
and `parts.state`, delete unreferenced files older than 24 h. Do not delete on
workspace boot; a client may be mid-compose.

## Client expectations

- Web / desktop: attach button, paste from clipboard, drop an image file;
  thumbnail chips before send; thumbnails in the bubble; click to enlarge.
- Mobile: photo library / camera, upload on select, thumbnail in the bubble.
- TUI: `@image.png` remains a path reference; uploading is out of scope for the
  terminal.
- Mock / demo mode: uploads are disabled with a readable notice, never faked.
