---
title: Asset Cache & Replay URL Rewriting Plan
type: feat
date: 2026-12-14
topic: asset-cache
status: proposed (R4 player hook implemented; server storage deferred)
---

# Asset Cache & Replay URL Rewriting Plan

## 1. Problem Statement & Goals

Session recordings capture references to external page assets as `http(s):` URLs (`<img>` `src`, CSS `background-image`, CSS `mask-image`, and `@font-face` `src`). Those origin URLs are fragile during later playback:

1. **Post-deploy asset churn (cache-busted filenames):** When a recorded site deploys a new build, fingerprinted bundles such as `/assets/hero.a1b2c3.webp` or `/fonts/inter.8f1a.woff2` are deleted from the origin CDN/server. Older session replays then render broken images, missing backgrounds/masks, and fallback system fonts.
2. **Hotlink / CORS / auth expiry:** Origin servers may restrict cross-origin reads from the replay viewer domain or expire signed asset URLs.
3. **Storage explosion if stored per-session:** Naively saving assets per session would store 1,000 copies of the same logo or font across 1,000 sessions.

### Goals

- Cache external image and font assets referenced in recorded chunks on the replay server, deduplicated globally per project via two-level SHA-256 hashing.
- Keep `/api/replay/session/chunk` ingest latency completely unaffected via asynchronous, bounded-concurrency background fetching after `200 OK`.
- Rewrite asset URLs at playback time through a lightweight `ReplayPlayerOptions.assetUrlResolver` hook (`frontend/`) without mutating stored chunks, with automatic graceful fallback to the original URL if an asset is uncached.
- Enforce strict SSRF, MIME, size, and SVG/XSS security boundaries on both server fetch/serve and player URL re-validation.

---

## 2. Asset Scope (Included vs. Excluded)

### Included Asset Types

1. **`<img>` and resolved `<picture>` URLs (`VisualBox.src`)**
   - Captured in `frontend/src/scanner/box-builder.ts` via `imgEl.currentSrc || imgEl.getAttribute('src') || imgEl.src || parseSrcsetFirstUrl(srcsetRaw)` (covering `<picture><source media="..." srcset="...">` selection) and resolved against `baseHref` with `resolveAssetUrl`.
   - Note: `data:image/*` URLs (including those produced when `inlineSmallAssets` is enabled or for `<canvas>` captures) are already self-contained inside the recording and bypass caching/rewriting.

2. **CSS `background-image` (`VisualStyleRecord.bgImage`)**
   - Captured in `frontend/src/scanner/style-registry.ts` and normalized via `rewriteCssUrls`.
   - Covers both `url(...)` and `image-set(...)` / `-webkit-image-set(...)` (including quoted string shorthand entries converted to `url(...)` by `rewriteCssUrls`).
   - Non-URL paints (`linear-gradient(...)`, `none`, etc.) and `#fragment` references are left untouched.

3. **CSS `mask-image` / `-webkit-mask-image` (`VisualStyleRecord.maskImage`)**
   - Captured in `frontend/src/scanner/style-registry.ts` (`mask-image` and `-webkit-mask-image`) and emitted for both `-webkit-mask-image` and `mask-image` in `frontend/src/player/sanitize.ts` (`styleRecordToDeclarations`).
   - Covers `url(...)` and `image-set(...)` external URLs.

4. **`@font-face` `src` URLs (`ReplaySnapshotEvent.fonts`)**
   - Collected in `frontend/src/styles.ts` (`collectFontFaceCss`) and sanitized by `sanitizeFontFaceCss`.
   - Covers `.woff2`, `.woff`, `.ttf`, `.otf`, `.eot`, etc. referenced inside `src: url(...)` descriptors.
   - `local(...)` and `data:font/*` sources are preserved as-is.

### Explicitly Excluded

- **`<video>` (and `<audio>`, `<iframe>` media streams):** Explicitly **excluded** from asset caching. `<video>` elements are listed in `IGNORED_TAGS` / `MEDIA_LEAF_TAGS` (`frontend/src/constants.ts`, `frontend/src/scanner/geometry.ts`) and are represented only as lightweight layout placeholders (`box.placeholderLabel`) without capturing or proxying multi-megabyte video streams.

