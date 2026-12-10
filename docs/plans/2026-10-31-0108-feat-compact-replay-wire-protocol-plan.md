---
title: Compact Replay Wire and Storage Protocol - Plan
type: feat
date: 2026-10-31
topic: compact-replay-wire-protocol
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-brainstorm
execution: code
---

# Compact Replay Wire and Storage Protocol - Plan

## Goal Capsule

- **Objective:** Reduce session replay network bandwidth, synchronous tab-close beacon size, and at-rest storage footprint across both JSON databases and blob stores while enabling backends to verify gap-free frame sequences and flush contiguous streams without race conditions or extra runtime dependencies.
- **Means:** Replace the v1 object-keyed JSON recording format across recorder exports, flush callbacks, network transport, and player ingestion with a `v: 2` positional-tuple envelope, an append-only session delta dictionary for continuous streams (with self-contained standalone clips and local exports), 1-based monotonic per-session frame numbers, built-in Web Streams gzip compression on asynchronous paths, and a public decoded inspection projection (KTD1, KTD2, KTD3, KTD4, KTD5).
- **Product authority:** Owns the `@webergency-utils/replay` wire/storage frame schema, codec and stream compression helpers, client-side sequence numbering, unload shedding, player frame ingestion, and demo Wire Payload Debug Inspector; excludes backend storage services and server-side gap-buffering implementations.
- **Authority hierarchy:** Product Requirements R1-R16 govern product behavior; Key Technical Decisions KTD1-KTD5 govern implementation mechanisms within cited R constraints; Implementation Units U1-U6 execute those decisions without overriding either.
- **Stop conditions:** All U1-U6 unit verifications, Verification Contract gates, and Definition of Done criteria pass with zero lint, typecheck, build, or test failures.
- **Execution profile:** Dependency-ordered implementation across U1 through U6 inside `replay/`, verifying isolated codec and ring-buffer foundations (U1, U2) in Vitest before wiring transport (U3), recorder session streaming (U4), player ingestion (U5), and demo/bundle benchmark verification (U6).
- **Tail ownership:** Local verification gates run inside `replay/` per the Verification Contract; commit or PR actions follow the invoking execution workflow and user preference.
- **Open blockers:** None.

---

## Product Contract

Product Contract preservation: changed: R2, R6, F1, F3, AE5 (and Key Decision 2) — user-directed planning revision replaced per-frame dictionary resending on continuous streams with an append-only session delta dictionary keyed to sequential 1-based `frameNumber` ordering while keeping standalone ring-buffer clips and local exports self-contained; planning-deferred questions resolved into KTD1-KTD5 and Vitest `jsdom` Web Streams runtime behavior clarified under Dependencies / Assumptions.

### Summary

Replace the verbose v1 replay payload format everywhere with a `v: 2` compact protocol built on positional tuple arrays, delta-encoded event timelines, sparse bitmask flags, numeric style property tags, and integer-indexed string tables that stream incrementally across continuous session frames while remaining self-contained on standalone clips and local exports. Pair the compact JSON structure with built-in browser `CompressionStream('gzip')` and `DecompressionStream('gzip')` on asynchronous paths at zero dependency cost, stamp every dispatched network frame with a 1-based monotonic `frameNumber` per session so backend ingestion can verify gap-free sequence continuity, and expose a human-readable decoded projection for tests and debug inspection.

### Problem Frame

In the v1 recording format (`src/types.ts`), roughly 60% to 75% of raw serialized UTF-8 bytes consist of repeated JSON property names across `VisualBox`, `VisualStyleRecord`, and high-frequency timeline events. A single scroll sample costs 62 bytes of JSON text to carry 16 bytes of numeric values, every retained visual box repeats a dozen field keys plus duplicated tag, selector, and class strings across sibling elements, and continuous streaming chunks in `src/recorder.ts` repeatedly re-emit `rootStyle`, `keyframesCss`, `rootVars`, `cssRules`, and previously transmitted styles. Even after deduplicating shared styles (`StyleRegistry`) and coalescing scroll bursts, a short 40-sweep interactive demo session serializes to ~63.9 KB of raw JSON.

That structural verbosity creates three concrete operational costs. First, uncompressed JSON stored directly in document or `jsonb` columns consumes 3x to 4x more storage than the underlying visual data warrants. Second, synchronous tab-close flushes on `pagehide` and `visibilitychange` in `src/transport.ts` must fit inside the `60000`-byte browser `sendBeacon` and `keepalive` ceiling, where asynchronous compression streams cannot run before the page terminates; verbose JSON forces progressive unload shedding to drop session history much earlier than necessary. Third, while continuous streaming chunks carry a 0-based `chunkIndex`, ring-buffer flaw clips, manual flushes, and unload beacons do not share a unified 1-based monotonic dispatch counter per session, leaving backend ingestion unable to tell whether concurrent requests represent a contiguous gap-free stream ready for immediate database commit.

### Key Decisions

- **Indexed tuple JSON paired with native browser gzip** (session-settled: user-approved — chosen over raw binary varint frames and columnar structure-of-arrays: stores natively in both JSON databases and compressed blob stores without Base64 overhead or parallel-column shedding fragility) — Governs R1, R3, R4, R5, R10, R11.
- **Append-only session delta dictionary for continuous streams with self-contained standalone clips and exports** (session-settled: user-directed — chosen over resending full string, style, and CSS dictionaries on every continuous frame: leverages gap-free `frameNumber` sequencing to transmit each string, style record, and CSS rule once per continuous session while keeping standalone ring-buffer clips and local exports independently playable) — Governs R2, R6.
- **Full protocol cutover replacing v1 everywhere** (session-settled: user-directed — chosen over a wire-only codec boundary with v1 backward compatibility: maintains one canonical compact format across recorder exports, flush callbacks, transport, and player without dual-format complexity) — Governs R13, R14.
- **Zero-dependency browser compression on async paths with synchronous tuple fallback** (session-settled: user-approved — chosen over bundling third-party compression libraries or omitting compression: uses built-in Web Streams gzip without bloating bundle size while keeping synchronous unload beacons fast and reliable) — Governs R10, R11, R12, R15.
- **1-based monotonic frame sequence numbering on dispatched frames only** (session-settled: user-directed — chosen over 0-based continuous-only chunk indices: gives backend ingestion a gap-free 1, 2, 3 sequence across every dispatched frame in a session while preventing local read-only inspections from creating false gaps) — Governs R7, R8, R9.
- **Human-readable decoded inspection alongside compact output** — Provides a decoded inspection projection so developers, unit tests, and the demo Debug Inspector can audit visual state and events clearly despite positional tuple encoding. Governs R16.

```mermaid
flowchart TB
  Capture["Recorder Session State (sessionId, nextFrameNumber = 1, SessionDictionaryState)"]
  SyncInspect["Read-Only Local Export (self-contained dictionary, no sequence mutation)"]
  Commit["Committed Flush Dispatch (assign frameNumber = 1, 2, 3... + commit dictionary delta)"]
  Tuple["Compact v2 Tuple Frame (strings[] + numeric styles + sparse boxes + delta events)"]
  AsyncPath{"Async Dispatch & CompressionStream Available?"}
  GzipSend["Web Streams Gzip -> Async HTTP Fetch / onFlush"]
  SyncSend["Uncompressed Compact Tuple JSON -> Unload Shedding -> onFlush + sendBeacon"]
  Server["Backend Ingestion (verify frameNumber continuity -> race-free DB / Blob flush)"]
  Player["ReplayPlayer & Debug Inspector (auto-decompress + stateful decode projection)"]

  Capture --> SyncInspect --> Tuple
  Capture --> Commit --> Tuple --> AsyncPath
  AsyncPath -->|Yes: live chunk or clip| GzipSend --> Server
  AsyncPath -->|No: pagehide unload or unsupported runtime| SyncSend --> Server
  GzipSend --> Player
  SyncSend --> Player
  Tuple --> Player
```

### Actors

- A1. **Browser Recorder & Transport** — Captures viewport snapshots, patches, and interaction timelines, packs compact `v: 2` tuple frames with incremental continuous or standalone dictionaries, assigns sequential per-session frame numbers on dispatch, and transmits via async `fetch` or synchronous unload `sendBeacon`.
- A2. **Backend Ingestion & Storage Service** — Receives compressed or uncompressed compact frames for a session, checks 1-based `frameNumber` continuity to detect in-flight gaps or out-of-order arrivals, and flushes contiguous streams into JSON database columns or blob storage without race conditions.
- A3. **Replay Player & Debug Inspector** — Loads compressed or uncompressed compact frames in sequence order for deterministic visual playback and renders both raw compact wire metrics and a human-readable decoded projection for debugging.

### Requirements

**Compact Frame Encoding & Session Dictionary Streaming**

- R1. Every emitted recording frame encodes visual boxes, style records, geometry updates, and timeline events as positional tuple arrays rather than repeated JSON property keys.
- R2. Every emitted recording frame interns strings into an integer-indexed string table, appending only newly discovered string entries across sequential continuous-session frames while emitting a full frame-local string table on standalone clips and local exports.
- R3. Event timelines encode timestamps as non-negative integer deltas and compact high-frequency spatial coordinates relative to prior frame state without cumulative rounding drift.
- R4. Boolean visual box attributes pack into integer bitmask flags while omitting empty optional fields and collections.
- R5. Style records map CSS properties to fixed numeric property identifiers while preserving shared base-style inheritance references.
- R6. Continuous dispatched frames emit only newly referenced strings, style records, CSS rules, keyframes, custom properties, and changed root styles since the prior committed frame in that session, whereas standalone ring-buffer flaw clips, clip unload beacons, and local read-only exports include the complete dictionary entries required to decode and replay in isolation.

**Monotonic Network Frame Sequencing**

- R7. Every frame committed for network dispatch or `onFlush` delivery within a recording session carries a 1-based integer `frameNumber` starting at `1` and increasing by `1` in synchronous commitment order without gaps.
- R8. Read-only local exports, empty no-op flush checks, sinkless background checks, and cooldown-suppressed checks do not increment the session `frameNumber` or mutate the committed continuous session dictionary.
- R9. Starting a new recording session or clearing the recorder resets `nextFrameNumber` to `1` and clears session dictionary and pending transport timer state alongside a fresh `sessionId`.

