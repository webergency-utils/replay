# @webergency-utils/replay

Zero-dependency lookahead approximate visual session recorder, wire codec, and Shadow DOM player for TypeScript and modern browsers. Captures compact visual geometry, CSS style inheritance deltas, trajectory/loop animations, runtime errors, and UX flaws (`repeated-non-clickable` and `dead-control`) without serializing raw HTML subtrees.

[![npm version](https://img.shields.io/npm/v/%40webergency-utils%2Freplay)](https://www.npmjs.com/package/@webergency-utils/replay) [![License](https://img.shields.io/npm/l/%40webergency-utils%2Freplay)](https://github.com/webergency-utils/replay/blob/main/LICENSE) [![Maintenance](https://img.shields.io/badge/maintenance-active-brightgreen.svg)](#maintenance) [![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](https://www.npmjs.com/package/@webergency-utils/replay?activeTab=dependencies) [![npm downloads](https://img.shields.io/npm/dm/%40webergency-utils%2Freplay)](https://www.npmjs.com/package/@webergency-utils/replay)<br>
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/webergency-utils/replay/badge)](https://securityscorecards.dev/viewer/?uri=github.com/webergency-utils/replay) [![codecov](https://codecov.io/gh/webergency-utils/replay/graph/badge.svg)](https://codecov.io/gh/webergency-utils/replay) [![CI](https://github.com/webergency-utils/replay/actions/workflows/ci.yml/badge.svg)](https://github.com/webergency-utils/replay/actions/workflows/ci.yml) [![CodeQL](https://github.com/webergency-utils/replay/actions/workflows/codeql.yml/badge.svg)](https://github.com/webergency-utils/replay/actions/workflows/codeql.yml)

## TL;DR

```typescript
import { createRecorder } from '@webergency-utils/replay/recorder';
import { createPlayer } from '@webergency-utils/replay/player';

// 1. Record user interactions, layout diffs, errors, and UX flaws in the browser
const recorder = createRecorder({
    mode          : 'continuous',
    maskAllInputs : true
});

recorder.start();

// ... user interacts with the page ...

const recording = recorder.stop();

// 2. Mount an isolated open Shadow DOM player inside any container element
const container = document.getElementById( 'replay-mount' )!;
const player    = createPlayer( container, recording, {
    autoPlay  : true,
    controls  : true,
    scaleMode : 'fit'
});

await player.ready;
console.log( player.duration, player.shadowRoot.mode ); // e.g. 4250, 'open'
```

## Installation & Setup

```bash
npm install @webergency-utils/replay
```

The package ships ESM (`*.js` + `*.d.ts`), CommonJS (`*.cjs` + `*.d.cts`), and standalone IIFE (`dist/index.global.js` exposing `window.WebergencyReplay`) bundles with `"sideEffects": false` and zero runtime dependencies.

### Entry Points

Import only the surface needed by each bundle target so client apps never ship playback UI and ingestion servers never load DOM APIs:

| Entry Point | Purpose | Primary Exports |
| --- | --- | --- |
| `@webergency-utils/replay` | Full barrel (recorder, player, codec, compactor, scanner helpers) | `createRecorder`, `createPlayer`, `ReplayRecorder`, `ReplayPlayer`, codec & scanner APIs |
| `@webergency-utils/replay/recorder` | Client-only recording bundle | `createRecorder`, `ReplayRecorder`, recorder types & constants |
| `@webergency-utils/replay/player` | Dashboard/viewer Shadow DOM playback bundle | `createPlayer`, `ReplayPlayer`, player types & constants |
| `@webergency-utils/replay/codec` | Isomorphic wire encoder/decoder for Node.js, Workers, and browsers | `encodeReplayFrame`, `decodeReplayFrame`, `ingestContiguousReplayFrame`, `compressReplayFrame`, `decompressReplayFrame` |

### Runtime Prerequisites

- **Recorder & Player (`./recorder`, `./player`):** Require a browser DOM environment (`window`, `document`, `MutationObserver`, `ResizeObserver`, `IntersectionObserver`, `Element.prototype.attachShadow`).
- **Codec (`./codec`):** Runs in browsers, Web Workers, Edge runtimes, and Node.js `>= 20` (`CompressionStream` / `DecompressionStream` are used for gzip frame helpers).

## Architecture & Internals

- **Approximate Visual Box Model (`VisualBox` + `StyleRegistry`):** Instead of cloning raw DOM trees and rewriting full CSS stylesheets, the scanner projects visually active elements within the viewport plus a configurable lead band (`viewportMarginPx`, defaulting vertically to `max(100, viewportH)` and horizontally to `100px`) into flat `VisualBox` records (`id`, `tag`, `x`, `y`, `w`, `h`, `order`, `styleId`). `StyleRegistry` deduplicates `VisualStyleRecord` dictionaries using single or multi-parent `ext` inheritance IDs so shared typography and surface tokens are transmitted once per session.
- **Cooperative Idle Dirty-Scanning:** Mutations, attribute updates, scroll events, and layout shifts mark affected subtrees dirty rather than forcing synchronous full-page layout reads. Background slices process dirty nodes inside `requestIdleCallback` budgets (`idleSliceBudgetMs`, default `4ms`) with a `lookaheadWindowMs` (`2000ms`) buffer so motion and delayed UI responses settle cleanly before emission.
- **Zero-Closure Motion Compaction (`createCompactorKernel`):** Sampled CSS transitions, space-separated `translate`/`scale`/`rotate` properties, `matrix(...)` transforms, and infinite `@keyframes` loops are compacted inside an inline `Blob` Web Worker (automatically falling back to main-thread execution if `Worker` or `blob:` CSP is unavailable). Trajectories are simplified via Ramer-Douglas-Peucker (`RDP`) tolerance fitting, and cyclic animations emit a single `ReplayAnimationEvent` with `periodMs`, `phaseOffsetMs`, and `alternate` metadata instead of per-frame patches.
- **Protocol v3 Wire Codec & Unload Trial Shedding:** `encodeReplayFrame` interns strings incrementally (`sb` string-base offsets and `sy` style deltas via `SessionDictionaryState`), delta-encodes timestamps, pointer coordinates, and scroll offsets, and supports streaming gzip compression (`compressReplayFrame` / `decompressReplayFrame` with a default `32 MiB` decompression bomb cap). During `pagehide` / `visibilitychange` unload flushes, the transport sends `priority: 'low'` keepalive fetches or `navigator.sendBeacon` payloads and runs progressive trial shedding (dropping `@font-face` rules, off-screen boxes, and pre-roll history down to `5000ms`) to fit within the `60,000`-byte beacon budget.
- **Open Shadow DOM Player Isolation (`ReplayPlayer`):** `ReplayPlayer` mounts an internal `<div data-replay-player-host="1" data-replay-ignore="true">` inside `container` with `attachShadow({ mode: 'open', delegatesFocus: true })`. All stage DOM nodes, synthesized Web Animations (`Element.prototype.animate`), pointer/click overlays, and scrubber chrome live inside `player.shadowRoot` with a zero-specificity `:where(...)` CSS inheritance reset so host application stylesheets cannot bleed into recorded sessions or vice versa. Because browsers only load `@font-face` declarations from the document tree, sanitized `@font-face` rules are mirrored into `<style data-replay-fonts>` in `document.head` only while a recording with custom fonts is mounted, and removed automatically on reset or `destroy()`.
- **Privacy Masking & Untrusted Playback Sanitization:** Password inputs (including inputs dynamically toggled away from `type="password"`), credit-card/OTP `autocomplete` tokens, `maskAllInputs` controls (including `[contenteditable]` elements), and `maskSelector` subtrees are masked with `'•'` characters (`maskText`) before leaving the scanner, and runtime error messages/stack frames are redacted when `maskErrorMessages` is active. On playback, tag names are restricted to `SAFE_STAGE_TAGS`, SVGs are attribute-allowlisted, WAAPI keyframe values/easings are sanitized against CSS injection, and relative asset URLs are blocked unless `options.assetBaseUrl` is explicitly provided.
- **Dependencies:** Zero runtime, peer, or optional dependencies.

## Glossary

- **`ReplayRecorder` / `createRecorder`** — Browser session recorder supporting `'continuous'` chunk streaming and `'ring-buffer'` incident clip capture.
- **`ReplayPlayer` / `createPlayer`** — Open Shadow DOM session player with timeline scrubbing, speed control, fullscreen, fit/actual scaling, and flaw-reel auto-skip.
- **`ReplayRecording`** — Compact Protocol `v: 3` JSON-serializable wire frame (`st`, `e`, `s`, `sy`, `rs`).
- **`DecodedReplayFrame`** — Expanded frame object containing typed `events`, `styles`, `stats`, and optional `rootStyle` / session metadata.
- **`SessionDictionaryState`** — Incremental encoder state tracking already-emitted string IDs, style IDs, and root styles across contiguous session chunks.
- **`ReplayDecodeContext`** — Stateful decoder context reassembling delta dictionaries and out-of-order frame numbers (`ingestContiguousReplayFrame`).
- **`VisualBox`** — Captured visual element geometry, stacking order, text/input state, and `styleId` reference.
- **`VisualStyleRecord`** — Normalized 44-property visual CSS dictionary entry with optional `ext` base-style inheritance.
- **`StyleRegistry`** — Deduplicating style dictionary builder that compresses shared CSS subsets into hierarchical `ext` prototypes.
- **`CompactorKernel` / `createCompactorKernel`** — Standalone trajectory and cyclic CSS animation compaction engine.
- **`ReplayFlawEvent`** — Detected UX friction pin (`'repeated-non-clickable'` rage clicks or `'dead-control'` unresponsiveness).
- **`FlawReelWindow`** — Coalesced `[startMs, endMs]` playback window surrounding one or more error or flaw pins.

## API Reference

### Primary Factories & Classes

### `createRecorder(options?: ReplayRecorderOptions): ReplayRecorder`

Creates a new `ReplayRecorder` instance configured for `'continuous'` or `'ring-buffer'` capture.

- `options` (`ReplayRecorderOptions`, optional) — Recorder capture, privacy masking, flaw detection, and transport configuration.

**Returns:** `ReplayRecorder` — Unstarted recorder instance.

```typescript
import { createRecorder } from '@webergency-utils/replay/recorder';

const recorder = createRecorder({
    mode            : 'ring-buffer',
    ringBufferMs    : 60_000,
    maskAllInputs   : true,
    maskSelector    : '[data-pii]',
    ignoreSelector  : '.sensitive-widget'
});

recorder.start();
const clip = await recorder.flushClip();
recorder.stop();
```

### `ReplayRecorder`

Stateful browser session recorder class (`new ReplayRecorder(options?)`).

- **Properties:**
  - `isRecording: boolean` — `true` between `start()` and `stop()`.
  - `mode: ReplayCaptureMode` — Active capture mode (`'continuous'` or `'ring-buffer'`).
  - `sessionId: string` — Unique session identifier assigned per recording run.
- **Methods:**
  - `start(): void` — Attaches DOM observers, event listeners, flaw detector, and background compactor, and captures the initial snapshot.
  - `stop(): ReplayRecording` — Detaches all listeners/observers, flushes pending compactor trajectories, triggers unload/final transport flush if configured, and returns the recorded `ReplayRecording`.
  - `clear(): void` — Resets recorded events, dictionaries, and ring-buffer state while preserving configuration.
  - `takeSnapshot(): ReplaySnapshotEvent` — Forces an immediate full visual keyframe snapshot.
  - `flushDiff(): ReplayPatchEvent | null` — Synchronously scans pending dirty nodes and returns the resulting `ReplayPatchEvent` (or `null` when nothing changed).
  - `recordError(error: unknown, meta?: Record<string, unknown>): ReplayErrorEvent` — Records a manual `ReplayErrorEvent` (`source: 'manual'`) with optional JSON-safe metadata.
  - `getStats(): ReplayStats` — Returns current DOM node, box, style, event, error, and byte-estimate counters.
  - `exportRecording(): ReplayRecording` — Encodes the buffered recording into a standalone `ReplayRecording` without stopping capture.
  - `flushChunk(): Promise<ReplayRecording | null>` — Flushes the next incremental session chunk in `'continuous'` mode (returns `null` when idle or throttled).
  - `flushClip(): Promise<ReplayRecording | null>` — Folds and flushes the current rolling window in `'ring-buffer'` mode (respecting `flushCooldownMs`).

---

### `createPlayer(container, recording, options?): ReplayPlayer`

Mounts an interactive `ReplayPlayer` inside `container` using an encapsulated open `ShadowRoot`.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `container` | `HTMLElement` | *required* | Host DOM element in which the player's `[data-replay-player-host="1"]` wrapper is mounted. |
| `recording` | `ReplayFrameInput \| ReadonlyArray<ReplayFrameInput>` | *required* | Single wire frame, JSON string, gzipped/raw binary buffer (`Uint8Array`, `ArrayBuffer`, `Blob`), or ordered array of session chunks. |
| `options` | `ReplayPlayerOptions` | `undefined` | Playback speed, controls, scaling, `assetBaseUrl`, `flawReel`, and lifecycle callbacks. |

**Returns:** `ReplayPlayer` — Mounted player instance (`await player.ready` when loading binary/gzipped inputs).

```typescript
import { createPlayer } from '@webergency-utils/replay/player';

const player = createPlayer( document.getElementById( 'stage' )!, chunks, {
    controls     : true,
    flawReel     : true,
    assetBaseUrl : 'https://app.example.com/'
});

await player.ready;
player.play();
```

### `ReplayPlayer`

Open Shadow DOM session playback controller (`new ReplayPlayer(container, recording, options?)`).

- **Properties:**
  - `shadowRoot: ShadowRoot` — Open `ShadowRoot` (`delegatesFocus: true`) hosting the isolated stage and optional player controls.
  - `ready: Promise<void>` — Resolves once initial synchronous or asynchronous (gzip/`Blob`) frame decoding finishes.
  - `isPlaying: boolean` — Whether timeline playback is currently running.
  - `isFullscreen: boolean` — Whether fullscreen mode is active.
  - `scaleMode: 'fit' | 'actual'` — Active viewport scaling mode (`'fit'` scales to container; `'actual'` renders `1:1` CSS pixels).
  - `currentTime: number` — Current timeline playhead position in milliseconds.
  - `duration: number` — Total loaded session duration in milliseconds.
  - `speed: number` — Playback rate multiplier (default `1`).
  - `flawReel: boolean` — Whether flaw-reel highlight skipping is currently active (`false` when no error/flaw windows exist).
- **Methods:**
  - `loadRecording(recording, autoPlay?): void | Promise<void>` — Replaces the current recording with new wire frame(s); returns a `Promise<void>` when binary/gzip inputs are supplied.
  - `appendChunk(chunk): void | Promise<void>` — Appends one or more contiguous streaming chunks into the active session timeline without resetting playback state.
  - `play(): void` / `pause(): void` / `toggle(): void` — Starts, pauses, or toggles playback.
  - `seek(targetTimeMs: number): void` — Seeks deterministically to `targetTimeMs` (clamped to `[0, duration]`), reconstructing box state, scroll offsets, inputs, hover states, and active WAAPI animations.
  - `setSpeed(rate: number): void` — Updates playback speed multiplier (`0.25` to `8`).
  - `setFlawReel(enabled: boolean): void` — Enables or disables automatic skipping between `FlawReelWindow` segments.
  - `getFlawWindows(): FlawReelWindow[]` — Returns coalesced `[startMs, endMs]` windows around recorded errors and UX flaws.
  - `nextFlaw(): ReplayErrorEvent | ReplayFlawEvent | null` / `prevFlaw(): ReplayErrorEvent | ReplayFlawEvent | null` — Seeks to the next or previous error/flaw pin and returns it.
  - `setScaleMode(mode: 'fit' | 'actual'): void` / `toggleScaleMode(): void` — Switches stage scaling mode.
  - `setFullscreen(enabled: boolean): void` / `toggleFullscreen(): void` — Enters or exits fullscreen presentation.
  - `destroy(): void` — Stops playback, cancels synthesized animations, removes any injected `<style data-replay-fonts>` tag from `document.head`, detaches listeners/observers, and removes the Shadow DOM host element.

---

### Codec & Streaming Functions (`@webergency-utils/replay` & `@webergency-utils/replay/codec`)

### `encodeReplayFrame(decoded: DecodedReplayFrame, sessionDict?: SessionDictionaryState): ReplayRecording`

Encodes a `DecodedReplayFrame` into a compact Protocol `v: 3` `ReplayRecording`, optionally emitting only incremental string and style deltas relative to `sessionDict`.

- `decoded` (`DecodedReplayFrame`) — Decoded frame to serialize.
- `sessionDict` (`SessionDictionaryState`, optional) — Mutable session dictionary tracking previously emitted strings, styles, and `rootStyle`.

**Returns:** `ReplayRecording` — Compact JSON-ready wire frame.

```typescript
import { createSessionDictionaryState, encodeReplayFrame } from '@webergency-utils/replay/codec';

const dict = createSessionDictionaryState();
const wire = encodeReplayFrame( decodedFrame, dict );
```

### `decodeReplayFrame(input: ReplayRecording | string | Uint8Array, decodeContext?: ReplayDecodeContext): DecodedReplayFrame`

Validates and decodes a single Protocol `v: 3` wire frame (object, JSON string, or UTF-8 JSON `Uint8Array`).

- `input` (`ReplayRecording | string | Uint8Array`) — Wire frame payload (for gzip-compressed bytes, call `decompressReplayFrame` first).
- `decodeContext` (`ReplayDecodeContext`, optional) — Session dictionary state used when decoding delta-encoded `'continuous'` chunks.

**Returns:** `DecodedReplayFrame` — Validated decoded frame.

**Throws:** `Error` / `SyntaxError` when the payload violates Protocol `v: 3` schema, references out-of-bounds dictionary IDs, or contains cyclic style `ext` graphs.

```typescript
import { createReplayDecodeContext, decodeReplayFrame } from '@webergency-utils/replay/codec';

const ctx     = createReplayDecodeContext();
const decoded = decodeReplayFrame( wireJsonString, ctx );
```

### `ingestContiguousReplayFrame(frame, decodeContext, maxReorderFrames?): DecodedReplayFrame[]`

Buffers out-of-order streaming chunks by `frameNumber` (`fn`) and decodes contiguous sequences in order once missing predecessors arrive.

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `frame` | `ReplayRecording \| string \| Uint8Array` | *required* | Incoming wire chunk. |
| `decodeContext` | `ReplayDecodeContext` | *required* | Per-session decode state holding dictionary entries and `pendingFrames`. |
| `maxReorderFrames` | `number` | `32` | Maximum buffered out-of-order chunks permitted before throwing. |

**Returns:** `DecodedReplayFrame[]` — Zero or more newly contiguous decoded frames.

**Throws:** `Error` when `pendingFrames` exceeds `maxReorderFrames` or a frame is malformed.

```typescript
import { createReplayDecodeContext, ingestContiguousReplayFrame } from '@webergency-utils/replay/codec';

const ctx   = createReplayDecodeContext();
const batch = ingestContiguousReplayFrame( chunk2, ctx ); // [] until chunk 1 arrives
const ready = ingestContiguousReplayFrame( chunk1, ctx ); // [ decoded1, decoded2 ]
```

### `parseReplayRecordingInput(input: ReplayRecording | string | Uint8Array): ReplayRecording`

Parses a JSON string, UTF-8 `Uint8Array`, or plain object and verifies `v === 3`.

- `input` (`ReplayRecording | string | Uint8Array`) — Uncompressed wire input.

**Returns:** `ReplayRecording` — Parsed wire envelope.

**Throws:** `Error` if `input` is gzipped (`isGzipBytes(input)` is `true`) or not a `v: 3` object.

```typescript
import { parseReplayRecordingInput } from '@webergency-utils/replay/codec';

const recording = parseReplayRecordingInput( '{"v":3,"ts":1,"d":0,"st":[0,0,0,0,0,0,40],"e":[]}' );
```

### `compressReplayFrame(input: ReplayRecording | string | Uint8Array): Promise<Uint8Array>`

Gzip-compresses a `ReplayRecording`, JSON string, or UTF-8 byte array using `CompressionStream('gzip')`.

- `input` (`ReplayRecording | string | Uint8Array`) — Wire frame to compress.

**Returns:** `Promise<Uint8Array>` — Gzipped wire bytes.

```typescript
import { compressReplayFrame } from '@webergency-utils/replay/codec';

const gzBytes = await compressReplayFrame( recording );
```

### `decompressReplayFrame(input: ReplayBinaryInput, options?: DecompressReplayFrameOptions): Promise<ReplayRecording>`

Decompresses gzipped (or plain UTF-8) binary payloads (`Uint8Array`, `ArrayBuffer`, or `Blob`) into a `ReplayRecording` while enforcing `maxDecompressedBytes` (default `DEFAULT_MAX_DECOMPRESSED_BYTES`, `33,554,432` bytes).

- `input` (`ReplayBinaryInput`) — Gzipped or raw JSON binary payload.
- `options` (`DecompressReplayFrameOptions`, optional) — `{ maxDecompressedBytes?: number }` cap against decompression bombs.

**Returns:** `Promise<ReplayRecording>` — Parsed wire `ReplayRecording` (pass to `decodeReplayFrame` to expand dictionaries).

**Throws:** `Error` if decompressed byte length exceeds `maxDecompressedBytes` or JSON validation fails.

```typescript
import { decodeReplayFrame, decompressReplayFrame } from '@webergency-utils/replay/codec';

const rawWire = await decompressReplayFrame( gzBytes, { maxDecompressedBytes : 8 * 1024 * 1024 });
const decoded = decodeReplayFrame( rawWire );
```

### Dictionary, Binary & Byte-Estimation Helpers

- **`createSessionDictionaryState(): SessionDictionaryState`** — Creates an empty encoder dictionary state.
- **`cloneSessionDictionaryState(state: SessionDictionaryState): SessionDictionaryState`** — Deep-clones `state` for transactional chunk encoding prior to transport confirmation.
- **`commitSessionDictionaryState(target: SessionDictionaryState, source: SessionDictionaryState, excludedStyleIds?: ReadonlySet<number>): void`** — Commits staged dictionary state into `target`, optionally excluding shed style IDs.
- **`createReplayDecodeContext(): ReplayDecodeContext`** — Creates a fresh stateful decoder context.
- **`resetReplayDecodeContext(context: ReplayDecodeContext): void`** — Clears strings, styles, `rootStyle`, pending reorder buffers, and session tracking on `context`.
- **`expandTransitiveStyleIds(styles: Record<number, VisualStyleRecord>, seedIds: Iterable<number>): Set<number>`** — Walks `ext` chains from `seedIds` and returns the full transitive closure of required style IDs.
- **`isGzipBytes(bytes: Uint8Array): boolean`** — Returns `true` when `bytes` starts with the gzip magic header (`0x1f 0x8b`).
- **`readBinaryInputBytes(input: ReplayBinaryInput): Promise<Uint8Array>`** — Normalizes `Uint8Array`, `ArrayBuffer`, or `Blob` into a `Uint8Array`.
- **`estimateCompactBoxBytes(box: VisualBox): number`**, **`estimateCompactStyleBytes(style: VisualStyleRecord): number`**, **`estimateCompactEventBytes(event: ReplayEvent): number`** — Fast UTF-8 wire-size estimators used for ring-buffer and beacon budgeting without `JSON.stringify` allocations.

```typescript
import { expandTransitiveStyleIds, isGzipBytes } from '@webergency-utils/replay/codec';

const neededIds = expandTransitiveStyleIds( decoded.styles, [ 3 ] );
const gzipped   = isGzipBytes( new Uint8Array([ 0x1f, 0x8b, 0x08 ]) );
console.log( neededIds.has( 3 ), gzipped ); // true, true
```

---

### Compaction, Scanner & Style Helpers (`@webergency-utils/replay`)

### `createCompactorKernel(seed?: CompactorKernelSnapshot | null): CompactorKernel`

Creates a standalone zero-closure motion compaction kernel for trajectory simplification and cyclic CSS loop extraction.

- `seed` (`CompactorKernelSnapshot | null`, optional) — Previously exported kernel snapshot (`kernel.exportState()`) used when migrating work between a Web Worker and main-thread fallback.

**Returns:** `CompactorKernel` (`ingest`, `settleUpTo`, `flushAll`, `truncateAll`, `getMinUnsettledSeq`, `exportState`).

```typescript
import { createCompactorKernel } from '@webergency-utils/replay';

const kernel = createCompactorKernel();
kernel.ingest([
    { kind : 'sample', targetId : 1, timestamp : 0,   opacity : '0', transform : 'translate(0px, 12px)' },
    { kind : 'sample', targetId : 1, timestamp : 200, opacity : '1', transform : 'translate(0px, 0px)' }
], 200, 1 );
const { events } = kernel.flushAll( 400 );
```

### `StyleRegistry`

Deduplicating style dictionary class (`new StyleRegistry()`) that factors shared CSS declarations into prototype base entries linked via `ext`.

- **Properties:** `size: number` (unique registered style entries), `cacheVersion: number` (monotonic dictionary mutation counter).
- **Methods:**
  - `register(style: VisualStyleRecord): number` — Interns `style` and returns its positive integer `styleId`.
  - `getStyle(id: number): VisualStyleRecord | undefined` — Looks up a single style record by ID.
  - `exportStyles(): Record<number, VisualStyleRecord>` — Exports the complete `styleId -> VisualStyleRecord` dictionary.
  - `clear(): void` — Resets all registered styles.

```typescript
import { StyleRegistry, resolveEffectiveStyleRecord } from '@webergency-utils/replay';

const registry = new StyleRegistry();
const id       = registry.register({ color : '#111827', fontSize : '14px', bg : '#ffffff' });
const resolved = resolveEffectiveStyleRecord( id, registry.exportStyles() );
```

### Scanner & Masking Utility Functions

- **`resolveEffectiveStyleRecord(styleId: number, styles: Record<number, VisualStyleRecord>): VisualStyleRecord`** — Flattens `ext` inheritance chains (cycle-safe) into a single merged `VisualStyleRecord`.
- **`resolveEffectiveViewportMarginPx(explicit: number | undefined, viewportH: number): number`** — Resolves vertical viewport lead-band margin (`Math.max(0, explicit)` when provided, otherwise `Math.max(100, viewportH)`).
- **`maskText(value: string): string`** — Masks non-empty strings containing non-whitespace characters into a fixed-length `'••••••••'` placeholder so character and word lengths are not leaked.
- **`shouldMaskElement(element: Element, options?: MaskCheckOptions): boolean`** — Determines whether `element` requires text/input masking based on `type="password"`, sensitive `autocomplete` tokens, `data-replay-mask`, `[contenteditable]`, `maskAllInputs`, or `maskSelector`.
- **`hasVisualSurface(computed: CSSStyleDeclaration): boolean`**, **`getDirectText(element, opts?, getStyle?): string`**, **`isVisuallyActive(element, computed, precomputedDirectText?, opts?): boolean`** — Predicates determining whether a DOM element paints visible surface or text.
- **`extractInheritedStyleFromComputed(computed)`**, **`extractRootInheritedStyle(root, getStyle?)`**, **`extractVisualStyle(element, computed, hasText, inheritedContext?)`** — Computed-style extractors producing minimal `VisualStyleRecord` diffs.
- **`buildVisualBox(element, id, order, scrollX, scrollY, styleRegistry, maskAllInputs, maskSelector?, baseHref?, ignoreSelector?): VisualBox | null`** — Projects a single live DOM `Element` into a `VisualBox` (or `null` when invisible/ignored).

---

### Key Interfaces & Type Aliases

### `ReplayRecorderOptions`

Configuration object accepted by `createRecorder` and `new ReplayRecorder`:

| Property | Type | Default | Description |
| --- | --- | --- | --- |
| `root` | `HTMLElement` | `document.body` | Root subtree to observe and scan. |
| `mode` | `'continuous' \| 'ring-buffer'` | `'continuous'` | Streaming chunk mode or rolling incident clip mode. |
| `ringBufferMs` | `number` | `60000` | Rolling retention window in `'ring-buffer'` mode (ms). |
| `chunkIntervalMs` | `number` | `undefined` | Optional automatic flush interval in `'continuous'` mode (ms). |
| `maxDurationMs` | `number` | `undefined` | Optional hard cap on total recording duration (ms). |
| `ignoreSelector` | `string` | `undefined` | CSS selector excluding matching subtrees from capture (in addition to `[data-replay-ignore]`). |
| `maskAllInputs` | `boolean` | `false` | Masks `<input>`, `<textarea>`, `<select>`, and `[contenteditable]` values/text. |
| `maskSelector` | `string` | `undefined` | CSS selector masking text and form controls inside matching subtrees (in addition to `[data-replay-mask]`). |
| `captureConsoleError` | `boolean` | `true` | Hooks `console.error` to emit `ReplayErrorEvent` pins. |
| `maskErrorMessages` | `boolean` | `Boolean(maskAllInputs \|\| maskSelector)` | Redacts error messages, stack headers, and `meta` strings. |
| `endpoint` | `string \| ReplayEndpointResolver` | `undefined` | HTTP `POST` ingest URL (or resolver `(meta) => url`) for `flushChunk` / `flushClip` / unload flushes. |
| `headers` | `Record<string, string> \| ReplayHeadersResolver` | `undefined` | Custom HTTP headers sent on `fetch` transport flushes. |
| `timeoutMs` | `number` | `10000` | HTTP `fetch` timeout in ms (`0` disables). |
| `onFlush` | `(payload: ReplayRecording, meta: ReplayFlushMeta) => void \| Promise<void>` | `undefined` | Callback invoked on each chunk, clip, or unload flush. |
| `onTransportError` | `(error: unknown) => void` | `undefined` | Callback invoked when background `fetch` or `onFlush` fails. |
| `flushCooldownMs` | `number` | `10000` | Minimum cooldown between `flushClip()` calls in `'ring-buffer'` mode. |
| `lookaheadWindowMs` | `number` | `2000` | Motion/flaw settlement lookahead window before folding/flushing. |
| `idleSliceBudgetMs` | `number` | `4` | Per-idle-callback DOM scan budget (ms). |
| `viewportMarginPx` | `number` | `undefined` | Explicit viewport lead band (px); omitted uses `max(100, viewportH)` vertically and `100` horizontally. |
| `maxDormantBoxes` | `number` | `2000` | Maximum cached off-screen boxes retained before dormant eviction. |
| `inlineSmallAssets` | `boolean` | `false` | Inlines small same-origin `<img>` assets as `data:` URLs up to `maxInlineAssetBytes`. |
| `captureCanvas` | `boolean` | `false` | Periodically snapshots same-origin `<canvas>` elements as `data:` URLs. |
| `maxInlineAssetBytes` | `number` | `32768` | Maximum byte size for inlined assets/fonts (`32 KiB`). |
| `canvasThrottleMs` | `number` | `1000` | Minimum interval between `<canvas>` data-URL captures (ms). |
| `pointerThrottleMs` | `number` | `50` | Pointer move sampling throttle (ms). |
| `scrollThrottleMs` | `number` | `120` | Scroll event sampling throttle (ms). |
| `mutationThrottleMs` | `number` | `100` | Dirty mutation batching throttle (ms). |
| `keyframeBudget` | `Partial<KeyframeBudgetConfig>` | `undefined` | Thresholds governing automatic full-snapshot Promotion vs. incremental patches. |
| `flawThresholds` | `Partial<FlawThresholdConfig>` | `undefined` | Thresholds for `'repeated-non-clickable'` and `'dead-control'` UX flaw detection. |
| `onEvent` | `(event: ReplayEvent, stats: ReplayStats) => void` | `undefined` | Live observer callback invoked as events are recorded. |
| `onError` | `(errorEvent: ReplayErrorEvent, recording: ReplayRecording) => void` | `undefined` | Callback invoked when runtime or console errors are captured. |

### `ReplayPlayerOptions`

Configuration object accepted by `createPlayer` and `new ReplayPlayer`:

| Property | Type | Default | Description |
| --- | --- | --- | --- |
| `speed` | `number` | `1` | Initial playback speed multiplier. |
| `autoPlay` | `boolean` | `false` | Starts playback automatically once initial frames load. |
| `loop` | `boolean` | `false` | Restarts from `0ms` (or first flaw window) upon reaching the end. |
| `controls` | `boolean` | `true` | Renders built-in timeline scrubber, pin markers, speed, scale, flaw-reel, and fullscreen controls inside `player.shadowRoot`. |
| `scaleMode` | `'fit' \| 'actual'` | `'fit'` | Scales stage proportionally to fit container (`'fit'`) or renders unscaled (`'actual'`). |
| `showSkipped` | `boolean` | `false` | Displays placeholder labels for skipped/cross-origin `<canvas>`, `<video>`, and `<iframe>` boxes. |
| `flawReel` | `boolean` | `false` | Automatically jumps across idle stretches between `FlawReelWindow` segments. |
| `viewportMarginPx` | `number` | `0` | Stage pre-mount lead band (px) around the viewport and scroll containers. |
| `assetBaseUrl` | `string` | `undefined` | Base URL (`http:` / `https:`) used to resolve relative `<img>`, CSS `background-image`, and `@font-face` URLs; when omitted, relative asset URLs are blocked. |
| `onTick` | `(currentTimeMs: number, durationMs: number) => void` | `undefined` | Fired on playback ticks and seeks. |
| `onError` | `(errorEvent: ReplayErrorEvent) => void` | `undefined` | Fired when playback crosses a `ReplayErrorEvent` pin. |
| `onFlaw` | `(flaw: ReplayFlawEvent) => void` | `undefined` | Fired when playback crosses a `ReplayFlawEvent` pin. |
| `onStateChange` | `(playing: boolean) => void` | `undefined` | Fired whenever `isPlaying` transitions. |
| `onFullscreenChange` | `(isFullscreen: boolean) => void` | `undefined` | Fired when fullscreen mode enters or exits (including `false` on `destroy()`). |

### Supporting Exported Types

- **Events (`ReplayEvent` union):** `ReplaySnapshotEvent`, `ReplayPatchEvent`, `ReplayPointerEvent`, `ReplayClickEvent`, `ReplayScrollEvent`, `ReplayResizeEvent`, `ReplayInputEvent`, `ReplayErrorEvent` (`ReplayErrorSource`), `ReplayAnimationEvent` (`ReplayAnimationKeyframe`), `ReplayFlawEvent` (`ReplayFlawKind`, `ReplayFlawPriority`), `ReplayHoverEvent`.
- **Wire & Frame Types:** `ReplayRecording`, `DecodedReplayFrame`, `ReplayStats`, `ReplayFrameInput`, `ReplayBinaryInput`, `ReplayFlushMeta`, `ReplayFlushEncoding`, `ReplayCaptureMode`, `ReplayEndpointResolver`, `ReplayHeadersResolver`, `SessionDictionaryState`, `ReplayDecodeContext`, `DecompressReplayFrameOptions`, `CompactStatsTuple`, `CompactStyleTuple`, `CompactRootStyleTuple`, `CompactBoxTuple`, `CompactMoveTuple`, `CompactKeyframeTuple`, `CompactEventTuple`.
- **Geometry, Style & Compaction Types:** `VisualBox`, `VisualGeometryUpdate`, `VisualStyleRecord`, `InheritableStyleKey`, `MaskCheckOptions`, `KeyframeBudgetConfig`, `FlawThresholdConfig`, `FlawReelWindow`, `FoldedViewportState`, `CompactorKernel`, `CompactorKernelResult`, `CompactorInputItem`, `CompactorBatchItem`, `CompactorPropertySample`, `CompactorDiscretePatchItem`, `CompactorNodeRemovedItem`, `CompactorTransitionEndItem`, `CompactorTransitionSpecItem`, `CompactorCssLoopSpecItem`, `CompactorVisibilityGapItem`, `CompactorKeyframeProps`.

### Constants

- **`REPLAY_PROTOCOL_VERSION`** (`3`) — Active wire protocol version.
- **`REPLAY_WIRE_MODE`** (`{ CONTINUOUS: 0, RING_BUFFER: 1 }`) & **`REPLAY_CAPTURE_MODE`** (`{ CONTINUOUS: 'continuous', RING_BUFFER: 'ring-buffer' }`) — Capture/wire mode enums.
- **`REPLAY_EVENT_OPCODE`** (`0`–`10`) & **`REPLAY_EVENT_TYPE`** (`'snapshot'`, `'patch'`, `'pointer'`, `'click'`, `'scroll'`, `'resize'`, `'input'`, `'error'`, `'animation'`, `'flaw'`, `'hover'`) — Event opcodes and discriminators.
- **`REPLAY_FLAW_KIND`** (`{ REPEATED_NON_CLICKABLE: 'repeated-non-clickable', DEAD_CONTROL: 'dead-control' }`) & **`REPLAY_FLAW_PRIORITY`** (`{ HIGH: 'high', LOW: 'low' }`) — UX flaw discriminators.
- **`DEFAULT_MAX_DECOMPRESSED_BYTES`** (`33554432`) — Default `32 MiB` gzip decompression cap.
- **`DEFAULT_VIEWPORT_MARGIN_PX`** (`100`) — Default horizontal and minimum vertical viewport lead margin in pixels.
- **`STYLE_PROP_KEYS`** (`readonly string[]`) & **`INHERITABLE_STYLE_KEYS`** (`readonly InheritableStyleKey[]`) — Ordered CSS property keys encoded in `VisualStyleRecord` tuples.
- **`SAFE_STAGE_TAGS`**, **`VISUAL_TAGS`**, **`IGNORED_TAGS`**, **`INTERACTIVE_TAGS`**, **`INTERACTIVE_SELECTOR`**, **`TRANSPARENT_VALUES`** — Tag sets and selectors governing scanner filtering and safe stage reconstruction.

## Troubleshooting

### Relative images, CSS backgrounds, or fonts do not load in `ReplayPlayer`

- **Cause:** Recordings frequently play back on an admin or analytics origin different from the recorded site. By default (`assetBaseUrl: undefined`), `ReplayPlayer` blocks relative URLs (`./logo.png`, `/fonts/inter.woff2`) so untrusted recordings cannot trigger unintended same-origin requests against the viewer origin.
- **Diagnostic Check:** Inspect whether recorded `VisualBox.src`, `bgImage`, or `@font-face` rules use relative paths instead of absolute `https://` URLs.
- **Fix:** Pass `assetBaseUrl` in `ReplayPlayerOptions` (for example `assetBaseUrl: 'https://recorded-app.example.com/'`) so relative URLs resolve safely against the recorded origin.

### Querying stage elements with `container.querySelector(...)` returns `null`

- **Cause:** `ReplayPlayer` encapsulates its stage and controls inside an open `ShadowRoot` attached to `<div data-replay-player-host="1">` so host page CSS cannot corrupt playback layout.
- **Diagnostic Check:** `container.children` contains only the `[data-replay-player-host="1"]` host element.
- **Fix:** Query inside `player.shadowRoot` (for example `player.shadowRoot.querySelector('[data-box-id="1"]')`).

### `parseReplayRecordingInput` throws `Error: Use decompressReplayFrame()`

- **Cause:** A gzip-compressed `Uint8Array` (starting with `0x1f 0x8b`) was passed to synchronous `parseReplayRecordingInput` or `decodeReplayFrame`.
- **Diagnostic Check:** Check `isGzipBytes(bytes)`.
- **Fix:** Await `const wire = await decompressReplayFrame(bytes)` before calling `decodeReplayFrame(wire, decodeContext)`, or pass the `Uint8Array` directly to `createPlayer(container, bytes)` and `await player.ready`.

### Cross-origin `@font-face` rules or `<canvas>` snapshots are omitted

- **Cause:** Browser CORS policy blocks `CSSStyleSheet.cssRules` reads on cross-origin `<link rel="stylesheet">` tags without `crossorigin="anonymous"`, and tainted `<canvas>` elements throw `SecurityError` on `toDataURL()`.
- **Diagnostic Check:** Verify `crossorigin="anonymous"` and `Access-Control-Allow-Origin` headers on external font stylesheets and canvas image sources.
- **Fix:** Add `crossorigin="anonymous"` to external font `<link>` tags (or enable `showSkipped: true` in `ReplayPlayerOptions` to inspect placeholder labels for skipped media).

## Maintenance

This package is actively maintained.

Bug reports and pull requests are welcome. Security issues and critical
regressions are prioritized. New features are considered when they align
with the package's existing scope.