---

## 3. Two-Level Hash Deduplication Architecture

To avoid both redundant network fetches and duplicate byte storage across sessions and deploys, caching uses two content-addressed layers scoped by `projectKey`:

```
(projectKey, normalizedUrl)
        │
        ▼  urlHash = sha256(`${projectKey}:${normalizedUrl}`)
┌───────────────────────────┐
│  replay_asset_urls (DB)   │  Maps normalized URL -> contentHash
│  _id / unique: urlHash    │
└─────────────┬─────────────┘
              │  contentHash = sha256(bytes)
              ▼
┌───────────────────────────┐       ┌──────────────────────────┐
│  replay_assets (DB)       │──────▶│  Byte Store (FS/S3/Grid) │
│  _id / unique:            │       │  key: projectKey/hash    │
│  (projectKey, contentHash)│       └──────────────────────────┘
└───────────────────────────┘
```

### Level 1 — URL Lookup Hash (`urlHash`)

- **Key:** `sha256(projectKey + ':' + normalizedUrl)` (lowercase hex, 64 chars).
- **URL Normalization:** Parse with `new URL(rawUrl)`, require `http:` or `https:` protocol, strip URL `#hash` fragment (fragments do not affect HTTP byte fetches), lowercase scheme and host, remove default ports (`:80`, `:443`).
- **Collection `replay_asset_urls`:**
  - `projectKey: string`
  - `urlHash: string` (unique index `{ projectKey: 1, urlHash: 1 }`)
  - `normalizedUrl: string`
  - `contentHash: string | null` (null if permanently failed / rejected)
  - `status: 'ready' | 'failed' | 'blocked'`
  - `failureReason?: string`
  - `lastAttemptAt: Date`
  - `createdAt: Date`
- **Benefit:** If 1,000 sessions reference `https://cdn.example.com/assets/logo.png`, chunk ingest checks `urlHash`, sees `status: 'ready'`, and skips downloading immediately.

### Level 2 — Content Hash (`contentHash`)

- **Key:** `sha256(bytes)` (lowercase hex, 64 chars), scoped per `projectKey` (or globally within `projectKey` for clean tenant isolation and deletion).
- **Collection `replay_assets`:**
  - `projectKey: string`
  - `contentHash: string` (unique index `{ projectKey: 1, contentHash: 1 }`)
  - `mimeType: string` (verified server `Content-Type` / magic-byte validated)
  - `byteLength: number`
  - `storageKey: string` (e.g., `${projectKey}/${contentHash.slice(0, 2)}/${contentHash}`)
  - `refCount` / `lastReferencedAt: Date`
  - `createdAt: Date`
- **Benefit:** If a deploy re-emits the exact same font or logo under a new fingerprinted filename (`/assets/logo.111.png` -> `/assets/logo.222.png`), Level 1 creates a second `replay_asset_urls` pointer, while Level 2 detects that `sha256(bytes)` already exists and stores **zero** duplicate bytes on disk/object storage.

### Why Old Replays Survive New Deploys

1. When session S1 runs on Monday, `/assets/hero.a1b2c3.webp` and `/fonts/inter.8f1a.woff2` are live on the customer's origin. The async ingest worker fetches both, computes `contentHash`, stores the bytes, and writes `replay_asset_urls` + `replay_assets` (plus associates the referenced `urlHash` entries with the session or looks them up at read time).
2. On Tuesday, a new deploy deletes `/assets/hero.a1b2c3.webp` and `/fonts/inter.8f1a.woff2` from origin (replaced by `.d4e5f6`).
3. On Friday, a developer opens session S1 via `GET /api/replay/sessions/:sessionId`. The server resolves the session's referenced URLs -> `contentHash` and returns `assetMap`:
   ```json
   {
     "https://app.example.com/assets/hero.a1b2c3.webp": "/api/replay/assets/my-proj/9f86d081...",
     "https://app.example.com/fonts/inter.8f1a.woff2": "/api/replay/assets/my-proj/4b227777..."
   }
   ```