**Zero-Dependency Browser Compression & Unload Transport**

- R10. Live asynchronous dispatches compress the serialized compact frame using the runtime's built-in gzip `CompressionStream` when available, falling back cleanly to uncompressed compact tuple JSON when built-in stream compression is unavailable.
- R11. Synchronous `pagehide` and `visibilitychange` unload dispatches measure, progressively shed if needed, deliver to `onFlush`, and transmit directly as uncompressed compact tuple JSON within the `60000`-byte unload cap without awaiting asynchronous compression.
- R12. Dispatched frames expose `sessionId`, `frameNumber`, and compression metadata consistently across envelope fields and flush callbacks without injecting unrequested custom HTTP headers or mutating pre-signed endpoint URLs by default.

**Unified API Cutover, Zero-Bloat Packaging & Debuggability**

- R13. Recorder export methods, `onFlush` callbacks, network transport, and player ingestion switch exclusively to the `v: 2` compact protocol, rejecting legacy v1 payloads and removing v1 generation support.
- R14. The player ingests both uncompressed compact tuple frames and browser-gzipped compact frames across single frames and multi-frame continuous sessions, merging dictionary deltas and events in deterministic sequence order.
- R15. The package maintains zero runtime `dependencies` in `package.json` across `cjs`, `esm`, `iife`, and TypeScript declaration builds.
- R16. The public API and `examples/index.html` Wire Payload Debug Inspector expose a human-readable decoded representation alongside the raw compact wire payload, `frameNumber`, and uncompressed/compressed byte measurements.

### Key Flows

- F1. **Live Asynchronous Frame Dispatch**
  - **Trigger:** Periodic continuous chunk timer, adaptive keyframe boundary, settled flaw clip, or manual `flushChunk` / `flushClip` while the page is active.
  - **Actors:** A1, A2
  - **Steps:** A1 synchronously snapshots the pending batch, assigns the next sequential `frameNumber` per R7, packs a compact `v: 2` frame committing only newly discovered dictionary entries in continuous mode (or a self-contained slice in ring-buffer mode) per R2 and R6, pipes the serialized UTF-8 bytes through built-in gzip `CompressionStream` per R10, delivers payload and wire metadata to `onFlush` and `fetch` per R12, and A2 verifies `sessionId` and `frameNumber` continuity before flushing contiguous frames to storage.
  - **Covered by:** R1, R2, R3, R4, R5, R6, R7, R10, R12

- F2. **Synchronous Tab-Close Unload Beacon**
  - **Trigger:** Browser fires `pagehide` or `visibilitychange` to `hidden` with unsent recording state and an active transport sink.
  - **Actors:** A1, A2
  - **Steps:** A1 synchronously settles in-flight motion, assigns the next sequential `frameNumber` per R7, packs the compact tuple frame, applies progressive unload shedding against the compact UTF-8 byte length when exceeding `60000` bytes per R11 while committing only surviving dictionary entries, invokes `onFlush` with the post-shed payload, and dispatches synchronously via `navigator.sendBeacon` or `keepalive` `fetch` without awaiting async gzip.
  - **Covered by:** R1, R6, R7, R11, R12

- F3. **Local Read-Only Export, Playback & Debug Inspection**
  - **Trigger:** Consumer calls `exportRecording()`, opens the Wire Payload Debug Inspector in `examples/index.html`, or loads stored frames into `ReplayPlayer`.
  - **Actors:** A1, A3
  - **Steps:** A1 emits a self-contained compact tuple frame without advancing `frameNumber` or mutating the session delta dictionary per R8; A3 loads either raw compact frames synchronously or gzipped binary frames via built-in gzip `DecompressionStream` per R14, accumulates continuous session dictionaries in `frameNumber` order, and renders both wire-size telemetry and a human-readable decoded breakdown in the Debug Inspector per R16.
  - **Covered by:** R2, R6, R8, R13, R14, R16

### Acceptance Examples

- AE1. **Concurrent async gzip dispatches preserve monotonic capture and dictionary order**
  - **Covers R2, R6, R7, R10, R12.**
  - **Given:** An active continuous session has not yet dispatched any frames, so its next `frameNumber` is `1`.
  - **When:** A large initial snapshot frame begins asynchronous gzip `CompressionStream` compression and a smaller subsequent delta frame is triggered before the first frame finishes compressing or transmitting.
  - **Then:** The initial snapshot frame synchronously commits `frameNumber = 1` and initial dictionary indices `0..K`, while the second frame synchronously commits `frameNumber = 2` and string base `K + 1`, allowing the server to reorder `1` before `2` with zero race or dictionary mismatch if `2` arrives first.

- AE2. **Read-only local inspection and empty checks never create sequence or dictionary gaps**
  - **Covers R7, R8, R9, R16.**
  - **Given:** A continuous recording session has dispatched its first network frame with `frameNumber = 1`.
  - **When:** A new badge mounts, the developer refreshes the Debug Inspector five times via `exportRecording()`, an empty chunk check runs with zero pending events, and then a non-empty chunk dispatches over the network.
  - **Then:** Each local `exportRecording()` call returns a self-contained compact frame without bumping `frameNumber` or marking the new badge's strings as already sent, the second network dispatch carries `frameNumber = 2` including the new badge's delta dictionary entries, and a subsequent `recorder.clear()` starts a fresh `sessionId` whose next dispatch carries `frameNumber = 1`.

- AE3. **Synchronous unload bypasses async gzip while fitting 3x more history under the unload cap**
  - **Covers R1, R6, R7, R11.**
  - **Given:** A session has dispatched `frameNumber = 1` and accumulated a ring-buffer flaw clip that would have measured ~`64 KB` in v1 verbose JSON versus ~`19 KB` in v2 compact tuple JSON.
  - **When:** `pagehide` fires abruptly.
  - **Then:** `onFlush` and `sendBeacon` are invoked synchronously in the same event turn with an identical uncompressed self-contained compact tuple payload carrying `frameNumber = 2` and zero progressive history shedding.

- AE4. **Graceful fallback when built-in Web Streams compression is absent**
  - **Covers R10, R14.**
  - **Given:** The runtime environment lacks `CompressionStream` or `DecompressionStream`, such as a restricted embedded WebView or a test with Web Streams compression globals stubbed out.
  - **When:** A live chunk or clip dispatches and `ReplayPlayer` loads the emitted payload.
  - **Then:** Transport sends uncompressed compact tuple JSON (`encoding: 'identity'`) without throwing, and `ReplayPlayer` ingests and plays the frame identically.

- AE5. **Continuous delta frames omit previously sent dictionary entries while standalone clips decode in isolation**
  - **Covers R2, R6, R14.**
  - **Given:** Frame `1` of a continuous session emitted the page's initial strings, styles, and sliced CSS rules.
  - **When:** Frame `2` dispatches pure scroll, pointer, click, and existing-style patch activity (while in a separate ring-buffer session a flaw clip dispatches mid-visit as `frameNumber = 2`).
  - **Then:** Continuous Frame `2` omits previously emitted strings, styles, `cssRules`, `keyframesCss`, `rootVars`, and unchanged `rootStyle` (0 resent dictionary bytes) and plays cleanly when loaded with Frame `1`, while the standalone ring-buffer flaw clip carries its full required dictionary slice and plays in isolation without Frame `1`.

### Success Criteria

- Uncompressed compact tuple payload size for the 40-sweep interactive demo benchmark in `examples/index.html` drops by at least 60% compared to the `63.9 KB` v1 baseline, targeting `24 KB` or less of raw JSON.
- Browser-gzipped payload size for the same 40-sweep demo session drops by at least 85% compared to the `63.9 KB` v1 baseline, targeting `6 KB` or less compressed.
- Continuous delta frames containing only scroll, pointer, click, and existing-style geometry patches transmit zero repeated style records, CSS rules, or previously interned strings.
- Minified bundle size grows by no more than `4 KB` while preserving zero runtime `dependencies` per R15.
- All four repository verification gates (`npm run lint`, `npm run typecheck`, `npm test`, and `npm run coverage`) pass with updated compact-protocol unit and integration suites.

### Scope Boundaries

- **Legacy v1 format support excluded:** Neither v1 verbose JSON emission nor v1 playback compatibility shims remain in the codebase.
- **Cross-clip delta dictionaries in ring-buffer mode excluded:** Ring-buffer flaw clips remain standalone self-contained windows because uneventful intervals between clips are discarded by design; incremental session delta dictionaries apply strictly to contiguous `continuous` mode streams.
- **Server-side ingestion storage and retransmission queues excluded:** `@webergency-utils/replay` guarantees gap-free sequential `frameNumber` assignment and envelope/callback metadata on the client; server gap buffering, retry orchestration, and database write adapters live in the consuming backend.
- **External serialization or compression dependencies excluded:** No `protobufjs`, `grpc-web`, `pako`, `fflate`, or code-generated schema runtimes may be added.

#### Deferred to Follow-Up Work

- Optional backend reference snippet or middleware example showing gap-free `frameNumber` holding window and Postgres `jsonb` / S3 blob ingestion in documentation once the v2 client protocol lands.

### Dependencies / Assumptions

- Modern evergreen browsers and Node 18+ (including Vitest's `jsdom@26` test environment via Node's `globalThis`) expose built-in `CompressionStream('gzip')` and `DecompressionStream('gzip')`, while `jsdom@26`'s `window.Blob` omits `.stream()` and `.arrayBuffer()`, requiring direct `Uint8Array` stream piping rather than `Blob` stream adapters; restricted runtimes without `CompressionStream` exercise the uncompressed compact tuple fallback.
- Browser `navigator.sendBeacon` and `keepalive` `fetch` enforce a ~64 KiB synchronous payload ceiling (`DEFAULT_UNLOAD_BEACON_CAP_BYTES = 60000` in `src/constants.ts`) and cannot await asynchronous stream compression during `pagehide`.

### Sources / Research

