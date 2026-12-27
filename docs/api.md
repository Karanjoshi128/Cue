# Cue API (v1)

A token-authenticated API for creating, scheduling and publishing posts from a
script, without a browser. It covers every platform Cue supports, with one rule
for YouTube: see [YouTube posts wait for approval](#youtube-posts-wait-for-approval).

**Base URL:** `https://trycue.space/api/v1`

Everything is JSON in and JSON out. All examples assume:

```bash
export CUE=https://trycue.space/api/v1
export CUE_KEY=cue_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

---

## Authentication

Create a key in **Settings → API keys** (admins only). The full key is shown
**once**, at creation. Cue stores only its sha256, so it can't be recovered: if
it's lost, revoke it and create another.

Send it on every request:

```
Authorization: Bearer cue_...
```

- A key acts as **the admin who created it**, inside that admin's workspace.
  Posts it creates have that admin as their author.
- Every authentication failure (missing header, malformed, unknown key, revoked
  key) returns the same response, by design:

  ```json
  HTTP 401
  { "error": "Invalid or missing API key." }
  ```

- Revoking takes effect immediately. The Settings list shows each key's prefix
  and when it was last used.

---

## Errors

Every error has the same body:

```json
{ "error": "human-readable message", "details": [{ "path": "youtubeTags", "message": "..." }] }
```

`details` appears only on validation failures, one entry per failed field.

| Status | Meaning |
| --- | --- |
| 400 | Invalid body, query or header. Read `error` (and `details`). |
| 401 | Missing, unknown or revoked API key. |
| 403 | Allowed key, but refused: the workspace is suspended, API access is switched off for it, or a plan limit would be exceeded. `error` says which. |
| 404 | Not found, **or belongs to another workspace**. The two are deliberately indistinguishable. |
| 409 | The post's state doesn't allow this (for example, deleting a published post). |
| 413 | The body is over 1 MB. Files don't go in the request: see `POST /media/presign`. The connection can also close before you get this answer. |
| 429 | Too many requests. Wait the number of seconds in the `Retry-After` header, then send the same request again (with the same `Idempotency-Key`). Nothing was created. |
| 503 | `action: "now"` while Cue has publishing paused. Schedule the post instead; it goes out when publishing resumes. |
| 500 | Unexpected server error. The body never includes internals; safe to retry with the same `Idempotency-Key`. |

---

## Idempotency

`POST /posts` accepts an optional **`Idempotency-Key`** header (1-255
characters). A repeat request with a key already used **for the same client**
returns the original post's `{ id, status }` with **HTTP 200** and creates and
publishes nothing. The first request gets **201**.

This is what makes retries safe. Always send one for `action: "now"`: without
it, a retry after a network timeout would upload the video to the channel a
second time.

- It's safe under concurrency: several simultaneous requests with the same key
  produce exactly one post, and they all receive its id.
- The request body isn't compared. The key alone identifies the request, so
  derive it from something unique per video, such as the staging folder name.
- **A key is remembered for as long as its post exists**, which is
  indefinitely unless someone deletes the post. Reusing a key always returns
  that old post and publishes nothing, so give every video its own key.

---

## Endpoints

### `GET /clients`

The workspace's clients and their connected accounts. Use the account `id`s in
`POST /posts`.

```bash
curl -s "$CUE/clients" -H "Authorization: Bearer $CUE_KEY"
```

```json
[
  {
    "id": "cmg...",
    "name": "Shorts Channel",
    "accounts": [{ "id": "cmh...", "platform": "YOUTUBE", "displayName": "YouTube channel" }]
  }
]
```

`platform` is `LINKEDIN`, `INSTAGRAM` or `YOUTUBE`. Access tokens are never
returned by any endpoint.

### `POST /media/presign`

A short-lived (5 minute) URL for uploading a file **directly to storage**. The
file never passes through Cue, so there's no request-size limit (max 512 MB per
file).

"Storage" is the workspace's own bucket if an admin has connected one in
Settings (Cloudflare R2 or any S3-compatible service), otherwise Cue's. Either
way `url` is the file's public address, which is where the platforms fetch it
from when the post goes live. Server-side callers aren't affected by the
bucket's CORS policy; only browsers are.

```bash
curl -s -X POST "$CUE/media/presign" \
  -H "Authorization: Bearer $CUE_KEY" -H "Content-Type: application/json" \
  -d '{"filename":"short.mp4","contentType":"video/mp4","size":31457280}'
```

```json
{
  "uploadUrl": "https://<bucket endpoint>/posts/2f0c...e1.mp4?X-Amz-Signature=...",
  "contentType": "video/mp4",
  "storageKey": "posts/2f0c...e1.mp4",
  "url": "https://.../posts/2f0c...e1.mp4",
  "type": "VIDEO",
  "sizeBytes": 31457280
}
```

Accepted types: images (JPEG, PNG, GIF, WebP, HEIC/HEIF, AVIF), videos (MP4,
MOV, WebM, M4V, AVI, MKV, MPEG) and documents (PDF, DOC/DOCX, PPT/PPTX).
Anything else, including SVG and HTML, is refused with `400`. If `contentType`
is empty or `application/octet-stream`, the type is taken from the filename's
extension.

Then `PUT` the raw bytes to `uploadUrl` with **`Content-Type` set to the
`contentType` in the response**, which is the type you declared unless Cue had
to work it out from the filename. Both the type and the `size` are signed into
the link: a different `Content-Type`, or a body that isn't exactly `size`
bytes, gets `403` from storage. Most HTTP clients set `Content-Length` from the
file for you.

```bash
curl -s -X PUT "$UPLOAD_URL" -H "Content-Type: video/mp4" --data-binary @short.mp4
```

`type` is derived from the content type: `VIDEO`, `IMAGE`, or `DOCUMENT` (PDF,
PPT, DOC). Documents also get a `title` (the original filename). Pass
`{ type, url, storageKey, title?, sizeBytes }` from this response as a `media`
item, with `url` and `storageKey` exactly as returned: a post whose media
isn't an upload from this workspace's storage is refused with `400`.
`sizeBytes` is optional. For files in Cue's storage, Cue reads the real size
from storage when the post is saved, and that is what counts toward the
workspace's storage allowance.

On a plan with a storage allowance, a presign that would take Cue-hosted media
past it is refused with `403`. A workspace's own bucket isn't counted.

### `POST /posts`

Creates a post and, depending on `action`, schedules or publishes it.

```bash
curl -s -X POST "$CUE/posts" \
  -H "Authorization: Bearer $CUE_KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: short-2026-10-01-a1b2" \
  -d @post.json
```

```json
{
  "clientId": "cmg...",
  "accountIds": ["cmh..."],
  "body": "Full YouTube description. Up to 5000 characters for YouTube-only posts.",
  "firstComment": "Shot on a phone over 6 hours. Full settings: https://example.com/timelapse",
  "title": "How a timelapse is made",
  "youtubePrivacy": "public",
  "youtubeTags": ["timelapse", "shorts", "behind the scenes"],
  "youtubeCategoryId": "24",
  "media": [{ "type": "VIDEO", "url": "https://.../posts/2f0c...e1.mp4", "storageKey": "posts/2f0c...e1.mp4" }],
  "scheduledAt": "2026-10-01T18:30:00+05:30",
  "action": "schedule"
}
```

Response: `{ "id": "...", "status": "SCHEDULED" }`, with **201** when created and
**200** on an idempotent replay.

| Field | Type | Notes |
| --- | --- | --- |
| `clientId` | string | From `GET /clients`. 404 if it isn't in your workspace. |
| `accountIds` | string[] | 1 to 50. **Every id must belong to `clientId`**, or the request is rejected (400) rather than posting to fewer accounts than asked. |
| `body` | string | Caption / YouTube description. 1-5000 chars, but **3000 max if any target isn't YouTube**. |
| `firstComment` | string? | Commented under the post once it's live, on YouTube and Instagram. Max 2200 chars after trimming; empty means none. See [below](#first-comment). |
| `title` | string? | YouTube title, max 100. **Required when a YouTube account is targeted**, except for drafts. |
| `youtubePrivacy` | `"public"` \| `"unlisted"` \| `"private"`? | Default `public`. |
| `youtubeTags` | string[]? | See [YouTube tags](#youtube-tags). |
| `youtubeCategoryId` | string? | Numeric id, e.g. `"24"`. Default `"22"`. See [categories](#youtube-categories). |
| `media` | object[]? | Up to 20 items from `/media/presign`, `url` and `storageKey` exactly as returned. YouTube needs a `VIDEO` item, except for drafts. LinkedIn takes one MP4 `VIDEO` on its own (no images beside it), or up to 20 images. |
| `scheduledAt` | string \| null? | ISO-8601 **with a timezone** (`Z` or `+05:30`). A bare local time is rejected. Required when `action` is `schedule`. |
| `action` | `"draft"` \| `"schedule"` \| `"now"` | See below. |

It also accepts the composer's LinkedIn-only fields, `link`, `poll` and
`overrides`, which the pipeline won't need.

**`action`:**

- `draft`: saved, never published. Title/video requirements are skipped.
- `schedule`: published by the publish sweep, which runs **every 5 minutes**. It
  is a GitHub Actions cron, and GitHub can delay those, so allow up to ~15
  minutes after `scheduledAt`. A time already in the past publishes on the next
  sweep.
- `now`: published **inside the request**, which can take a while for a video
  (the file is fetched and uploaded to YouTube). Set your client timeout to at
  least **300 s**. The response reports where publishing landed: `PUBLISHED` on
  success. If the first attempt failed and a retry is queued, you get
  `PUBLISHING`, and the sweep retries it (up to 3 attempts total). Poll
  `GET /posts/:id` to see the outcome. A post that includes YouTube doesn't
  publish in the request: it
  [waits for approval](#youtube-posts-wait-for-approval).

`status` is one of `DRAFT`, `SCHEDULED`, `PUBLISHING`, `PUBLISHED`,
`PARTIAL` (some targets published, some failed), `FAILED`.

<a id="first-comment"></a>

**`firstComment`:**

- Posted by the same account, as a comment under the published post, on
  **YouTube** and **Instagram**. LinkedIn targets ignore it.
- It is posted by the **publish sweep**, the first one that runs at least
  **a minute after the post went live** (YouTube needs a moment after an
  upload). Expect it a few minutes after publishing, up to ~15 when GitHub
  delays the sweep. The same goes for `action: "now"`: the request publishes
  the post, and a later sweep adds the comment.
- **YouTube can't pin it.** The YouTube Data API has no way to pin a comment,
  so it appears as an ordinary comment. Pin it by hand in YouTube Studio if it
  should stay on top.
- Up to **3 attempts**, on later sweeps. A failed comment **never changes the
  post's or the target's status**: the post stays `PUBLISHED`, and the
  target's `commentError` says what went wrong (on YouTube, only to look in Cue).
- **Connect the account with comments on, once.** Comments need a permission
  that a normal connect doesn't ask for: YouTube `youtube.force-ssl` and
  Instagram `instagram_business_manage_comments`. Asking for them by default
  would put Cue's Google-verified `youtube.upload` consent screen back behind
  the "unverified app" warning for everyone. So it's opt-in: while signed in to
  Cue, open
  `/api/oauth/youtube/start?clientId=<client id>&comments=1` (and the same
  with `instagram` in place of `youtube`). The client id comes from
  `GET /clients`. That reconnects the account with the extra permission.
  Until then its comments fail, and the post in Cue says
  `Reconnect this account to allow comments:`. So does `commentError` on an
  Instagram target.
- On YouTube, each comment costs 50 units of the daily API quota (see
  [Limits](#retention)).

### `GET /posts/:id`

A post with each target's result. This is what you poll.

```bash
curl -s "$CUE/posts/$POST_ID" -H "Authorization: Bearer $CUE_KEY"
```

```json
{
  "id": "cmi...",
  "status": "PUBLISHED",
  "scheduledAt": "2026-10-01T13:00:00.000Z",
  "title": "How a timelapse is made",
  "firstComment": "Shot on a phone over 6 hours. Full settings: https://example.com/timelapse",
  "targets": [
    {
      "id": "cmj...",
      "platform": "YOUTUBE",
      "status": "PUBLISHED",
      "permalink": null,
      "externalPostId": null,
      "error": null,
      "publishedAt": "2026-10-01T13:02:11.000Z",
      "commentId": null,
      "commentError": null,
      "commentedAt": "2026-10-01T13:05:04.000Z"
    }
  ]
}
```

Target `status` is `SCHEDULED`, `PROCESSING` (uploading now), `PUBLISHED` or
`FAILED`. On failure, `error` holds the platform's message. Timestamps are UTC.

On a YouTube target, `permalink`, `externalPostId` and `commentId` are always
`null`, and `error` and `commentError` only say to look in Cue.

`firstComment` is `null` when the post has none. On each target, `commentId`
(Instagram's comment id) and `commentedAt` are
set once the [first comment](#first-comment) is posted, and `commentError`
holds the last failed attempt's message. All three stay `null` until then, and
always on LinkedIn targets. The post's `status` doesn't wait for the comment.

### `GET /posts?clientId=&status=&limit=&cursor=`

A list, newest first. Each post has its `id`, `status`, `approval`,
`scheduledAt` and `title`.

```bash
curl -s "$CUE/posts?clientId=$CLIENT_ID&status=FAILED&limit=50" -H "Authorization: Bearer $CUE_KEY"
```

- All parameters are optional. Empty ones (`?status=`) are ignored.
- `limit` is 1-100 (default 20). Values outside that range are rejected with
  400, not clamped.
- When there are more posts, the response has an **`X-Next-Cursor`** header.
  Send its value as `cursor`, with the other parameters unchanged, to get the
  next page. The last page doesn't have the header.
- A cursor keeps working when posts are added or deleted in between. One that
  can't be read is a 400.

Every post, 100 at a time:

```bash
#!/usr/bin/env bash
set -euo pipefail
CURSOR=
while :; do
  curl -sf -D headers.txt "$CUE/posts?limit=100&cursor=$CURSOR" -H "Authorization: Bearer $CUE_KEY"
  CURSOR=$(awk 'tolower($1) == "x-next-cursor:" { print $2 }' headers.txt | tr -d '\r')
  [ -n "$CURSOR" ] || break
done | jq -s add > posts.json
```

### `DELETE /posts/:id`

Only while the post is `DRAFT` or `SCHEDULED`.

```bash
curl -s -X DELETE "$CUE/posts/$POST_ID" -H "Authorization: Bearer $CUE_KEY"
```

```json
{ "id": "cmi...", "deleted": true }
```

**409** if the post is past that point, including a `SCHEDULED` post whose
upload has already started. **404** if it doesn't exist.

---

## YouTube posts wait for approval

YouTube's API Services policy doesn't allow an API service over YouTube data
or actions, and it requires the user's prior consent and final control over
what's published. So, through this API:

- A post that includes a YouTube account is created with `"approval": "PENDING"`.
  It publishes only after a person approves it in Cue (Queue → Approve) or through an approval link sent from Cue (Queue →
  Share for approval). `action: "now"` makes it due immediately; it goes out on
  the first publishing run after the approval.
- The approval covers the exact content, files included. If the post is edited
  afterwards, it goes back to `PENDING`.
- Upload each file before you create the post. If a file is uploaded again after
  that, nobody can approve the post until someone opens it in Cue and saves it.
- YouTube channel names aren't returned (`displayName` is `"YouTube channel"`),
  and a YouTube target's `permalink`, `externalPostId`, `commentId` and YouTube
  error text are left out of `GET /posts/:id`.
- Send `"approvalMode": "approve"` to hold a LinkedIn or Instagram post for
  approval too.

## YouTube tags

YouTube allows **500 characters of tags in total**, counted its own way. Each
tag costs its length **+ 1**, plus **2 more if it contains a space** (YouTube
stores those in quotes). For example, `["shorts", "ai art"]` costs
`(6+1) + (6+1+2) = 16`.

Before counting, Cue trims each tag, drops empty ones, and removes duplicates
**case-insensitively**, keeping the first occurrence ("Shorts" and "shorts"
count as one). Over 500 after cleaning, or any tag containing `<` or `>`, is a
**400** at creation time, not a publish-time failure.

## YouTube categories

Common assignable ids: `1` Film & Animation, `2` Autos & Vehicles, `10` Music,
`15` Pets & Animals, `17` Sports, `19` Travel & Events, `20` Gaming,
`22` People & Blogs (default), `23` Comedy, `24` Entertainment,
`25` News & Politics, `26` Howto & Style, `27` Education,
`28` Science & Technology, `29` Nonprofits & Activism.

The API accepts any numeric id (1-3 digits), since the assignable set varies
by region.
YouTube itself rejects ids it doesn't allow, and that surfaces as a failed
target.

---

## Full flow: publishing a Short

```bash
#!/usr/bin/env bash
set -euo pipefail
FILE=short.mp4
IDEM="short-$(basename "$PWD")"          # unique per video, never reused
SIZE=$(stat -c%s "$FILE")

# 1. Presign
P=$(curl -sf -X POST "$CUE/media/presign" \
  -H "Authorization: Bearer $CUE_KEY" -H "Content-Type: application/json" \
  -d "{\"filename\":\"$FILE\",\"contentType\":\"video/mp4\",\"size\":$SIZE}")

# 2. Upload the bytes straight to storage (same Content-Type as declared)
curl -sf -X PUT "$(jq -r .uploadUrl <<<"$P")" -H "Content-Type: video/mp4" --data-binary @"$FILE"

# 3. Create the post
MEDIA=$(jq -c '[{type, url, storageKey}]' <<<"$P")
BODY=$(jq -n --argjson media "$MEDIA" \
  --arg client "$CLIENT_ID" --arg acct "$YT_ACCOUNT_ID" \
  --arg title "$(cat title.txt)" --arg desc "$(cat description.txt)" \
  --argjson tags "$(jq -R -s -c 'split("\n") | map(select(length>0))' tags.txt)" \
  '{clientId:$client, accountIds:[$acct], title:$title, body:$desc,
    youtubeTags:$tags, youtubeCategoryId:"24", youtubePrivacy:"public",
    media:$media, action:"schedule", scheduledAt:"2026-10-01T18:30:00+05:30"}')

POST=$(curl -sf -X POST "$CUE/posts" \
  -H "Authorization: Bearer $CUE_KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $IDEM" -d "$BODY")
ID=$(jq -r .id <<<"$POST")

# 4. Approve it in Cue (Queue -> Approve): a YouTube post waits for a person.
#    Then poll until it settles.
while :; do
  S=$(curl -sf "$CUE/posts/$ID" -H "Authorization: Bearer $CUE_KEY")
  case "$(jq -r .status <<<"$S")" in
    PUBLISHED) echo "Published. The video link is in Cue."; break ;;
    FAILED|PARTIAL) jq '.targets' <<<"$S"; exit 1 ;;
    *) sleep 60 ;;
  esac
done
```

On a network error at step 3, just re-send it with the **same**
`Idempotency-Key`. You'll get back the post that was already created.

---

## Limits and retention

<a id="retention"></a>

- **Retention:** posts, images and documents are kept indefinitely, and
  `GET /posts/:id` keeps working until someone deletes the post. **Videos are
  deleted from storage 7 days after the post goes live** (Cue's bucket or the
  workspace's own). A video is kept while any post using it is a draft,
  scheduled or failed. After that, sending the same `url` and `storageKey` in
  a new post is a 400: upload the file again with `media/presign`.
- **Requests:** each key can make 300 requests a minute. Of those, up to 60 can be `POST /posts` and
  up to 60 `POST /media/presign`. Past that you get a 429 until the minute is over. Requests with keys that
  don't work count against the address they come from (120 a minute), and never hold up a key that does.
- **YouTube quota:** Google's default API quota is 10,000 units/day for the
  whole project, and one upload costs 1,600. That's **about 6 uploads per day
  across every client**. Beyond that, uploads fail until the quota resets. An
  increase needs Google's quota extension (see
  `docs/google-youtube-verification.md`). A first comment costs 50 more, so
  an upload with one costs 1,650.