4. `ReplayPlayer` receives `assetUrlResolver: (url) => assetMap[url] ?? url`, rewrites `<img>` `src`, CSS `background-image` / `mask-image`, and `@font-face` `src` to the immutable replay cache endpoint `GET /api/replay/assets/:projectKey/:hash`, and renders the session identically even though the origin files no longer exist.
5. **Graceful fallback:** If an asset was not yet cached (e.g., in-flight, exceeded 5 MB, or failed transient fetch), it is omitted from `assetMap`, so `assetMap[url] ?? url` transparently falls back to the original URL.

---

## 4. Async Non-Blocking Server Ingest Pipeline

Chunk ingestion (`server/src/routes/sessionChunk.ts` -> `handleSessionChunk`) currently writes the chunk via `deps.chunks.insertIdempotent(...)`, updates session stats via `deps.sessions.recordChunkStats(...)`, and immediately returns `200 OK`.

Asset caching MUST NOT block or slow down `POST /api/replay/session/chunk`.

### Pipeline Flow

```
POST /api/replay/session/chunk
  │
  ├─► Validate + gzip-store chunk + update session stats
  ├─► Return 200 OK immediately
  │
  └─► Async background hook (non-awaited / queued):
        1. Extract candidate http(s): URLs from chunk:
           - SNAPSHOT / PATCH box.src (excluding data:, placeholder boxes)
           - Style records: bgImage, maskImage url(...) / image-set(...)
           - SNAPSHOT.fonts: @font-face src url(...)
        2. Normalize each URL & compute urlHash = sha256(projectKey + ':' + normalizedUrl)
        3. Record session <-> urlHash association (e.g. session assetUrls/urlHashes set)
        4. Batch-check replay_asset_urls for existing ready/blocked entries (skip!)
        5. Deduplicate against inFlightDownloads: Map<string, Promise<void>> (keyed by urlHash)
        6. Enqueue uncached urlHashes into bounded concurrency pool (e.g. max 4-6 concurrent fetches)
        7. Fetch with SSRF guard -> validate MIME & 5MB cap -> sha256(bytes) -> upsert replay_assets + bytes -> mark replay_asset_urls ready
```

### Concurrency & Deduplication Controls

- **`inFlightDownloads` (`Map<string, Promise<void>>`):** Keyed by `urlHash`. If 20 concurrent chunks from different users reference the same uncached stylesheet font or hero image simultaneously, only **one** HTTP download is performed; the remaining 19 await or skip.
- **Bounded Worker Queue:** Cap simultaneous outbound fetches (e.g. `ASSET_FETCH_CONCURRENCY = 4`) and cap queue size (`MAX_QUEUED_ASSET_JOBS`) so a burst of chunks cannot exhaust sockets or memory.
- **Retry / Negative Cache Policy:** Failed fetches (`status: 'failed'`) store a `lastAttemptAt` cooldown (e.g. 15 minutes) so broken 404 URLs are not hammered on every chunk; permanently blocked SSRF/MIME/oversize rejections (`status: 'blocked'`) are not retried automatically.

### SSRF, Redirect, MIME & Size Protections

Because recorded URLs originate from untrusted client browsers, the server fetcher is an open SSRF risk unless hardened:

1. **Scheme Enforcement:** Only `http:` and `https:` URLs are permitted. Reject credentials in URL (`user:pass@host`).
2. **DNS & IP Validation (Pre-connect & Post-DNS):**
   - Resolve hostname via `dns.lookup` before connecting (and validate every resolved IPv4/IPv6 address, not just string literals, to mitigate DNS rebinding; use a custom lookup/agent that connects directly to the validated IP while preserving SNI/Host header).
   - Block all non-public ranges:
     - Loopback: `127.0.0.0/8`, `::1/128`
     - Private RFC1918 / ULA: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`
     - Link-local / Cloud Metadata: `169.254.0.0/16`, `fe80::/10`
     - Unspecified / Carrier-grade NAT / Multicast / Reserved: `0.0.0.0/8`, `100.64.0.0/10`, `224.0.0.0/4`, `240.0.0.0/4`, IPv4-mapped IPv6 (`::ffff:...` checked against IPv4 rules).
3. **Redirect Limit:** Use `redirect: 'manual'`, follow at most `3` redirects (`301`/`302`/`303`/`307`/`308`), and re-run full scheme + DNS/IP SSRF validation on every `Location` target.
4. **Timeout:** Hard request + body timeout (e.g. `10_000 ms`) via `AbortSignal.timeout`.
5. **Strict MIME Allowlist & Size Cap (`5 MB`):**
   - Enforce `MAX_ASSET_BYTES = 5 * 1024 * 1024` (5 MB) both via `Content-Length` pre-check and streaming byte counter (abort stream immediately if exceeded).
   - Allowlist MIME types only:
     - Images: `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif`, `image/svg+xml`, `image/x-icon`, `image/vnd.microsoft.icon`
     - Fonts: `font/woff2`, `font/woff`, `font/ttf`, `font/otf`, `font/collection`, `application/font-woff`, `application/font-woff2`, `application/x-font-ttf`, `application/x-font-opentype`, `application/vnd.ms-fontobject`
     - (Reject `text/html`, `application/javascript`, `application/json`, `video/*`, etc.)
   - **Magic-byte sniffing** for binary image/font formats (PNG/JPEG/GIF/WebP/AVIF/WOFF/WOFF2/TTF/OTF) to catch mislabeled `text/html` payloads; for `image/svg+xml`, validate XML root `<svg>` or serve strictly with `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`.

### Serving Cached Assets (`GET /api/replay/assets/:projectKey/:hash`)

- Validate `projectKey` (`assertProjectKeyAllowed`) and `hash` (`/^[a-f0-9]{64}$/`).
- Look up metadata in `replay_assets` by `{ projectKey, contentHash: hash }` -> `404` if missing.
- Stream bytes from the configured storage backend with safe response headers:
  - `Content-Type: <verified mimeType>`
  - `Content-Length: <byteLength>`
  - `Cache-Control: public, max-age=31536000, immutable`
  - `X-Content-Type-Options: nosniff`
  - `Cross-Origin-Resource-Policy: cross-origin`
  - `Access-Control-Allow-Origin: *`
  - `Content-Security-Policy: sandbox` (especially critical when serving `image/svg+xml` so inline `<script>` cannot execute on the replay API origin)

---

## 5. Storage Backend Options (Deferred Decision)

The storage byte layer should sit behind a minimal `AssetBlobStore` interface (`has(key)`, `put(key, bytes)`, `getStream(key)`, `delete(key)`) so metadata remains in MongoDB (`replay_assets` + `replay_asset_urls`) while bytes can use any of three backends:

| Option | How It Works | Pros | Cons | Best Fit |
| :--- | :--- | :--- | :--- | :--- |
| **A. Local Filesystem + MongoDB Metadata** | Write content-addressed files to `server/data/assets/<projectKey>/<hh>/<hash>` (configurable via `ASSET_CACHE_DIR`); metadata in MongoDB. | Zero external infra, fast streaming, easy local dev & backup, atomic write-temp-then-rename. | Tied to single host volume unless backed by shared NFS/PVC; needs disk cleanup aligned with TTL. | Single-node deployments, local dev, initial MVP. |
| **B. S3 / Cloudflare R2 Compatible Object Store** | Upload blobs to `s3://<bucket>/<projectKey>/<hash>` (or `HEAD` before `PUT`); serve via server stream or signed redirect. | Horizontally scalable, durable, cheap egress (especially R2), no app-server disk pressure. | Extra SDK dependency & credentials/bucket config. | Multi-instance production & high traffic. |
| **C. MongoDB GridFS** | Store blobs in MongoDB `fs.files` / `fs.chunks` keyed by `{ projectKey, contentHash }`. | Reuses existing MongoDB connection; no extra volume or S3 bucket needed. | Increases MongoDB storage/RAM pressure and backup size for binary blobs. | Deployments where only MongoDB is provisioned and asset volume is modest. |

**Recommendation:** Define `AssetBlobStore` in `server/src/storage/` and implement **Option A (Local Filesystem + MongoDB metadata)** first for zero-dependency deployment, with **Option B (S3/R2)** as a drop-in adapter for multi-replica production.

---

## 6. Player & API Integration

### Server Session Detail Response (`server/src/routes/sessions.ts`)

`GET /api/replay/sessions/:sessionId` (`handleGetSession`) currently returns:

```ts
{
    session : ReplaySessionDTO,
    chunks  : ReplayChunkDTO[]
}
```

With asset caching enabled, it extends the response with an optional map from original normalized URLs referenced by that session to cached asset paths:

```ts
{
    session  : ReplaySessionDTO,
    chunks   : ReplayChunkDTO[],
    assetMap?: Record<string, string>
}
```

Example `assetMap` entry:

```json
{
    "https://shop.example.com/assets/hero.a1b2c3.webp": "/api/replay/assets/shop/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
}
```

If `assetMap` is omitted or empty, or a specific URL is missing (e.g., cache miss or still downloading), the viewer falls back cleanly to the original URL. Note that if the viewer UI runs on a different origin than the API server (e.g. `test/index.html` on `:3000` talking to `:4000`), the viewer resolves `/api/replay/assets/...` against its configured API base origin (`apiBase + mappedPath`).

### Frontend `ReplayPlayerOptions` Integration (Implemented in Phase R4)

`ReplayPlayerOptions` (`frontend/src/types.ts`) exposes:

```ts
assetUrlResolver?: ( url: string ) => string
```

Viewer usage in `test/index.html` (or an admin viewer):

```ts
const assetMap = detail.assetMap ?? {};

activePlayer = new ReplayPlayer( playerStageEl, binaryChunks, {
    autoPlay         : true,
    controls         : true,
    scaleMode        : 'fit',
    sessionStartedAt : session.startedAt,
    userTimeZone     : session.browser?.timezone,
    assetUrlResolver : ( url ) =>
    {
        const cachedPath = assetMap[ url ];

        return cachedPath ? `${apiOrigin}${cachedPath}` : url;
    }
});
```

### Player URL Resolution & Security Flow (`frontend/src/player/`)

1. **`<img>` (`StageReconciler.#shouldRenderAsPlaceholder` in `frontend/src/player/stage-reconciler.ts`):**
   - Calls `resolvePlayerAssetUrl( box.src, this.#assetBaseUrl, this.#imgUrlOpts, this.#assetUrlResolver )`.
   - First validates the untrusted recorded `box.src` via `resolveAssetUrl` (enforcing `assetBaseUrl` rules and blocking `javascript:`, `vbscript:`, `blob:`, `file:`, and unsafe `data:`).
   - Only `http:` / `https:` URLs are passed to `assetUrlResolver` (`data:` URLs are untouched).
   - The resolver's return value is **re-validated** via `resolveAssetUrl( mapped, undefined, { allowRelative: true, allowBlobAndFile: false, allowFragment: false })` so a buggy or compromised resolver can never inject `javascript:`, `vbscript:`, or unsafe `data:` URLs, while relative viewer paths (`/api/replay/assets/...`) resolve against `document.baseURI` (not the recorded site's `assetBaseUrl`).

2. **CSS `background-image` & `mask-image` (`sanitizeStyleValue` / `styleRecordToDeclarations` in `frontend/src/player/sanitize.ts` & `frontend/src/player/stylesheet-manager.ts`):**
   - `rewriteCssUrls` first validates all `url(...)` and `image-set(...)` entries against `assetBaseUrl`.
   - Any resulting `http(s):` `url("...")` is passed through `assetUrlResolver` and re-validated (`rewriteResolvedCssUrls`), dropping rejected entries (`url("")` -> `none` or rejected style value).

3. **`@font-face` `src` (`StageStylesheetManager.addFonts` & `scopeFontFaceRule` in `frontend/src/player/stylesheet-manager.ts` & `frontend/src/player/sanitize.ts`):**
   - `sanitizeFontFaceCss` first validates and canonicalizes `@font-face` rules.
   - `scopeFontFaceRule` rewrites `http(s):` `url("...")` entries inside `src` through `assetUrlResolver`, re-validating each output against `https?:` (relative allowed against viewer `document.baseURI`) or safe `data:font/*` MIME patterns, preserving `local(...)` and `format(...)`/`tech(...)` tails, and dropping the `@font-face` rule entirely if no valid `src` remains.