- `src/types.ts` — Current v1 `ReplayRecording`, `VisualBox`, `VisualStyleRecord`, and `ReplayEvent` union definitions where repeated property keys dominate UTF-8 byte size.
- `src/transport.ts` — Current `JSON.stringify` serialization, `KEEPALIVE_FETCH_QUOTA_BYTES` (`65536`), progressive `60000`-byte unload shedding ladder, `pruneUnusedStyles` gap on transitive `ext` bases, `onFlush` ordering relative to unload shedding, and `sendBeacon` / `fetch` dispatch paths.
- `src/recorder.ts` — Continuous chunk assembly (`#buildContinuousChunkRecording` re-emitting `cssRules`, `keyframesCss`, `rootVars`, and `rootStyle`), ring-buffer clip export (`flushClip`), read-only `exportRecording`, incremental byte estimation in `getStats`, and `start` / `stop` / `clear` lifecycle.
- `src/state-folder.ts` and `src/player.ts` — `RollingRingBuffer`, `StateFolder` checkpoint folding, and synchronous `ReplayPlayer.loadRecording` / `appendChunk` multi-chunk ingestion.
- `src/scanner.ts`, `src/styles.ts`, and `src/compactor.ts` — `StyleRegistry` `ext` inheritance factoring, `StyleSheetSlicer` integer rule IDs, `measureUtf8Bytes`, and zero-closure `createCompactorKernel()` `Blob` worker serialization invariant.
- `src/tests/mocks/browser-apis.ts` and `src/tests/notes.md` — `createTransportSpies()` `fetch` / `sendBeacon` spy capture and `jsdom@26` `Blob` mocking rules.
- `examples/index.html` — Interactive demo playground and `#payload-debug-dialog` Wire Payload & Sent Data Debug Inspector.
- `../mongodb-model/docs/solutions/architecture-patterns/batched-aggregator-observability-attribution.md` — Institutional learning governing synchronous sequence-ID attribution prior to overlapping async batch execution.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Frame-boundary codec (`src/codec.ts`) with `v: 2` short-key envelope, sparse bitmask-tail tuples, quantized delta accumulators, and `DecodedReplayFrame` projection** (session-settled: user-approved — chosen over storing positional tuples inside live capture/player memory and over raw binary varint or columnar SoA frames: preserves fast, readable DOM diffing, zero-closure worker compaction, and paused stage inspection while storing natively in JSON columns and compressed blobs). Instantiates R1, R3, R4, R5, R13, and R16 by keeping live capture (`src/scanner.ts`, `src/styles.ts`, `src/compactor.ts`, `src/flaws.ts`), `StateFolder`, `DesignerInspector`, and live `ReplayPlayer` reconciliation on rich domain structs, renaming the human-readable recording struct to `DecodedReplayFrame` (`version: 2`, `frameNumber?: number`), and redefining `ReplayRecording` as the compact `v: 2` wire/storage envelope. A thin top-level JSON object (`v: 2`, `ts`, `d`, `st`, `e`, plus omitted-when-empty `sid`, `fn`, `m`, `so`, `tu`, `sb`, `s`, `sy`, `rs`, `cr`, `kf`, `rv`, `bc`) lets JSON databases index `v`, `sid`, and `fn` directly while `s`, `sy`, and `e` hold positional tuple arrays. `VisualStyleRecord` tuples preserve session-stable `styleId`s, `ext` inheritance (`0`, `number`, or `number[]`), and fixed numeric property IDs `0..32`. `VisualBox`, `VisualGeometryUpdate`, and `ReplayAnimationKeyframe` tuples pack booleans (including 2-bit tri-state `checked` and `fixed`) and optional-field presence flags into SMI bitmasks, appending only present optional values in bit order with zero `null` padding so future optional fields append safely to high bits. Event tuples (`opcode` `0..10`) delta-encode timestamps and spatial coordinates against quantized integer accumulators (`qTs = Math.max(prevQTs, Math.round(ts))`) and a per-frame, per-target (`targetId ?? 0`) scroll coordinate map to eliminate cumulative float drift and interleaved container-scroll jumps. `decodeReplayFrame` strictly validates `v === 2` (throwing on legacy v1 or malformed frames per R13), string bounds, numeric property tags, and cyclic `ext` chains.
- KTD2. **Synchronous append-only `SessionDictionaryState` for continuous streams paired with stateful `ReplayDecodeContext` and ephemeral standalone closure** (session-settled: user-directed — chosen over resending full string, style, and CSS dictionaries on every continuous frame: transmits each string, style record, and CSS rule once across sequential continuous frames while keeping standalone clips and local exports independently playable). Instantiates R2, R6, R8, R9, and R14 by maintaining an append-only `SessionDictionaryState` (`stringToId`, `nextStringId`, `emittedStyleIds`, `emittedCssRuleIds`, `emittedKeyframeNames`, `emittedRootVars`, `emittedRootStyleKey`) on `ReplayRecorder` for committed `continuous` frames. Frame `1` emits `s` starting at index `0`; subsequent continuous frames intern existing strings to prior indices `0..K`, assign `K + 1..M` to newly discovered strings, emit `sb: K + 1` (`stringBase`, omitted when `0` or when `s` is empty) plus only the delta slice `s`, and emit only unemitted transitive `ext`-expanded `styleId`s, unemitted `cssRules` (emitting global `@font-face` and `[data-replay-stage]` rules once), new `keyframesCss`, new or changed `rootVars`, and changed `rootStyle`. Standalone `ring-buffer` clips and read-only `exportRecording()` calls encode against a fresh ephemeral dictionary without reading or mutating `SessionDictionaryState`. Public `createReplayDecodeContext()` accumulates `strings` (placed at `sb`), `styles`, `cssRules`, `keyframesCss`, `rootVars`, and `rootStyle` across sequential frames for `decodeReplayFrame(frame, context)`, `ReplayPlayer`, and the Demo Debug Inspector, while 1-arg `decodeReplayFrame(frame)` decodes any self-contained frame directly.
- KTD3. **Synchronous dispatch commitment gate for 1-based `frameNumber`, non-disposing `transport.resetSession()`, and post-truncation keyframe healing** (session-settled: user-directed — chosen over 0-based continuous-only `chunkIndex` and pre-sink sequence increments: guarantees gap-free 1, 2, 3 continuity across concurrent async compressions while preventing local inspections, sinkless timers, or stale session timers from creating gaps). Instantiates R7, R8, and R9 by initializing `#nextFrameNumber = 1` and allocating `frameNumber = this.#nextFrameNumber++` synchronously at the exact commitment point—after verifying non-empty events, active cooldown clearance, and either an active transport sink (`Boolean(endpoint || onFlush)`) on auto-triggered background flushes or an explicit manual `flushChunk()` / `flushClip()` call, and strictly before entering any `async` compression or network boundary. Auto-triggered adaptive keyframe boundaries, `chunkIntervalMs` timers, high-priority clip timers, and unload handlers check `transport.hasSink` first so in-memory-only recorders never drain `#pendingChunkEvents` or advance `#nextFrameNumber`. Committed `frameNumber` and `SessionDictionaryState` advances are never rolled back on downstream `fetch` failure so concurrent in-flight frames never collide on sequence numbers. `start()` and `clear()` regenerate `sessionId`, reset `#nextFrameNumber = 1` and `#sessionDict`, and invoke `transport.resetSession()` to cancel pending settlement timers and clear cooldown/deferred flags from the prior session while letting already-committed in-flight requests finish. If a continuous `visibilitychange` unload flush sheds data (`truncatedUnload: true`) and recording continues when the tab becomes `visible` again, the recorder forces a fresh `snapshot` keyframe on the next post-return activity so subsequent delta frames self-heal evicted boxes.
- KTD4. **Direct `Uint8Array` Web Streams gzip pipeline, CORS- and pre-signed-URL-safe wire contract, and pre-`onFlush` trial-dictionary unload shedding** (session-settled: user-approved — chosen over `Blob.prototype.stream()` / `Response(blob)` adapters, default custom `X-Replay-*` headers, query-string mutation, and post-`onFlush` shedding: avoids `jsdom@26` `Blob` corruption, prevents cross-origin preflight and pre-signed URL regressions, and ensures callbacks and beacons observe identical post-shedding payloads). Instantiates R10, R11, R12, R15, and R16 by piping `TextEncoder` `Uint8Array` bytes directly into `CompressionStream('gzip').writable.getWriter()` and reading chunks via `readable.getReader()` (and symmetrically for `DecompressionStream('gzip')`, reading `Blob` inputs via `blob.arrayBuffer()` with `FileReader` fallback). Binary buffers auto-detect gzip magic bytes (`0x1f, 0x8b`) versus raw UTF-8 JSON bytes. Live async dispatches run inside `#runInternal` re-entrancy isolation whenever `Boolean(endpoint || onFlush)`, compressing to `Uint8Array` (`encoding: 'gzip'`, `Content-Type: application/gzip`) when `CompressionStream` exists and falling back to UTF-8 JSON string (`encoding: 'identity'`, `Content-Type: application/json`) otherwise. `endpoint` and `headers` never add unrequested custom headers or query parameters by default, optionally accepting `(meta: ReplayFlushMeta) => ...` resolvers for zero-gunzip blob routing, while `onFlush(payload, meta)` receives `ReplayFlushMeta` (`sessionId`, `frameNumber`, `encoding`, `uncompressedBytes`, `wireBytes`, `wireData`, `isUnload`) and `fetch` reuses `meta.wireData`. Synchronous `pagehide` / `visibilitychange` unload flushes bypass async compression and execute progressive `60000`-byte shedding *before* `onFlush` and `sendBeacon`: shedding operates on the `DecodedReplayFrame` against a trial clone of `SessionDictionaryState`, expands `VisualStyleRecord.ext` transitively during `pruneUnusedStyles`, accounts for uniquely-referenced string byte lengths (`refCount === 1`) during batch eviction, re-encodes after each rung so shed `data:image/*`, `<svg>`, and error-stack strings are purged from `s`, and commits only the surviving delta entries to the live `SessionDictionaryState`.
- KTD5. **Dual sync/async `ReplayPlayer` ingestion with generation-guarded binary queue and `O(1)` incremental compact byte estimation** (session-settled: user-directed — chosen over async-only player loading and full-frame `JSON.stringify` on every live event: preserves immediate synchronous DOM mounting for in-memory frames while supporting mixed gzipped/uncompressed session blobs and zero-jank live stats). Instantiates R13, R14, and R16 by providing synchronous `: void` overloads on `loadRecording` and `appendChunk` for `ReplayRecording` and JSON `string` inputs alongside `: Promise<void>` overloads for binary `ReplayFrameInput` (`Uint8Array | ArrayBuffer | Blob`) and `readonly ready: Promise<void>` on `ReplayPlayer`. Binary loads serialize through an internal `#ingestChain` guarded by a monotonic `#ingestEpoch` (incremented on `loadRecording` and `destroy()`), auto-detecting gzip (`0x1f, 0x8b`) versus uncompressed UTF-8 JSON bytes so mixed session blobs (`[gzipChunk1, gzipChunk2, uncompressedUnloadBeacon]`) decode in `(frameNumber, sessionOffsetMs)` order through `ReplayDecodeContext`, ignoring duplicate `(sessionId, frameNumber)` retries and resetting decode context when `sessionId` changes. `ReplayRecorder.getStats()` and `RollingRingBuffer.getStats()` estimate compact tuple bytes incrementally in `O(1)` per event/box/style while emitted frames record exact serialized compact UTF-8 byte length in `stats.estimatedBytes`.

### High-Level Technical Design

#### Component Topology and Wire Data-Flow

```mermaid
flowchart TB
  subgraph Capture["Live Capture & In-Memory Domain Model"]
    Scan["Scanner, StyleRegistry & StyleSheetSlicer (src/scanner.ts, src/styles.ts)"]
    Work["Zero-Closure Blob Worker Compactor (src/compactor.ts)"]
    Ring["StateFolder & RollingRingBuffer (src/state-folder.ts)"]
  end

  subgraph RecorderCommit["Recorder Commitment Gate (src/recorder.ts)"]
    ExportRO["exportRecording() -> Ephemeral Dictionary (fn omitted)"]
    Gate["Committed Flush Gate -> Sync frameNumber = 1..N + SessionDictionaryState"]
  end

  subgraph Codec["Compact v2 Codec & Stream Helpers (src/codec.ts)"]
    Enc["encodeReplayFrame(decoded, dict?) -> ReplayRecording (v: 2)"]
    Gzip["compressReplayFrame / decompressReplayFrame (Uint8Array Web Streams)"]
    Dec["decodeReplayFrame(frame, decodeCtx?) -> DecodedReplayFrame"]
  end

  subgraph Transport["Dual-Path Transport (src/transport.ts)"]
    AsyncTx["Live Async Flush -> Gzip (or Identity Fallback) -> onFlush(frame, meta) + fetch"]
    UnloadTx["Sync Unload -> Trial-Dict 60KB Shedding -> Commit Survivors -> onFlush + sendBeacon"]
  end

  subgraph Consumers["Backend & Playback Consumers"]
    Backend["Backend Ingest (check sid + fn = 1, 2, 3... continuity -> JSONB or Blob Store)"]
    Player["ReplayPlayer & Debug Inspector (sync JSON / async Gzip + ReplayDecodeContext)"]
  end

  Scan --> Work --> Ring
  Ring --> ExportRO --> Enc
  Ring --> Gate
  Gate -->|Live Chunk / Clip| Enc --> AsyncTx
  Gate -->|Unload Candidate| UnloadTx --> Enc
  AsyncTx --> Gzip --> Backend
  UnloadTx --> Backend
  Gzip --> Player
  UnloadTx --> Player
  Enc --> Dec --> Player
```

#### Synchronous Commitment vs. Concurrent Async Gzip and Unload Shedding

```mermaid
sequenceDiagram
  participant Rec as ReplayRecorder
  participant Dict as SessionDictionaryState
  participant Codec as src/codec.ts
  participant Trans as ReplayTransport
  participant Server as Backend Ingest

  Note over Rec,Dict: Session starts (sid = S1, nextFrameNumber = 1)
  Rec->>Dict: Commit Frame 1 (fn = 1, strings 0..119, initial styles/CSS)
  Rec->>Codec: encodeReplayFrame(frame1, Dict) [sync]
  Rec--)Trans: sendChunk(frame1) -> start async CompressionStream('gzip')

  Note over Rec: Local exportRecording() runs while Frame 1 is still compressing
  Rec->>Codec: encodeReplayFrame(localView, ephemeralDict) [fn omitted, Dict untouched]

  Note over Rec,Dict: Small delta chunk triggers before Frame 1 finishes gzip
  Rec->>Dict: Commit Frame 2 (fn = 2, sb = 120, only new strings 120..122)
  Rec->>Codec: encodeReplayFrame(frame2, Dict) [sync]
  Rec--)Trans: sendChunk(frame2) -> finishes gzip faster than Frame 1
  Trans->>Server: POST application/gzip (sid = S1, fn = 2)
  Trans->>Server: POST application/gzip (sid = S1, fn = 1)
  Note over Server: Holds fn = 2 until fn = 1 arrives, commits 1 -> 2 gap-free

  Note over Rec,Trans: Abrupt pagehide fires
  Rec->>Trans: flushOnUnload(decodedCandidate, Dict) [sync]
  Trans->>Codec: Shed & encode within 60000B -> commit surviving delta to Dict (fn = 3)
  Trans->>Server: sendBeacon application/json (sid = S1, fn = 3)
```

#### Dispatch, Dictionary, and Compression Mode Matrix

| Trigger Path | `frameNumber` (`fn`) | Dictionary Scope | Wire Encoding & MIME | Delivery Mechanism |
|---|---|---|---|---|
| `exportRecording()` / `stop()` / `onError()` | Omitted (`undefined`) | Self-contained (`sb` omitted; `SessionDictionaryState` untouched) | In-memory `ReplayRecording` (`v: 2`) | Direct synchronous return / callback arg |
| Live `continuous` `flushChunk()` | `1, 2, 3...` (sync commit) | Append-only session delta (`sb` + new `s`, `sy`, `cr`, `kf`, `rv`, changed `rs`) | `gzip` (`application/gzip`) or `identity` (`application/json`) fallback | `onFlush(frame, meta)` + async `fetch` POST |
| Live `ring-buffer` `flushClip()` / high-priority auto-clip | `1, 2, 3...` (sync commit) | Self-contained standalone clip dictionary (`sb` omitted) | `gzip` (`application/gzip`) or `identity` (`application/json`) fallback | `onFlush(frame, meta)` + async `fetch` POST |
| `continuous` `pagehide` / `visibilitychange` unload | `1, 2, 3...` (sync commit if `hasSink`) | Append-only session delta (trial-shed within `60000`B, survivors committed) | `identity` (`application/json`, zero async await) | Post-shed `onFlush(frame, meta)` + `sendBeacon` / `keepalive` `fetch` |
| `ring-buffer` `pagehide` / `visibilitychange` unload | `1, 2, 3...` (sync commit if `hasSink` + pending flaw) | Self-contained standalone clip dictionary (shed within `60000`B) | `identity` (`application/json`, zero async await) | Post-shed `onFlush(frame, meta)` + `sendBeacon` / `keepalive` `fetch` |

#### Directional Compact Envelope and Positional Tuple Grammar

*Directional schema guidance illustrating field keys, bitmasks, and tuple slot ordering; exact helper decomposition may adapt during implementation within R1-R16 and KTD1-KTD5.*

```text
Envelope (ReplayRecording, v = 2; optional empty fields omitted):
  v   : 2                                    // protocol version literal
  ts  : number                               // createdAt epoch ms (integer)
  d   : number                               // frame duration ms (integer)
  st  : [domNodes, boxes, skipped, styles, events, errors, estimatedBytes]
  e   : CompactEventTuple[]                  // delta-encoded timeline events
  sid?: string                               // sessionId
  fn ?: number                               // 1-based monotonic frameNumber (committed dispatches only)
  m  ?: 0 | 1                                // mode: 0 = continuous, 1 = ring-buffer
  so ?: number                               // sessionOffsetMs (omitted when 0)
  tu ?: 1                                    // truncatedUnload flag (omitted unless true)
  sb ?: number                               // stringBase offset in continuous session table (omitted when 0 or when s is omitted)
  s  ?: string[]                             // string table slice (s[i] -> global string ID sb + i)
  sy ?: CompactStyleTuple[]                  // [styleId, extOr0OrArr, propId0, strId0, propId1, strId1, ...]
  rs ?: CompactRootStyleTuple                // [propId0, strId0, ...]
  cr ?: Array<[ruleId, cssTextStrId]>        // sliced CSS rules
  kf ?: Array<[nameStrId, cssTextStrId]>     // @keyframes rules
  rv ?: Array<[varNameStrId, valStrId]>      // :root CSS custom properties
  bc ?: Array<[boxId, total, high, low]>     // baseClickCounts

VisualBox Tuple:
  [id, tagStrId, selStrId, x, y, w, h, styleId, order, flags, ...presentOptionalFieldsInBitOrder]
  flags bits 0..8 (booleans & tri-states):
    bit 0: interactive | bit 1: clip | bit 2: scrollable | bit 3: hidden | bit 4: disabled
    bits 5..6: fixed   (00 = omitted, 01 = false, 10 = true)
    bits 7..8: checked (00 = omitted, 01 = false, 10 = true)
  flags bits 9..22 (presence mask for sparse appended tail slots, in ascending bit order):
    bit 9: parentId (number)          | bit 10: hoverStyleId (number)
    bit 11: scrollLeft (number)       | bit 12: scrollTop (number)
    bit 13: ruleIds (number[])        | bit 14: origId (strId)
    bit 15: classNames (strId)        | bit 16: placeholderLabel (strId)
    bit 17: text (strId)              | bit 18: value (strId)
    bit 19: placeholder (strId)       | bit 20: inputType (strId)
    bit 21: src (strId)               | bit 22: svg (strId)

VisualGeometryUpdate Tuple (patch.moves):
  [id, moveMask, ...presentFieldsInBitOrder]
    bits 0..5 presence: x, y, w, h, order, parentId | bits 6..7 tri-state fixed (00/01/10)

ReplayAnimationKeyframe Tuple:
  [offset, kfMask, ...presentFieldsInBitOrder]
    bits 0..7 presence: opacity(strId), transform(strId), x, y, w, h, bg(strId), color(strId)
```

| Opcode | Event Type | Positional Tuple Layout (`dt = qTs - prevQTs >= 0`) |
|---|---|---|
| `0` | `snapshot` | `[0, dt, vw, vh, sx, sy, bgStrId, boxes[], totalDomNodes, skippedNodes, snapFlags?, removals?]` (`snapFlags` bit 0 = `preserveDormant`, bit 1 = `hasRemovals`) |
| `1` | `patch` | `[1, dt, upserts[], moves[], removals[], patchFlags?, hiddenIds?, shownIds?]` (`patchFlags` bit 0 = `hasHidden`, bit 1 = `hasShown`) |
| `2` | `pointer` | `[2, dt, dx, dy]` (quantized spatial delta from prior pointer `(qx, qy)` in frame; first pointer uses `(0, 0)` origin) |
| `3` | `click` | `[3, dt, x, y, clickFlags?, targetId?, selStrId?]` (`clickFlags` bit 0 = `hasTargetId`, bit 1 = `hasSelector`) |
| `4` | `scroll` | `[4, dt, dScrollX, dScrollY, targetId?]` (quantized delta against per-frame `scrollAcc[targetId ?? 0]`, seeded by leading snapshot/box scroll offsets) |
| `5` | `resize` | `[5, dt, vw, vh]` |
| `6` | `input` | `[6, dt, targetId, valueStrId, checkedTriState?]` (`1 = false`, `2 = true`, omitted when `undefined`) |
| `7` | `error` | `[7, dt, sourceCode, msgStrId, errMask?, ...present(stackStrId, fileStrId, lineno, colno, metaJsonStrId)]` (`sourceCode`: `0..3`) |
| `8` | `animation` | `[8, dt, targetId, duration, easingStrId, keyframes[], truncatedFlag?]` |
| `9` | `flaw` | `[9, dt, prioAndKindCode, x, y, clickCount, flawFlags?, targetId?, selStrId?]` (`prioAndKindCode` packs `priority` + `kind` in `0..3`) |
| `10` | `hover` | `[10, dt, targetIdOr0, hoveredIds[]]` (`0` encodes `null` `targetId` since box IDs are `>= 1`) |

### System-Wide Impact

- **Public TypeScript & Runtime Contract (`src/types.ts`, `src/index.ts`):** Breaking protocol cutover per R13. `ReplayRecording` becomes the `v: 2` compact envelope; `DecodedReplayFrame` exposes the human-readable object projection with `version: 2` and `frameNumber?: number` (retiring `chunkIndex`); `onFlush` widens backward-compatibly to `(payload: ReplayRecording, meta: ReplayFlushMeta) => void | Promise<void>`; `createPlayer`, `loadRecording`, and `appendChunk` accept `ReplayFrameInput | ReplayFrameInput[]` (`ReplayRecording | string | Uint8Array | ArrayBuffer | Blob`).
- **Untouched Internal Modules:** `src/scanner.ts`, `src/styles.ts`, `src/compactor.ts` (preserving the zero-closure `Function.prototype.toString()` `Blob` worker invariant), `src/flaws.ts`, and `src/inspector.ts` require zero structural edits because packing/unpacking sits cleanly at the frame emission/ingestion boundary (KTD1).
- **CORS & Storage Compatibility (`src/transport.ts`):** Keeping `v`, `sid`, and `fn` inside the JSON envelope while using `Content-Type: application/gzip` for compressed binary `fetch` bodies and `Content-Type: application/json` for uncompressed JSON `fetch` / `sendBeacon` bodies avoids custom `X-Replay-*` header CORS preflight breakage and protects pre-signed upload URLs.

### Risks & Dependencies

- **Risk — `jsdom@26` `Blob` incompatibility with Node Web Streams in Vitest:** Vitest exposes Node's `CompressionStream` / `DecompressionStream` alongside `jsdom`'s `Blob` (which lacks `.stream()` and `.arrayBuffer()` and silently coerces `new Response(blob)` to `"[object Blob]"`). *Mitigation:* Pipe `Uint8Array` directly via `writable.getWriter()` and `readable.getReader()`, use `FileReader` fallback when `blob.arrayBuffer` is absent, and extend `createTransportSpies()` in `src/tests/mocks/browser-apis.ts` to capture `bodyBytes: Uint8Array | null` without `TextDecoder` corruption (KTD4, U1).
- **Risk — Dictionary desynchronization after unload shedding or `recorder.clear()`:** If unload shedding drops boxes/events whose strings were already marked emitted in `SessionDictionaryState`, or if an armed clip timer from a cleared session fires in a new session, later frames could reference missing dictionary entries or skip `frameNumber = 1`. *Mitigation:* Run unload shedding against a cloned trial `SessionDictionaryState` before committing survivors, force a healing `snapshot` keyframe if recording resumes after a `truncatedUnload` tab hide, and call `transport.resetSession()` on `start()` and `clear()` (KTD2, KTD3, KTD4).
- **Risk — Unload shedding over-eviction under string-table indirection:** Measuring tuple byte length alone undercounts uniquely-referenced large strings (`data:image/*`, `<svg>`, error stacks) stored in `s`. *Mitigation:* Track string reference counts during candidate shedding and re-encode after each shedding rung against exact compact UTF-8 bytes (KTD4, U3).

---

## Implementation Units

### U1. Compact v2 Protocol Types, Tuple Codec, Append-Only Session Dictionary, and Web Streams Gzip Helpers

- **Goal:** Define the `v: 2` compact wire types and `DecodedReplayFrame` projection, implement lossless positional-tuple encoding/decoding with append-only continuous `SessionDictionaryState` and stateful `ReplayDecodeContext`, build direct `Uint8Array` Web Streams gzip compression/decompression helpers, and upgrade transport test spies for binary payloads.
- **Requirements:** Advances R1, R2, R3, R4, R5, R6, R10, R13, R14, R15, R16 (Covers AE4, AE5); implements KTD1, KTD2, KTD4, KTD5.
- **Dependencies:** None.
- **Files:**
  - Modify `src/constants.ts`
  - Modify `src/types.ts`
  - Create `src/codec.ts`
  - Modify `src/tests/mocks/browser-apis.ts`
  - Modify `src/tests/notes.md`
  - Create `src/tests/codec.test.ts`
- **Approach:**
  1. Add `REPLAY_PROTOCOL_VERSION = 2` and numeric style/opcode/mode constants in `src/constants.ts`.
  2. Update `src/types.ts` per KTD1, KTD4, and KTD5: define `DecodedReplayFrame` (`version: 2`, `frameNumber?: number` replacing `chunkIndex`), compact `ReplayRecording` (`v: 2` short-key tuple envelope), `ReplayFlushEncoding` (`'gzip' | 'identity'`), `ReplayFlushMeta`, `ReplayBinaryInput`, `ReplayFrameInput`, `ReplayEndpointResolver`, and `ReplayHeadersResolver`, and widen `ReplayRecorderOptions.onFlush`, `endpoint`, and `headers`.
  3. Implement `src/codec.ts` per KTD1, KTD2, KTD4, and KTD5:
     - `createSessionDictionaryState()`, `cloneSessionDictionaryState()`, and `encodeReplayFrame(decoded, sessionDict?)` supporting both ephemeral self-contained encoding and append-only continuous delta encoding (`sb` + new `s`, `sy`, `cr`, `kf`, `rv`, changed `rs`) with transitive `VisualStyleRecord.ext` closure.
     - `createReplayDecodeContext()` and `decodeReplayFrame(input, decodeContext?)` accepting `ReplayRecording` or UTF-8 JSON `string` / uncompressed `Uint8Array`, validating `v === 2` (throwing descriptive errors on v1 payloads, out-of-range string indices, unknown opcodes/property IDs, or cyclic `ext` chains).
     - `isGzipBytes(bytes)`, `compressReplayFrame(frame)`, and `decompressReplayFrame(input, decodeContext?)` piping `Uint8Array` directly through `CompressionStream('gzip')` / `DecompressionStream('gzip')` writer/reader streams and reading `Blob` inputs via `blob.arrayBuffer()` with `FileReader` fallback.
     - `O(1)` incremental compact-byte estimators (`estimateCompactBoxBytes`, `estimateCompactStyleBytes`, `estimateCompactEventBytes`) for live `getStats()`.
  4. Extend `CapturedFetchCall` and `CapturedBeaconCall` in `src/tests/mocks/browser-apis.ts` to capture raw `bodyBytes: Uint8Array | null` alongside `bodyText` without corrupting binary `Uint8Array` / `ArrayBuffer` bodies, add deterministic `CompressionStream` / `DecompressionStream` stub helpers for fake-timer and fallback tests, and document the `jsdom@26` `Blob` stream rule in `src/tests/notes.md`.
- **Execution note:** Implement `src/codec.ts` and `src/tests/codec.test.ts` test-first so every tuple bitmask, tri-state flag, delta accumulator, and stream edge case is locked down before touching downstream consumers.
- **Patterns to follow:**
  - `STYLE_RECORD_PROP_MAP` 33-property alignment in `src/inspector.ts` and `expandTransitiveStyleIds` in `src/recorder.ts`.
  - Strict `radixxko-format` formatting in `eslint.config.js` and Visual AAA isolation in `src/tests/notes.md`.
- **Test scenarios:**
  - Round-tripping a `DecodedReplayFrame` containing all 11 `ReplayEvent` variants, all 33 `VisualStyleRecord` properties, single and multi-base `ext` style inheritance (`ext: 1` and `ext: [1, 2]`), `rootStyle`, `cssRules`, `keyframesCss`, `rootVars`, and `baseClickCounts` through `encodeReplayFrame` and `decodeReplayFrame` produces deep-equal domain state.
  - Tri-state booleans on `VisualBox` (`checked: undefined` vs `false` vs `true`; `fixed: undefined` vs `false` vs `true`), `VisualGeometryUpdate` (`fixed` tri-state and negative `x: -1, y: -240` partial moves), `ReplayInputEvent` (`checked` tri-state), and `ReplayAnimationKeyframe` sparse subsets round-trip without sentinel collisions or trailing `null` padding.
  - High-frequency fractional float timestamps (`0.333`, `16.667`, ...) and interleaved window (`targetId: undefined`, `scrollY: 1400`) plus nested container (`targetId: 7`, `scrollY: 32`) scroll streams encode non-negative `dt` and per-target spatial deltas with `< 1ms` / `< 1px` bounded quantization and zero cumulative drift across 500 events.
  - **Covers AE5.** Encoding three sequential continuous frames with a shared `SessionDictionaryState` emits full initial strings/styles/CSS in Frame `1` (`fn: 1`), emits zero resent strings/styles/CSS (`s` omitted, `sy` omitted, `cr` omitted) in pure-scroll/pointer Frame `2` (`fn: 2`), emits `sb` + only newly introduced strings/styles in Frame `3` (`fn: 3`), and decodes losslessly through a shared `ReplayDecodeContext`.
  - Passing a legacy `{ version: 1, ... }` payload, a truncated tuple, an out-of-bounds string index, an invalid style property ID (`99`), a cyclic `ext` chain (`1 -> 2 -> 1`), or a continuous delta frame missing its prior `ReplayDecodeContext` to `decodeReplayFrame` throws a descriptive `Error`.
  - **Covers AE4.** `compressReplayFrame` produces valid gzip magic bytes (`0x1f, 0x8b`) that `decompressReplayFrame` restores from `Uint8Array`, `ArrayBuffer`, and `jsdom` `Blob` inputs, while `decompressReplayFrame` also accepts uncompressed UTF-8 JSON `Uint8Array` / `Blob` inputs and throws a clear error when `DecompressionStream` is stubbed to `undefined` on gzipped bytes.
- **Verification:** `src/tests/codec.test.ts` passes with exhaustive branch coverage across tuple schemas, session delta dictionaries, malformed/v1 rejection, and Web Streams gzip round-tripping.

### U2. RollingRingBuffer Compact Clip Export and O(1) Compact Byte Estimation

- **Goal:** Migrate `RollingRingBuffer` to emit standalone `v: 2` compact `ReplayRecording` clips with `frameNumber?: number` metadata and `O(1)` compact-tuple `estimatedBytes` tracking while exposing an internal decoded clip builder for recorder flaw-continuation patching.
- **Requirements:** Advances R1, R2, R6, R7, R8, R13; implements KTD1, KTD2, KTD5.
- **Dependencies:** U1.
- **Files:**
  - Modify `src/state-folder.ts`
  - Modify `src/tests/state-folder.test.ts`
- **Approach:**
  1. Replace `chunkIndex?: number` on `RingBufferExportContext` in `src/state-folder.ts` with `frameNumber?: number`.
  2. Split `RollingRingBuffer` clip assembly into `exportDecodedClip(context): DecodedReplayFrame` (retaining transitive `ext` style pruning and global `@font-face` / `[data-replay-stage]` CSS rule retention) and public `exportClip(context): ReplayRecording` wrapping `encodeReplayFrame(this.exportDecodedClip(context))` with a self-contained ephemeral dictionary per KTD2.
  3. Replace verbose `JSON.stringify` per-event/anchor/style byte sums inside `RollingRingBuffer` with the `O(1)` compact tuple estimators from `src/codec.ts`, setting `stats.estimatedBytes` on exported compact clips to exact serialized compact UTF-8 bytes.
  4. Update `src/tests/state-folder.test.ts` `ring.exportClip` assertions to decode via `decodeReplayFrame(clip)` and assert `frameNumber` instead of `chunkIndex`.
- **Patterns to follow:**
  - Existing `RollingRingBuffer.#computeClipArtifacts` checkpoint folding and `WeakMap<ReplayEvent, number>` byte cache in `src/state-folder.ts`.
- **Test scenarios:**
  - Calling `ring.exportClip({ sessionId: 's1', frameNumber: 2, ... })` after rolling past the `ringBufferMs` window returns a self-contained `v: 2` compact `ReplayRecording` (`clip.v === 2`, `clip.fn === 2`) whose `decodeReplayFrame(clip)` output starts with a folded `t = 0` anchor snapshot, preserves transitive `ext` base styles and `error.meta`, and sets `stats.estimatedBytes` equal to `measureUtf8Bytes(JSON.stringify(clip))`.
  - Calling `ring.exportClip` without `frameNumber` omits `fn` from the compact envelope while remaining standalone-decodable via 1-arg `decodeReplayFrame(clip)`.
  - `ring.getStats().estimatedBytes` updates incrementally in `O(1)` as events push and prune across rolling checkpoints, tracking within tight bounds of the compact serialized byte size rather than verbose v1 JSON size.
- **Verification:** `src/tests/state-folder.test.ts` passes completely with zero v1 `chunkIndex` or verbose-recording references remaining.

### U3. Dual-Path Gzip/Beacon Transport, Pre-Callback Trial-Dictionary Unload Shedding, and Session Reset

- **Goal:** Upgrade `ReplayTransport` to compress live async dispatches via Web Streams gzip (with uncompressed compact tuple fallback), expose `ReplayFlushMeta` and optional functional `endpoint`/`headers` resolvers without CORS regressions, execute dictionary-aware `60000`-byte unload shedding *before* `onFlush` and `sendBeacon`, and support clean `resetSession()` teardown across recorder clears.
- **Requirements:** Advances R6, R9, R10, R11, R12, R13, R15 (Covers F1, F2, AE1, AE3, AE4); implements KTD2, KTD3, KTD4.
- **Dependencies:** U1, U2.
- **Files:**
  - Modify `src/transport.ts`
  - Modify `src/tests/transport.test.ts`
- **Approach:**
  1. Add `get hasSink(): boolean` (`Boolean(this.#endpoint || this.#onFlush)`) and `resetSession(): void` (cancelling `#settlementTimer`, clearing `#firstTriggerAt`, `#lastClipFlushAt`, and `#hasCooldownDeferredHighPrio` without setting `#disposed`) on `ReplayTransport` per KTD3.
  2. Upgrade live async dispatch (`sendChunk`, `flushNow`, settled `scheduleHighPriorityClip`) per KTD4: serialize the committed compact `ReplayRecording` once, compress via `compressReplayFrame` when `typeof CompressionStream === 'function'` (`encoding: 'gzip'`, `wireData: Uint8Array`, `Content-Type: application/gzip`) or fall back to raw compact JSON string (`encoding: 'identity'`, `Content-Type: application/json`) when unavailable or if stream creation throws, build `ReplayFlushMeta`, invoke `this.#onFlush?.(frame, meta)` inside `#runInternal`, and reuse `meta.wireData` for `#dispatchFetchAsync` (resolving functional `endpoint(meta)` / `headers(meta)` when configured).
  3. Upgrade synchronous unload dispatch (`flushOnUnload` and `shedDecodedFrameForUnload` / `shedPayloadForUnload`) per KTD2 and KTD4:
     - Accept a decoded or compact unload candidate plus an optional continuous `SessionDictionaryState`; run progressive `60000`-byte shedding against a trial clone of `SessionDictionaryState` *before* calling `onFlush` whenever `this.hasSink` is true.
     - Fix `pruneUnusedStyles` to expand `VisualStyleRecord.ext` transitively (`expandTransitiveStyleIds`), account for uniquely-referenced string byte lengths (`refCount === 1`) when estimating batch eviction savings, re-encode via `encodeReplayFrame(candidate, trialDict)` after each rung so evicted strings are purged from `s`, commit the final `trialDict` back into the live `SessionDictionaryState` once within `capBytes`, deliver `(shedFrame, meta)` (`encoding: 'identity'`, `isUnload: true`) to `onFlush`, transmit synchronously via `navigator.sendBeacon` (`Blob` type `'application/json'`) or `keepalive` `fetch` fallback, and return the dispatched `shedFrame` (or `null` when skipped).
  4. Migrate `src/tests/transport.test.ts` fixtures to `v: 2` compact frames, recalibrate the 4 intermediate byte-cap ladder thresholds to v2 compact byte sizes, and add gzip, fallback, `ReplayFlushMeta`, pre-`onFlush` unload shedding, transitive `ext` survival, and `resetSession()` test coverage.
- **Patterns to follow:**
  - `#runInternal` async promise-tracking re-entrancy isolation and `AbortController` `timeoutMs` handling in `src/transport.ts`.
  - `blob.type.startsWith('application/json')` assertion rule in `src/tests/notes.md`.
- **Test scenarios:**
  - **Covers F1 / AE1.** `transport.sendChunk` on a `v: 2` frame with `CompressionStream` available sends a `POST` request with `Content-Type: application/gzip` and binary `Uint8Array` body starting with `[0x1f, 0x8b]` that decompresses back to the exact `ReplayRecording`, preserves the exact configured `endpoint` URL without unrequested query mutations or `X-Replay-*` headers, and passes `ReplayFlushMeta` (`encoding: 'gzip'`, `wireBytes < uncompressedBytes`, `isUnload: false`) to `onFlush` even when `endpoint` is omitted.
  - **Covers AE4.** Stubbing `globalThis.CompressionStream` to `undefined` causes `transport.sendChunk` and `flushNow` to fall back cleanly to uncompressed compact JSON (`Content-Type: application/json`, `meta.encoding === 'identity'`, `meta.wireBytes === meta.uncompressedBytes`) without throwing or invoking `onTransportError`.
  - Configuring functional `endpoint: (meta) => ...` and `headers: (meta) => ...` resolvers routes `meta.sessionId`, `meta.frameNumber`, and `meta.encoding` into custom blob paths or headers on demand.
  - **Covers F2 / AE3.** Calling `flushOnUnload` with a `19 KB` compact clip (`> 60 KB` equivalent in v1) dispatches synchronously via `navigator.sendBeacon` in the same event turn with zero shedding (`tu` omitted), `Blob` MIME prefix `'application/json'`, and identical payload/bytes delivered to `onFlush`.
  - Calling `flushOnUnload` with an oversized `> 60000`-byte frame containing inline `data:image/png;base64,...` assets, oversized `<svg>` markup, derived `ext` styles, and pre-flaw events sheds progressively without over-evicting boxes, retains transitive `ext` base style records, purges shed asset strings from `s`, stamps `tu: 1`, and passes the exact post-shed frame to `onFlush` before `sendBeacon`.
  - Calling `transport.resetSession()` while a `1000ms` high-priority clip settlement timer and `10000ms` cooldown are active cancels the pending timer and clears cooldown state so the first flaw in the new session flushes immediately as `frameNumber = 1`.
- **Verification:** `src/tests/transport.test.ts` passes across live gzip, stream-absent fallback, timeout/error isolation, `60000`-byte unload shedding ladder, pre-`onFlush` parity, and session resets.

### U4. Recorder Session Dictionary Streaming, Monotonic 1-Based Frame Sequencing, and Post-Truncation Keyframe Healing

- **Goal:** Wire `ReplayRecorder` to maintain per-session 1-based `frameNumber` sequencing and append-only continuous `SessionDictionaryState`, keep read-only exports and sinkless checks side-effect-free, regenerate `sessionId` and reset transport state on `clear()`, and self-heal continuous streams after truncated tab-hide unloads.
- **Requirements:** Advances R2, R6, R7, R8, R9, R11, R12, R13 (Covers F1, F2, F3, AE1, AE2, AE3, AE5); implements KTD1, KTD2, KTD3, KTD4, KTD5.
- **Dependencies:** U1, U2, U3.
- **Files:**
  - Modify `src/recorder.ts`
  - Modify `src/tests/recorder.test.ts`
- **Approach:**
  1. Replace `#chunkIndex` in `src/recorder.ts` with `#nextFrameNumber = 1`, `#sessionDict = createSessionDictionaryState()`, and `#needsPostTruncationKeyframe = false`.
  2. Update `start()` and `clear()` per R9 and KTD3: regenerate `this.#sessionId = generateSessionId()`, reset `this.#nextFrameNumber = 1`, `this.#sessionDict = createSessionDictionaryState()`, and `this.#needsPostTruncationKeyframe = false`, and call `this.#transport.resetSession()`.
  3. Update `exportRecording()` (also used by `stop()` and `options.onError`) per R8 and KTD2: build a `DecodedReplayFrame` (`version: 2`, `frameNumber: undefined`) and return `encodeReplayFrame(decoded)` using an ephemeral self-contained dictionary without touching `#nextFrameNumber` or `#sessionDict`.
  4. Update `flushChunk()`, `flushClip()`, auto-triggered adaptive-keyframe / interval chunk flushes, and `#handleUnloadFlush()` per R7, R8, KTD2, KTD3, and KTD4:
     - Guard auto-triggered background flushes (adaptive keyframe boundary, `#chunkTimer`, high-priority `scheduleHighPriorityClip`, and `#handleUnloadFlush`) on `this.#transport.hasSink` so in-memory-only recorders never drain `#pendingChunkEvents` or increment `#nextFrameNumber`.
     - In `flushChunk()` (when `#pendingChunkEvents.length > 0`), synchronously splice the batch, allocate `const frameNumber = this.#nextFrameNumber++`, encode with `encodeReplayFrame(decodedChunk, this.#sessionDict)` so dictionary deltas commit synchronously before awaiting `this.#transport.sendChunk(chunk)`, and return `chunk`.
     - In `flushClip()` and settled high-priority clip callbacks (when `#ringBuffer.eventCount > 0`), allocate `const frameNumber = this.#nextFrameNumber++` synchronously inside the `flushNow` / `scheduleHighPriorityClip` builder callback once and encode a standalone self-contained clip (`encodeReplayFrame(decodedClip)`).
     - In `#handleUnloadFlush()`, allocate `const frameNumber = this.#nextFrameNumber++` synchronously inside the `flushOnUnload` builder callback only when unload actually dispatches: in `ring-buffer` mode (when `#ringBuffer.eventCount > 0`), build and return the standalone unshed `DecodedReplayFrame` clip candidate without `SessionDictionaryState`; in `continuous` mode (when `#pendingChunkEvents.length > 0`), splice `#pendingChunkEvents` and return the unshed `DecodedReplayFrame` chunk candidate while passing `this.#sessionDict` to `this.#transport.flushOnUnload` (which runs trial-dictionary shedding, commits surviving delta entries to `this.#sessionDict`, and returns the dispatched `ReplayRecording | null`); if the returned continuous unload frame has `tu === 1` (`truncatedUnload`) while `#isRecording` remains `true` (`visibilitychange -> hidden`), set `#needsPostTruncationKeyframe = true` so the next post-return mutation/interaction emits a fresh `snapshot` keyframe before delta patches.
  5. Update `getStats()` and `#continuousEventBytes` in `src/recorder.ts` to use `O(1)` compact byte estimators from `src/codec.ts`.
  6. Update `src/tests/recorder.test.ts` assertions to decode frames via `decodeReplayFrame` (with `createReplayDecodeContext()` for multi-chunk continuous assertions), migrate 0-based `chunkIndex` checks to 1-based `frameNumber`, and add AE1, AE2, AE3, R9 `clear()`, and post-truncation tab-return healing tests.
- **Patterns to follow:**
  - `#settleCompactorForExport` re-entrancy guard and `markKeyframeEmitted` accounting in `src/recorder.ts`.
- **Test scenarios:**
  - **Covers AE1.** Triggering a large continuous `flushChunk()` (`fn = 1`) whose async gzip stream resolves slowly while firing a second smaller `flushChunk()` (`fn = 2`) that finishes compressing first assigns `fn = 1` with initial dictionary `0..K` and `fn = 2` with `sb = K + 1` in strict commitment order.
  - **Covers AE2.** Dispatched continuous frame `1` (`fn = 1`), followed by DOM mutations, five `recorder.exportRecording()` calls, an empty `flushChunk()` returning `null`, and a non-empty `flushChunk()` emits `fn = 2` containing the mutated DOM's new strings/styles with zero sequence gap; calling `recorder.clear()` regenerates `recorder.sessionId` and resets the next dispatched frame to `fn = 1` with a fresh `sb = 0` dictionary.
  - **Covers AE3.** Ring-buffer session that already dispatched `fn = 1` and then accumulates a pending flaw clip (~`19 KB` in `v: 2` compact tuple JSON, `> 60 KB` equivalent in v1) dispatches `fn = 2` synchronously via `onFlush` and `sendBeacon` on `pagehide` in the same event turn with a self-contained dictionary and zero history shedding.
  - Armed high-priority clip settlement timer in ring-buffer mode followed by `recorder.clear()` before the `1000ms` window elapses does not flush the old trigger into the new session or consume the new session's `fn = 1`.
  - In-memory-only continuous recording (`endpoint` and `onFlush` omitted) crossing `keyframeBudget.maxBoxDeltas` and receiving `pagehide` retains all events in `recorder.stop()` without draining `#pendingChunkEvents` or advancing `#nextFrameNumber`.
  - **Covers AE5.** Continuous session flushing 3 chunks (`fn = 1, 2, 3`) where chunk `2` contains only scroll, pointer, click, and geometry move events omits `s`, `sy`, `cr`, `kf`, `rv`, and `rs` completely in chunk `2`, while chunk `3` mounting a newly styled modal emits only the modal's new strings, style IDs, and CSS rules.
  - Continuous session with `onFlush` encountering a `> 60000`-byte `visibilitychange -> hidden` unload flush (`tu === 1`), followed by `visibilitychange -> visible` and a DOM patch, automatically prepends a fresh healing `snapshot` keyframe to `fn = 2` and never references strings evicted during `fn = 1` shedding.
- **Verification:** `src/tests/recorder.test.ts` passes end-to-end across continuous delta dictionary streaming, 1-based `frameNumber` continuity, `clear()` session isolation, and unload recovery.

### U5. Dual Sync/Async ReplayPlayer Ingestion, Stateful Multi-Frame Decoding, and Public Barrel Exports

- **Goal:** Upgrade `ReplayPlayer` (`createPlayer`, `loadRecording`, `appendChunk`) to ingest synchronous compact `ReplayRecording` / JSON `string` frames and asynchronous gzipped or uncompressed binary `Uint8Array | ArrayBuffer | Blob` frames through `ReplayDecodeContext`, enforce `v: 2` validation, and export all public v2 types and codec helpers from `src/index.ts`.
- **Requirements:** Advances R6, R13, R14, R15, R16 (Covers F3, AE4, AE5); implements KTD1, KTD2, KTD4, KTD5.
- **Dependencies:** U1, U2, U4.
- **Files:**
  - Modify `src/player.ts`
  - Modify `src/index.ts`
  - Modify `src/tests/player.test.ts`
- **Approach:**
  1. Update `ReplayPlayer` in `src/player.ts` per KTD2 and KTD5:
     - Maintain a session `#decodeContext = createReplayDecodeContext()`, `#loadedSessionId: string | undefined`, `#ingestedFrameNumbers = new Set<number>()`, `#ingestChain: Promise<void> = Promise.resolve()`, `#ingestEpoch = 0`, and `readonly ready: Promise<void>`.
     - Widen `ReplayPlayer`'s constructor in `src/player.ts` (and `createPlayer` in `src/index.ts`) alongside `loadRecording` and `appendChunk` to accept `ReplayFrameInput | ReplayFrameInput[]`: keep synchronous execution and `: void` TypeScript overloads on `loadRecording` and `appendChunk` when passed `ReplayRecording | ReplayRecording[]` (or JSON `string`), decoding immediately in the same turn so synchronous DOM callers and existing stage reconciliation tests observe rendered elements without microtask delay.
     - Add `: Promise<void>` overloads on `loadRecording` and `appendChunk` (and route binary constructor inputs into `player.ready`) when passed `ReplayFrameInput | ReplayFrameInput[]` containing `Uint8Array | ArrayBuffer | Blob`, auto-detecting gzip (`0x1f, 0x8b`) versus raw UTF-8 JSON bytes via `decompressReplayFrame`, guarding stale completions with `#ingestEpoch` and `#destroyed`, sorting multi-frame batches by `(frameNumber ?? 0, sessionOffsetMs ?? 0)` before feeding `#decodeContext`, ignoring duplicate `(sessionId, frameNumber)` retries, and resetting `#decodeContext` when `appendChunk` receives a new `sessionId`.
  2. Widen `createPlayer(container, input, options)` to `ReplayFrameInput | ReplayFrameInput[]` and export `REPLAY_PROTOCOL_VERSION`, `encodeReplayFrame`, `decodeReplayFrame`, `compressReplayFrame`, `decompressReplayFrame`, `isGzipBytes`, `createSessionDictionaryState`, `createReplayDecodeContext`, and all v2 types (`DecodedReplayFrame`, `ReplayRecording`, `ReplayFlushMeta`, `ReplayFlushEncoding`, `ReplayBinaryInput`, `ReplayFrameInput`, `ReplayDecodeContext`, `SessionDictionaryState`) from `src/index.ts`.
  3. Update `createRecording` in `src/tests/player.test.ts` to produce `v: 2` compact frames via `encodeReplayFrame` (`frameNumber` replacing `chunkIndex`), and add tests for multi-frame incremental continuous dictionaries, async gzipped `Uint8Array` / `Blob` playback, mixed `[gzipChunk1, gzipChunk2, uncompressedUnloadBeacon]` ingestion, duplicate `frameNumber` deduplication, stale async load cancellation on `destroy()` / newer `loadRecording()`, and legacy v1 rejection.
- **Patterns to follow:**
  - Existing `#mergeChunkDictionaries` and `StateFolder` keyframe-indexed stage reconciliation in `src/player.ts`.
  - Explicit alphabetical type and value barrel exports in `src/index.ts`.
- **Test scenarios:**
  - Synchronous `createPlayer(host, compactFrame)`, `player.loadRecording(compactFrame)`, and `player.appendChunk(compactDeltaFrame)` mount and reconcile DOM boxes immediately on the next synchronous statement with zero `await`.
  - **Covers AE5.** Loading 3 continuous chunks `[frame1, frame2, frame3]` encoded with a shared `SessionDictionaryState` (even if passed `[frame3, frame1, frame2]` out of order in an array) sorts by `fn` (`1, 2, 3`), accumulates strings/styles/CSS in `#decodeContext`, and renders all stage boxes, hover rules, animations, and inspector metrics identically to a single-frame export.
  - Loading mixed binary session blobs `[await compressReplayFrame(frame1), await compressReplayFrame(frame2), utf8BytesOfUncompressedUnloadFrame3]` via `await player.loadRecording(blobs)` and `await createPlayer(host, gzipBlob).ready` auto-detects gzip versus raw UTF-8 JSON bytes and plays the complete session through the unload tail.
  - Calling `player.appendChunk(duplicateFrame2)` with an already-ingested `(sessionId, frameNumber)` is ignored idempotently without duplicating events, whereas appending `frame1` of a new `sessionId` after `recorder.clear()` resets `#decodeContext` cleanly.
  - Starting `player.loadRecording(slowGzipBlobA)` and immediately calling `player.loadRecording(syncFrameB)` (or `player.destroy()`) before `slowGzipBlobA` finishes decompressing discards `slowGzipBlobA`'s stale completion without mutating `syncFrameB`'s stage or throwing.
  - Passing a legacy `{ version: 1, ... }` object or malformed JSON buffer to `createPlayer` / `loadRecording` throws a clear `v: 2` protocol error per R13.
- **Verification:** `src/tests/player.test.ts` passes completely across synchronous compact frames, asynchronous gzipped/mixed binary blobs, incremental dictionary merging, and race-free cancellation.

### U6. Wire Payload Debug Inspector v2 Upgrade, Bundle Audit, and Benchmark Verification

- **Goal:** Upgrade `examples/index.html` and its `#payload-debug-dialog` Wire Payload Debug Inspector to display `v: 2` compact wire JSON, human-readable decoded projections, `frameNumber`, and uncompressed versus gzipped byte metrics, and lock in bundle-size and 40-sweep payload-reduction thresholds in `src/tests/replay.test.ts`.
- **Requirements:** Advances R13, R14, R15, R16 (Covers F3, AE2); implements KTD1, KTD2, KTD4, KTD5.
- **Dependencies:** U4, U5.
- **Files:**
  - Modify `examples/index.html`
  - Modify `src/tests/replay.test.ts`
- **Approach:**
  1. Update `examples/index.html` against `window.WebergencyReplay` (`../dist/index.global.js`):
     - Maintain a session `decodeCtx = WebergencyReplay.createReplayDecodeContext()` for flushed continuous frames (reset on `Clear` or new session `start()`), while decoding standalone `exportRecording()` and `ring-buffer` clips directly via `WebergencyReplay.decodeReplayFrame(frame)`.
     - Consume `(payload, meta)` in `onFlush` to record `meta.frameNumber`, `meta.encoding` (`gzip` vs `identity`), `meta.uncompressedBytes`, and `meta.wireBytes` in `#flushLog`, `#statPayload`, and `#debug-meta-bar`.
     - Add a `Compact Wire JSON (v2)` versus `Decoded Human-Readable View` toggle in `#debug-tab-raw`, compute on-demand gzip byte telemetry for local `exportRecording()` snapshots via `WebergencyReplay.compressReplayFrame(payload)`, and drive `#debug-tab-events` and `#debug-tab-styles` from the decoded `DecodedReplayFrame` projection.
  2. Update `src/tests/replay.test.ts` to test the built `dist/index.js` bundle exports, replace v1 fixture construction with `encodeReplayFrame`, verify zero-closure worker bundle execution remains intact, assert legacy v1 rejection, and run a deterministic 40-sweep interactive session benchmark asserting `<= 24 KB` (`>= 60%` reduction vs `63.9 KB` v1 baseline) raw compact UTF-8 JSON and `<= 6 KB` (`>= 85%` reduction) gzipped wire bytes alongside minified bundle growth `<= 4 KB`.
- **Patterns to follow:**
  - Built-artifact dynamic import verification in `src/tests/replay.test.ts` (`../../dist/index.js`).
  - Existing `#payload-debug-dialog` KPI cards and tab rendering in `examples/index.html`.
- **Test scenarios:**
  - End-to-end recorder-to-player round-trip in `src/tests/replay.test.ts` records DOM snapshots, mutations, masked inputs, hover transitions, animations, and errors, decodes `recorder.stop()` via `decodeReplayFrame` for human-readable assertions, compresses via `compressReplayFrame`, and plays the gzipped `Uint8Array` in `ReplayPlayer`.
  - Built `dist/index.js` exports all v2 codec/compression helpers, executes `createCompactorKernel()` inside an isolated `new Function` worker harness with zero hoisted-helper `ReferenceError`, and keeps `dist/index.global.js` / `dist/index.js` growth within the `4 KB` budget with zero `dependencies` in `package.json`.
  - Simulating the 40-sweep interactive session benchmark (styled multi-card DOM + sliced CSS + 40 scroll sweeps + pointer/click/patch events) produces `<= 24576` UTF-8 bytes of raw `v: 2` compact JSON and `<= 6144` bytes after `compressReplayFrame`, while a second continuous scroll-only chunk carries `0` resent dictionary entries.
- **Verification:** `npm run build` and `src/tests/replay.test.ts` pass all end-to-end, worker-isolation, bundle-budget, and payload-reduction assertions, and `examples/index.html` renders both compact wire telemetry and human-readable decoded tabs cleanly.

---

## Verification Contract

| Gate | Command | Scope | Pass Criterion |
|---|---|---|---|
| Formatting & Lint | `npm run lint` | `src/**/*.ts` including `src/tests/**/*.ts` | Zero ESLint errors under strict `radixxko-format` stylistic rules |
| Strict Typecheck | `npm run typecheck` | `tsconfig.typecheck.json` covering `src/` and `src/tests/` | Zero TypeScript errors with `strict`, `noUnusedLocals`, `noUnusedParameters`, and `noImplicitReturns` |
| Bundle Build & Unit/Integration Suite | `npm test` | `tsup` bundle outputs (`dist/index.{js,cjs,global.js,d.ts,d.cts}`) plus `vitest run` across all 10 `src/tests/*.test.ts` suites | Clean CJS, ESM, IIFE, and `.d.ts` build plus 100% passing suites across U1-U6 and AE1-AE5 |
| Branch Coverage Audit | `npm run coverage` | `@vitest/coverage-v8` across `src/**/*.ts` (excluding `index.ts`, `types.ts`, `src/tests/**`) | High statement and branch coverage across `codec.ts`, `state-folder.ts`, `transport.ts`, `recorder.ts`, and `player.ts`, including gzip fallback, unload shedding, and malformed/v1 rejection branches |
| Wire & Bundle Size Thresholds | Asserted in `src/tests/replay.test.ts` during `npm test` | 40-sweep session benchmark & `dist/` bundle size | Raw compact JSON `<= 24 KB` (`>= 60%` reduction vs `63.9 KB` v1), gzipped wire output `<= 6 KB` (`>= 85%` reduction), continuous scroll delta chunk resends `0` dictionary entries, and minified bundle growth `<= 4 KB` with `0` runtime `dependencies` |

---

## Definition of Done

- All 6 Implementation Units U1-U6 are implemented in dependency order with every Product Requirement R1-R16, Key Flow F1-F3, and Acceptance Example AE1-AE5 satisfied and covered by automated tests in `src/tests/`.
- `@webergency-utils/replay` retains zero runtime `dependencies` in `package.json` and builds clean `cjs`, `esm`, `iife` (`window.WebergencyReplay`), and TypeScript declaration artifacts in `dist/`.
- Legacy v1 recording generation, `chunkIndex` wire fields, verbose `JSON.stringify` per-event byte estimators, pre-shedding `onFlush` unload calls, and any abandoned experimental or scratch code are completely removed from the diff.
- `examples/index.html` Wire Payload Debug Inspector displays `frameNumber`, `gzip` versus `identity` wire byte telemetry, raw `v: 2` compact tuple JSON, and the human-readable decoded view without errors across both `continuous` and `ring-buffer` modes.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run coverage` all exit `0` with no skipped or flaky tests and `src/tests/notes.md` updated for binary transport and Web Streams testing rules.
