---
title: Designer Visual Session Replay - Plan
type: feat
date: 2026-10-29
topic: designer-visual-session-replay
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-brainstorm
execution: code
---

# Designer Visual Session Replay - Plan

## Goal Capsule

- **Objective:** Enable UI designers to reliably review real user sessions, inspect rendered visual properties, and pinpoint broken affordances, motion glitches, and runtime errors across any web project without deploying dedicated replay backend infrastructure or degrading live-site responsiveness.
- **Means:** Evolve `@webergency-utils/replay` into a zero-dependency viewport visual recorder and designer critique player using pruned ancestor staging, scoped sliced CSS with computed fallback, zero-closure worker motion compaction, shared pure state folding for adaptive keyframing, priority-graded click-flaw detection, dual-path HTTP/beacon transport, and an unscaled HUD inspector (KTD1, KTD2, KTD3, KTD4, KTD6, KTD7, KTD8).
- **Product authority:** Owns the `@webergency-utils/replay` browser recording engine, self-contained recording format, client-side chunk/clip transport, and embeddable designer critique player; excludes server-side storage services and multi-session administration dashboards.
- **Authority hierarchy:** Product Requirements R1-R19 govern product behavior; Key Technical Decisions KTD1-KTD8 govern implementation mechanisms within cited R constraints; Implementation Units U1-U7 execute those decisions without overriding either.
- **Stop conditions:** All U1-U7 unit verifications, Verification Contract gates, and Definition of Done criteria pass with zero lint, typecheck, build, or test failures.
- **Execution profile:** Dependency-ordered unit implementation across U1 through U7 inside `replay/`, verifying isolated pure modules U2-U5 in Vitest before orchestrating U6 and U7.
- **Tail ownership:** Local verification gates run inside `replay/` per the Verification Contract; commit or PR actions follow the invoking execution workflow and user preference because `replay/` sits inside a multi-package workspace without a root git repository.
- **Open blockers:** None.

---

## Product Contract

Product Contract preservation: Product Contract unchanged; planning-deferred threshold calibrations resolved into KTD3-KTD7 and plan-local follow-up boundary added under Scope Boundaries.

### Summary

`@webergency-utils/replay` records active onscreen UI into self-contained, post-deploy-safe visual artifacts by pruning non-visual wrappers, slicing active CSS rules, synthesizing continuous motion into scrubbable animations off-thread, and emitting adaptive activity-volume keyframes. Projects can stream continuous session chunks or flush rolling clips on high-priority flaws to any single endpoint, while UI designers review sessions using flaw-reel navigation, instant forward and reverse scrubbing, and pause-to-inspect layout and style overlays.

### Problem Frame

UI designers reviewing live projects need to see how real users experience interfaces, animations, hover states, and misleading visual affordances on their actual screen dimensions. Existing tools such as `rrweb` and `OpenReplay` have proven too unreliable and heavy for routine adoption across projects, leaving most projects with no visual session capture at all.

Three failure modes block adoption today. First, replays suffer visual corruption when external hashed CSS bundles expire after deploys, cross-origin stylesheets fail to load, or hover and animation states desynchronize. Second, `OpenReplay`-class stacks require dedicated collector, queue, and storage infrastructure that is disproportionate for most projects. Third, full-DOM snapshots and per-frame script mutation streams bloat payloads and lag the main thread on interactive pages, causing dropped or incomplete recordings on tab close.

### Key Decisions

- **Package identity `@webergency-utils/replay`** (session-settled: user-directed — chosen over `@webergency-utils/blackbox` and `@webergency-utils/viewbox`: matches the monorepo's discoverable single-word utility naming convention).
- **Viewport-only capture with non-visual wrapper pruning** (session-settled: user-directed — chosen over full-page DOM cloning: eliminates off-screen nodes and layout-only wrapper bloat on live pages). Governs R1, R2, R3.
- **Self-contained sliced CSS with computed-style fallback and sized asset placeholders** (session-settled: user-approved — chosen over external stylesheet links or unconditional binary asset inlining: prevents post-deploy CSS rot while keeping default payloads small unless inline visual snapshots are enabled). Governs R4, R5.
- **Retroactive animation synthesis with inline worker compaction** (session-settled: user-approved — chosen over streaming per-frame DOM mutations on the main thread: collapses multi-second fades and motion loops into single scrubbable animations without blocking live UI frames). Governs R7, R8.
- **Adaptive activity-volume keyframing** (session-settled: user-directed — chosen over fixed 15-second timer snapshots: seek work scales with accumulated UI mutation volume rather than elapsed wall-clock seconds, avoiding wasted keyframes during calm browsing). Governs R9, R17.
- **Priority-graded click-frustration signals** (session-settled: user-directed — chosen over uniform dead-click alerts: repeated clicks on non-clickable UI highlight broken visual affordances as high priority while single unresponsive control clicks remain low-priority markers). Governs R11, R12, R14.
- **Dual-mode capture with zero-infrastructure transport and synchronous unload fallback** (session-settled: user-approved — chosen over dedicated backend collector pipelines: lets projects stream full visits or flush flaw-triggered clips to any single endpoint without losing sudden tab-close tails). Governs R13, R14, R15.
- **Preserved native viewport dimensions with designer critique player** (session-settled: user-directed — chosen over container-cropped passive video-like playback: lets UI designers inspect exact screen proportions, element measurements, and flaw moments directly on the paused stage). Governs R16, R18, R19.

### Actors

- A1. **End User** — interacts with the live web application across desktop or mobile viewports, triggering hovers, animations, inputs, clicks, scrolling, and occasional UI frustration or runtime errors.
- A2. **UI Designer** — opens recorded sessions or flaw clips in the player to spot broken affordances, hover or animation defects, alignment issues, and error states on the user's exact viewport size.
- A3. **Application Developer** — embeds `@webergency-utils/replay` into a project and points its flush transport or callback at an existing backend endpoint without provisioning extra replay infrastructure.

### Requirements

**Viewport and Wrapper Pruning**

- R1. Capture only elements intersecting the active viewport within a configurable lookahead margin, hydrating off-screen elements when scrolled into view and removing elements that leave.
- R2. Omit layout-only wrapper elements that render no visual surface, direct text, or replaced media, while preserving unstyled elements that act as interactive hit targets or hover-state triggers for visible descendants.
- R3. Position captured visual elements on the replay stage without occupying their CSS `transform` property so native hover transforms, keyframe animations, and inline motion updates execute without coordinate conflicts.

**Self-Contained Styles, Assets, and Privacy**

- R4. Embed only the stylesheet rules, rewritten hover selectors, custom properties, and keyframe definitions matched by captured elements into a shared session style dictionary, falling back to extracted computed visual styles when cross-origin stylesheets block rule inspection.
- R5. Normalize image and font references to absolute URLs paired with dimension-preserving fallback placeholders by default, while providing opt-in inline data-URL capture for canvases and size-bounded small images.
- R6. Mask password fields and configured sensitive selectors in place while preserving visual character count so layout proportions and text wrapping remain accurate during design review.

**Motion Synthesis, Compaction, and Keyframing**

- R7. Coalesce continuous CSS transitions and high-frequency script-driven visual mutations into single declarative animation events carrying start timestamp, duration, easing, and simplified keyframes rather than per-frame patches.
- R8. Execute trajectory curve simplification, style deduplication, and payload compaction inside an inline background worker when supported, falling back to idle-time main-thread compaction when workers are restricted.
- R9. Emit full viewport keyframes adaptively when accumulated visual box mutation volume or viewport turnover crosses configurable thresholds paired with a high default active-time ceiling, emitting zero keyframes during idle periods or cursor-only activity.

**Error and UI-Flaw Detection**

- R10. Record uncaught exceptions, unhandled promise rejections, console errors, and manually reported errors synchronized to the visual timeline.
- R11. Detect repeated rapid clicks on non-clickable elements and record them as high-priority UI-flaw events.
- R12. Detect single clicks on interactive controls that produce no visual mutation, focus change, or navigation response within a settlement window and record them as low-priority UI-flaw events.

**Dual-Mode Recording and Zero-Infrastructure Transport**

- R13. Provide a continuous session mode that flushes self-contained, keyframe-anchored chunks over the visit to a configured endpoint or callback.
- R14. Provide a rolling ring-buffer clip mode that retains a configurable recent window in memory and flushes a self-contained clip on high-priority events per R10 and R11 or manual triggers, while keeping R12 markers inside saved clips without triggering standalone uploads.
- R15. Flush any uncompacted main-thread tail events and partial mid-flight animations synchronously via unload-safe browser transport when a page hides, unloads, or crashes.

**UI Designer Critique and Flaw-Reel Player**

- R16. Render the replay stage at the exact recorded viewport dimensions with controls to toggle scaled-to-fit, 1:1 native pixel resolution, and fullscreen modes without cropping.
- R17. Seek and rewind by folding state in memory from the nearest prior keyframe per R9, reconciling mounted stage elements in place without full teardown, and setting active declarative animations per R7 to their exact mid-animation offset across forward, reverse, and variable-speed playback.
- R18. Provide a flaw-reel mode and timeline pins that skip idle gaps and jump directly between high-priority click flaws per R11, low-priority dead clicks per R12, and errors per R10.
- R19. Provide a pause-to-inspect designer overlay that displays hovered or selected element dimensions, relative spacing guides, typography and color values, resting versus hover style states, and recorded click counts.

### Key Flows

```mermaid
flowchart TB
  LiveUI["Live Viewport DOM & Stylesheets"] --> Prune["Viewport & Wrapper Filter (R1-R3)"]
  Prune --> Slice["Sliced CSS + Computed Fallback & Motion Buffer (R4-R7)"]
  Slice --> Worker["Inline Worker Compactor & Adaptive Keyframer (R8-R9)"]
  LiveUI --> Flaws["Error & Priority Click-Flaw Detector (R10-R12)"]
  Worker --> DualMode{"Capture Mode (R13-R14)"}
  Flaws --> DualMode
  DualMode -->|Continuous| Chunks["Keyframe-Anchored Session Chunks"]
  DualMode -->|Ring Buffer + High-Prio Trigger| Clip["Self-Contained Flaw Clip"]
  LiveUI -->|Sudden Unload / Crash| Emergency["Main-Thread Emergency Tail Flush (R15)"]
  Chunks --> Player["Designer Critique & Flaw-Reel Player (R16-R19)"]
  Clip --> Player
  Emergency --> Player
```

- F1. **Live capture, off-thread compaction, and adaptive keyframing**
  - **Trigger:** A3 starts the recorder on a web page and A1 interacts with onscreen UI.
  - **Actors:** A1, A3
  - **Steps:** Recorder captures initial onscreen visual elements, interactive wrappers, and sliced CSS rules; ongoing viewport mutations and continuous motion buffer into the inline worker compactor; worker collapses settled motion into declarative animations and emits a fresh viewport keyframe only when accumulated UI churn crosses the configured activity-volume budget.
  - **Outcome:** Compact, self-contained recording segments accumulate without main-thread frame drops or redundant idle snapshots.
  - **Covers:** R1, R2, R3, R4, R5, R6, R7, R8, R9

- F2. **High-priority affordance flaw triggers ring-buffer clip flush**
  - **Trigger:** In ring-buffer mode, A1 repeatedly clicks a non-clickable card badge expecting it to open details, or hits an uncaught runtime error.
  - **Actors:** A1, A3
  - **Steps:** Flaw detector classifies the repeated click on a non-clickable target as a high-priority UI flaw (or captures the runtime error); recorder captures a brief post-event visual settlement window, finalizes any in-flight animations in the rolling buffer, and posts a keyframe-anchored self-contained clip to the configured endpoint.
  - **Outcome:** A complete before-and-after visual clip of the broken UI affordance or error lands at the project endpoint without recording uneventful visits.
  - **Covers:** R10, R11, R12, R14

- F3. **Abrupt tab close during an in-flight animation**
  - **Trigger:** A1 closes the browser tab two seconds into a five-second opacity fade while worker compaction is still queued.
  - **Actors:** A1
  - **Steps:** Recorder intercepts page hide/unload, truncates and finalizes the partial two-second animation trajectory on the main thread, attaches any uncompacted delta tail, and dispatches the payload synchronously via unload-safe beacon transport.
  - **Outcome:** The exit moment and partial animation up to tab close are preserved without waiting on asynchronous worker round-trips.
  - **Covers:** R7, R8, R13, R15

- F4. **Designer flaw-reel review, fast rewind, and pause-to-inspect critique**
  - **Trigger:** A2 opens a saved session or flaw clip in the player.
  - **Actors:** A2
  - **Steps:** A2 switches to fullscreen or 1:1 native viewport resolution, enables flaw-reel mode to jump straight to a high-priority repeated-click pin, scrubs backward and forward smoothly across mid-animation frames, and pauses to inspect the clicked element's dimensions, spacing, font, colors, and hover rules.
  - **Outcome:** A2 identifies the exact misleading UI affordance or visual glitch in seconds without watching idle footage or opening live DevTools.
  - **Covers:** R16, R17, R18, R19

### Acceptance Examples

- AE1. **Non-visual layout wrapper versus interactive wrapper pruning**
  - **Covers R2, R3.**
  - **Given:** A visible card contains `div#box > div#wrap > div#test`, plus an unstyled `<a id="card-hit" style="cursor: pointer">` wrapping an icon and label with `a#card-hit:hover .label` styling.
  - **When:** The recorder captures the viewport snapshot and A1 hovers over `a#card-hit`.
  - **Then:** `div#wrap` is omitted from the recording, `div#box` and `div#test` render at their exact coordinates with `transform` free for transitions, `a#card-hit` is preserved as an interactive hover container, and hovering `a#card-hit` triggers the `.label` hover transition in the player.

- AE2. **Post-deploy CSS resilience and cross-origin fallback**
  - **Covers R4, R5.**
  - **Given:** A page uses both same-origin stylesheet rules with `:hover` transitions and a cross-origin stylesheet without CORS headers, plus an external product image URL.
  - **When:** The production site redeploys with new CSS bundle hashes and the external image URL later returns 404 when A2 opens the replay.
  - **Then:** Same-origin styles and hover transitions still render identically from the embedded sliced CSS dictionary, cross-origin-styled elements render from their captured computed visual styles, and the missing image displays a dimension-preserving placeholder without collapsing surrounding layout.

- AE3. **Multi-second script fade compressed and scrubbed mid-animation**
  - **Covers R7, R17.**
  - **Given:** Script code mutates an element's `opacity` from `1` to `0` at 60 frames per second over 5 seconds.
  - **When:** Motion settles and A2 later drags the paused player scrubber to `2.5s` after the fade started.
  - **Then:** The recording stores one declarative animation event rather than ~300 frame patches, and the paused stage renders the element at `opacity: 0.5` at the `2.5s` mark.

- AE4. **Calm reading versus heavy UI churn under adaptive keyframing**
  - **Covers R9, R17.**
  - **Given:** Adaptive keyframing is configured with its default activity-volume budget.
  - **When:** A1 spends 90 seconds moving the cursor and reading without mutating UI boxes, then opens a multi-step drawer that mutates hundreds of onscreen boxes.
  - **Then:** Zero keyframes are emitted during the 90-second calm period, a fresh keyframe emits once box churn crosses the activity budget, and backward scrubbing across the drawer sequence resolves without blanking the stage.

- AE5. **Priority grading between dead control clicks and repeated non-clickable clicks**
  - **Covers R11, R12, R14, R18.**
  - **Given:** Ring-buffer clip mode is active with default high-priority auto-flush.
  - **When:** A1 clicks an unresponsive `<button>` once (producing no UI change), and ten seconds later clicks a non-clickable pricing status badge four times within 1.2 seconds.
  - **Then:** The single unresponsive button click does not trigger an upload on its own, the repeated click on the non-clickable badge triggers a clip flush flagged as high priority, and the flushed clip contains both the high-priority badge pin and the earlier low-priority dead-click pin on the timeline.

- AE6. **Abrupt tab close mid-animation while worker compaction is pending**
  - **Covers R7, R8, R15.**
  - **Given:** An inline worker is compacting recent deltas while a 4-second slide transition is 1.5 seconds into execution.
  - **When:** A1 closes the browser tab abruptly.
  - **Then:** The main-thread unload handler synchronously flushes the pending delta tail and truncates the slide animation to its 1.5-second progress via unload-safe transport so no recorded events prior to tab close are lost.

### Success Criteria

- Recordings remain visually intact when replayed after the host application deletes or renames all original CSS bundles on its server.
- Continuous 60fps script-driven fades or translations compress by at least 90% in event count compared to raw per-frame mutation logging while remaining frame-scrubbable when paused.
- Live recording adds no perceptible input or animation jank on the host page, keeping main-thread capture work off synchronous layout-thrashing paths.
- Forward and backward timeline scrubbing across multi-minute recordings updates the rendered stage within a single 60fps interactive frame budget without tearing down unchanged stage elements.
- Any web project can integrate recording and flush self-contained clips or chunks to a single HTTP endpoint with zero dedicated replay infrastructure.

### Scope Boundaries

**Deferred for later**

- Automatic layout-shift detection, broken-network-asset timeline pins, and mobile horizontal-overflow detectors.
- Full offline binary inlining of large photographs, video streams, and complete webfont binaries by default.
- Server-side chunk-stitching packages or storage adapters.

**Outside this product's identity**

- Heavy multi-service replay backends (queues, analytics databases, or `OpenReplay`-style self-hosted clusters).
- Sub-second live co-browsing or WebRTC screen-sharing streams.
- Cross-origin `<iframe>` interior capture where the host page has no script access.

**Deferred to Follow-Up Work**

- Optional adapter wiring inside sibling `../monitor/src/monitor.ts` to attach `@webergency-utils/replay` ring-buffer clips automatically on Node-to-browser telemetry bridges, keeping `@webergency-utils/replay` standalone and zero-dependency in this plan.

### Dependencies and Assumptions

- Target browsers support standard modern web APIs (`MutationObserver`, `IntersectionObserver`, `ResizeObserver`, Web Animations API `Element.prototype.animate`, `Blob`-backed `Worker`, and `navigator.sendBeacon` / `fetch` with `keepalive`), with graceful fallback when inline workers are blocked by strict Content Security Policy `worker-src` rules.
- Host applications using continuous chunked mode either store chunks in order for sequential player loading or append chunks under a shared session identifier at their receiving endpoint.

### Sources and Research

- `src/scanner.ts` — initial prototype visual-surface filter `isVisuallyActive`, computed style deduplication `StyleRegistry`, and password or selector masking in `buildVisualBox`.
- `src/recorder.ts` — initial prototype viewport walker, `IntersectionObserver` and `MutationObserver` wiring, error listeners (`error`, `unhandledrejection`, `console.error`), and time-window ring buffer.
- `src/player.ts` — initial prototype stage renderer with preserved `viewportW × viewportH` scaling (`fit` and `actual` 1:1 modes), fullscreen toggle, cursor ripple overlay, and timeline pins.
- `examples/index.html` — interactive playground demonstrating wrapper pruning (`div#box > div#wrap > div#test`), hover transitions, layout shifts, motion loops, and live telemetry.
- `../monitor/src/monitor.ts` — sibling telemetry package illustrating `@webergency-utils` zero-dependency `fetch` flush conventions (`MonitorConfig`, queue flushing).
- `../mongodb-model/docs/solutions/architecture-patterns/batched-aggregator-observability-attribution.md` — institutional learning establishing monotonic sequence-ID attribution across coalesced async batches rather than naive FIFO array clearing.
- `../client/tests/notes.md` and `../timer/src/tests/notes.md` — sibling test isolation conventions governing `Blob` content-type assertions, fake-timer teardown, and global listener cleanup in Vitest.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Pruned ancestor DOM tree with untransformed parent-relative `left`/`top` placement** (session-settled: user-directed — chosen over flat sibling boxes positioned via CSS `transform`: preserves native ancestor hover selectors, group transforms, and overflow clipping without coordinate conflicts). Instantiates R1, R2, and R3 by retaining elements that render a visual surface, direct text, replaced media, semantic interactivity, `:hover` selector participation, non-visible `overflow`, group `opacity < 1`, or active CSS `transform`. Each retained `VisualBox` records `parentId` pointing to its nearest retained ancestor and stores untransformed layout geometry via `offsetWidth` and `offsetHeight` plus `getBoundingClientRect` adjusted by inverting any active 2D or 3D CSS `transform` matrix relative to the retained parent's padding edge. Stage boxes mount via CSS `left` and `top`, freeing `transform` for CSS `:hover` rules and declarative animations while retiring the prototype `translate3d` box-placement assumption in `src/player.ts` and `src/tests/replay.test.ts`.
- KTD2. **Light-DOM stage CSS scoping and deterministic `[data-replay-hover]` rewrite** (session-settled: user-approved — chosen over Shadow DOM isolation or unscoped live `:hover` rules: prevents host-page ID and stylesheet collisions while preserving light-DOM selector queries and blocking real-mouse hover shifts during paused design inspection). Instantiates R4 and R19 by injecting sliced CSS into a `<style>` element scoped under `[data-replay-stage="<instanceId>"]`, rewriting `:root`, `html`, and `body` selectors to the stage root so CSS custom properties inherit, rewriting `#id` selectors to `[data-orig-id="id"]`, rewriting `:hover` pseudo-classes exclusively to `[data-replay-hover="true"]`, and resolving stylesheet-relative `url(...)` tokens against `sheet.href || document.baseURI`. Cross-origin stylesheets that throw `SecurityError` on `cssRules` fall back to deduplicated `StyleRegistry` computed style records, while a `MutationObserver` on `document.head` invalidates the stylesheet fingerprint cache when lazy CSS-in-JS rules mount.
- KTD3. **Zero-closure compactor kernel with `150ms` `Blob` worker handshake and monotonic sequence acknowledgments** (session-settled: user-approved — chosen over separate worker entry files or unacknowledged worker posts: survives single-bundle CJS, ESM, and IIFE builds while guaranteeing zero lost deltas under strict CSP or sudden tab close). Instantiates R7, R8, and R15 by encapsulating Ramer-Douglas-Peucker trajectory simplification with `1.5px` spatial tolerance and `0.02` opacity tolerance alongside declarative animation synthesis for `>= 3` continuous samples or CSS transitions spanning `>= 80ms` inside `createCompactorKernel()` with zero external imports. Main-thread batches carry monotonic `seq` IDs in a pending-ack map until the inline `Blob` worker posts `{ type: 'ready' }` within `150ms` and acknowledges each compacted `seq`. Synchronous `SecurityError`, asynchronous `worker.onerror`, or handshake timeout revokes the blob URL and drains all unacknowledged batches on the main thread via `requestIdleCallback` or `50ms` timer slices.
- KTD4. **Activity-volume keyframe budget and shared pure state-folding engine** (session-settled: user-directed — chosen over fixed wall-clock keyframe timers and snapshot-dependent ring-buffer slicing: bounds seek latency by actual UI churn and bounds ring-buffer memory across zero-keyframe calm periods). Instantiates R9, R14, and R17 with configurable keyframe budget defaults of `maxBoxDeltas: 240`, `maxViewportTurnoverRatio: 0.70`, `maxActiveMs: 60000` counted strictly across active mutation windows, and `minCooldownMs: 5000`, emitting zero keyframes during idle or cursor-only intervals. A pure `StateFolder` module folds snapshots, patches, inputs, scrolls, resizes, hover lineage, active animations, and active error/flaw banners in memory both to advance the rolling ring-buffer base anchor at `cutoff = now - ringBufferMs` and to seek `ReplayPlayer` from the nearest prior keyframe without full DOM teardown. Exported standalone ring-buffer clips rebase timestamps so the rolling anchor starts at `0` while recording `sessionOffsetMs`.
- KTD5. **Opt-in `32 KiB` inline asset cap, `1000ms` canvas throttle, wireframe placeholders, and 1:1 whitespace-preserving masking** (session-settled: user-approved — chosen over unconditional asset inlining, broken-image collapse, or fixed-length bullet truncation: bounds payload size while preserving exact box dimensions and multi-line text wrapping). Instantiates R5 and R6 by normalizing media URLs against `document.baseURI`, rendering dimension-preserving wireframe badges when external images fail or media is unavailable, and gating opt-in small-image and `<canvas>` `toDataURL` capture at `maxInlineAssetBytes: 32768` and `canvasThrottleMs: 1000` inside `try/catch` guards for CORS-tainted canvases. Privacy masking scopes `maskAllInputs` strictly to form or editable controls, checks ancestor containers via `closest` for `data-replay-mask` and `maskSelector`, masks input values to exact character length, and replaces non-whitespace text characters (`\S` to `•`) while preserving spaces and line breaks.
- KTD6. **Semantic click-flaw grading, false-positive filters, and coalesced settlement windows** (session-settled: user-directed — chosen over uniform dead-click counters: separates broken non-clickable affordances as high-priority clip triggers from single unresponsive control markers without text-selection false positives). Instantiates R10, R11, R12, and R14 by classifying high-priority R11 flaws when `>= 3` clicks occur within `1200ms` inside a `30px` Euclidean radius on a target outside semantic interactive controls with empty `window.getSelection()` text and no DOM, style, animation, scroll, focus, or URL response. Low-priority R12 dead clicks record when a single click on an enabled semantic interactive control produces no visual, focus, scroll, or URL response within `600ms`, skipping disabled controls, external or download links, `mailto:` and `tel:` links, and native OS picker inputs. High-priority R10 and R11 triggers open a `1000ms` post-event settlement window that coalesces follow-up triggers up to `2000ms` after the initial trigger.
- KTD7. **Dual-path HTTP and beacon transport with `60 KiB` unload shedding and re-entrancy isolation** (session-settled: user-approved — chosen over always-on `keepalive` requests or unguarded `console.error` failure logging: avoids 64 KiB live-payload truncation, uneventful unload uploads, and infinite error-flush loops). Instantiates R13, R14, and R15 by sending live visible-tab chunks and flaw clips via standard async `fetch` POST without `keepalive` size limits, enforcing a `10000ms` high-priority clip cooldown, and wrapping all transport calls and user callbacks in an internal re-entrancy guard that never triggers patched `console.error` or `unhandledrejection` capture. On `pagehide` or `visibilitychange` to `hidden`, unload transport uses `navigator.sendBeacon` with `fetch` `keepalive: true` fallback whenever continuous mode has unflushed events or ring-buffer mode has an un-flushed high-priority trigger, progressively shedding optional inline data-URLs, oversized `<svg>` bodies, and oldest pre-flaw seconds beyond `5000ms` pre-roll to fit within `60000` UTF-8 bytes.
- KTD8. **Dual pure/WAAPI mid-animation scrubber, client-side chunk ingestion, and unscaled HUD inspector** (session-settled: user-directed — chosen over WAAPI-only scrubbing, backend-only chunk stitching, and stage-scaled inspector labels: guarantees deterministic paused frame interpolation across browsers and headless tests while keeping designer metrics legible at any zoom). Instantiates R13, R16, R17, R18, and R19 by computing exact mid-animation CSS values at any forward, reverse, or paused `currentTimeMs` via a pure TypeScript keyframe interpolator paired with progressive Web Animations API playback and paused CSS `@keyframes` synchronization. `ReplayPlayer` accepts `ReplayRecording | ReplayRecording[]` plus `appendChunk` to merge sequential chunks client-side, plays merged `[pin - 2000ms, pin + 1500ms]` context windows in Flaw-Reel mode, and renders Pause-to-Inspect guides on an unscaled sibling overlay above `#viewportEl` projecting 1:1 recorded pixel metrics.

### High-Level Technical Design

*Directional architecture and contract sketches illustrating how KTD1-KTD8 fit together; exact internal helper names and module boundaries may adapt during implementation within cited requirements.*

#### Component Topology and Data-Flow Pipeline

```mermaid
flowchart TB
  subgraph HostPage["Live Host Page"]
    DOM["Viewport DOM & Ancestors"]
    Sheets["document.styleSheets & head"]
    Inputs["Pointer / Click / Scroll / Input / Error Events"]
  end

  subgraph RecorderEngine["Recorder Engine (src/recorder.ts)"]
    Scanner["Pruned Ancestor Scanner (src/scanner.ts)"]
    Slicer["Scoped CSS Slicer + Computed Fallback (src/styles.ts)"]
    FlawDet["Click-Flaw & Error Detector (src/flaws.ts)"]
    Bridge["Sequence-Ack Worker Bridge (src/compactor.ts)"]
    Folder["Adaptive Keyframer & Rolling State Folder (src/state-folder.ts)"]
    Trans["Dual-Path HTTP / Beacon Transport (src/transport.ts)"]
  end

  subgraph WorkerThread["Inline Blob Worker (or Idle Fallback)"]
    Kernel["Zero-Closure Compactor Kernel (RDP + Motion Synthesis)"]
  end

  subgraph CritiquePlayer["Designer Critique Player (src/player.ts)"]
    ChunkMerge["Recording / Multi-Chunk Merger"]
    Reconciler["Keyframe Seek & In-Place DOM Reconciler"]
    Animator["Pure Keyframe Interpolator + WAAPI Sync"]
    FlawReel["Flaw-Reel Context Window Controller"]
    HUD["Unscaled Pause-to-Inspect HUD (src/inspector.ts)"]
  end

  DOM --> Scanner
  Sheets --> Slicer
  Inputs --> FlawDet
  Scanner --> Bridge
  Slicer --> Folder
  Bridge <-->|"seq batch / ack(seq)"| Kernel
  Bridge --> Folder
  FlawDet --> Folder
  Folder --> Trans
  Trans -->|"JSON Chunks / Clips"| ChunkMerge
  ChunkMerge --> Reconciler
  Reconciler --> Animator
  FlawDet -.->|"High / Low Flaw Pins"| FlawReel
  FlawReel --> Reconciler
  Reconciler --> HUD
```

#### Sequence-Numbered Worker Protocol, CSP Fallback, and Synchronous Unload Drain

```mermaid
sequenceDiagram
  participant Main as ReplayRecorder (Main Thread)
  participant Queue as Pending-Ack Queue (seq)
  participant Worker as Inline Blob Worker
  participant Beacon as Unload Transport (sendBeacon / keepalive)

  Main->>Worker: Spawn Blob Worker + start 150ms handshake timer
  alt Worker allowed by CSP
    Worker-->>Main: { type: "ready" }
    loop Live UI Mutations & Motion Samples
      Main->>Queue: Append raw batch (seq = N)
      Main->>Worker: postMessage({ type: "compact", seq: N, batch })
      Worker-->>Main: { type: "compacted", ackSeq: N, events, animations }
      Main->>Queue: Delete entries <= N, fold into chunk / ring buffer
    end
  else Sync SecurityError, worker.onerror, or 150ms Timeout
    Main->>Main: Revoke blob URL, switch permanently to idle-slice fallback
    Main->>Queue: Drain pending seq batches via createCompactorKernel()
  end

  Note over Main,Beacon: Abrupt pagehide or visibilitychange("hidden")
  Main->>Queue: Read unacknowledged tail [ackedSeq + 1 .. latestSeq]
  Main->>Main: Truncate in-flight animations at unload timestamp via kernel
  Main->>Beacon: Gate by mode, shed optional assets > 60 KiB, dispatch synchronously
```

#### Dual-Mode Capture, Rolling Anchor, and Settlement Lifecycle

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Capturing: recorder.start() (Emit t=0 Keyframe)

  state Capturing {
    [*] --> Monitoring
    Monitoring --> Monitoring: Calm / Cursor-Only (0 Keyframes, Fold Ring Cutoff)
    Monitoring --> EmitKeyframe: Churn >= Keyframe Budget & Cooldown >= 5s
    EmitKeyframe --> FlushChunk: mode == "continuous" (Async fetch POST)
    EmitKeyframe --> Monitoring: mode == "ring-buffer"
    Monitoring --> PinOnly: R12 Low-Prio Dead Click (600ms No-Response)
    PinOnly --> Monitoring
    Monitoring --> SettlementWindow: R10 Error or R11 High-Prio Clicks (mode == "ring-buffer")
    SettlementWindow --> SettlementWindow: Coalesce Follow-Up R10/R11 (<= 2000ms Cap)
    SettlementWindow --> FlushClip: 1000ms Settled & Cooldown Clear (Rebase Clip t=0)
    FlushClip --> CooldownGuard: Start 10s Flush Cooldown
    CooldownGuard --> Monitoring
  }

  Capturing --> EmergencyFlush: pagehide / visibilitychange("hidden")
  EmergencyFlush --> Capturing: visibilitychange("visible") (Advance Watermark)
  Capturing --> Stopped: recorder.stop()
  Stopped --> [*]
```

#### Stage Coordinate Isolation and Unscaled Designer HUD Projection

```mermaid
flowchart TB
  subgraph StageWrap["#stageWrapEl (100% Host Container)"]
    subgraph Viewport["#viewportEl (viewportW x viewportH, CSS scale(s), data-replay-stage=uid)"]
      ScopedStyle["Scoped <style> ([data-orig-id], [data-replay-hover=true])"]
      DocCanvas["#docCanvasEl (translate3d(-scrollX, -scrollY, 0))"]
      FixedCanvas["#fixedCanvasEl (Fixed / Sticky Layer)"]
      ParentBox["Retained Ancestor Box (left, top, transform free)"]
      ChildBox["Retained Child Box (parent-padding-relative left, top)"]
      DocCanvas --> ParentBox --> ChildBox
    end
    subgraph UnscaledHUD["#inspectorOverlayEl (Unscaled 1:1 Screen Layer Above Stage)"]
      BoxFrame["Projected Selection & Hover Outlines (stageCoord * s + offset)"]
      SpacingGuides["Relative Pixel Distance Guides (Top / Right / Bottom / Left)"]
      TokenCard["1:1 Dimensions, Font/Color Tokens, Resting vs Hover Diff, Click Counts"]
    end
  end
  Viewport -.->|"Scale factor s + stage origin + box metadata"| UnscaledHUD
```

#### Transport Mode and Unload Quota-Shedding Matrix

| Capture Mode | Trigger Context | Transport Path | Payload Budget & Shedding Policy |
|---|---|---|---|
| `continuous` | Initial keyframe, adaptive keyframe boundary, or chunk interval while tab visible | Async `fetch` POST without `keepalive`, or `onFlush` callback | Unbounded JSON envelope; incremental style/CSS dictionary slice + keyframe-anchored events |
| `continuous` | `pagehide` or hidden `visibilitychange` with unflushed tail | `navigator.sendBeacon` JSON `Blob` when no custom `headers` are configured, otherwise `fetch` with `keepalive: true` | `60000`-byte UTF-8 cap; shed optional inline data-URLs and oversized `<svg>` bodies to sized placeholders if over cap, then advance flushed `seq` watermark |
| `ring-buffer` | `R12` single dead click on enabled interactive control after `600ms` no-response | In-memory event append only with zero network upload | Retained inside rolling buffer so subsequent `R10`/`R11` clips display the `R12` timeline pin |
| `ring-buffer` | `R10` error, `R11` repeated non-clickable click, or manual `flushClip()` while tab visible | Coalesced `1000ms` settlement up to `2000ms` max, then async `fetch` POST or `onFlush` under `10000ms` cooldown | Unbounded JSON envelope; rolling base keyframe rebased to `timestamp: 0` with `sessionOffsetMs` recorded and pruned active styles |
| `ring-buffer` | `pagehide` or hidden `visibilitychange` with **no** pending high-priority trigger | No-op with zero network upload | Preserves F2 guarantee that uneventful visits never upload clips on tab close |
| `ring-buffer` | `pagehide` or hidden `visibilitychange` **while** an `R10`/`R11`/manual trigger is pending settlement | Synchronous tail drain + `navigator.sendBeacon` when no custom `headers` are set, otherwise `fetch` with `keepalive: true` | `60000`-byte UTF-8 cap; shed optional inline data-URLs and oversized `<svg>` bodies first, then trim oldest pre-flaw seconds while preserving `[flaw - 5000ms .. unload]` |

#### Wire Envelope and Public API Extensions

| Surface | Additions / Shape | Compatibility Guarantee |
|---|---|---|
| `ReplayRecording` | Retains `version: 1`, `createdAt`, `duration`, `styles`, `events`, `stats`; adds optional `cssRules: Record<number, string>`, `keyframesCss: Record<string, string>`, `rootVars: Record<string, string>`, `mode: 'continuous' \| 'ring-buffer'`, `sessionId: string`, `chunkIndex: number`, `sessionOffsetMs: number`, `truncatedUnload?: boolean` | Existing v0 `ReplayRecording` fixtures remain 100% playable when new optional fields are absent |
| `VisualBox` | Retains `id`, `tag`, `selector`, `x`, `y`, `w`, `h`, `styleId`, `order`, `fixed`, form/media fields; adds optional `parentId?: number`, `origId?: string`, `classNames?: string`, `ruleIds?: number[]`, `interactive?: boolean`, `clip?: boolean`, `placeholderLabel?: string`, `hoverStyleId?: number` | Existing v0 boxes without `parentId` mount directly under `#docCanvasEl` or `#fixedCanvasEl` using `left`/`top` |
| `ReplayEvent` union | Adds `ReplayAnimationEvent` carrying `type: 'animation'`, `targetId`, `timestamp`, `duration`, `easing`, `keyframes`, and `truncated?`, plus `ReplayFlawEvent` carrying `type: 'flaw'`, `priority: 'high' \| 'low'`, `kind`, `timestamp`, `x`, `y`, `clickCount`, `targetId?`, and `selector?`, and `ReplayHoverEvent` carrying `type: 'hover'`, `timestamp`, `targetId`, and `hoveredIds` | Existing `REPLAY_EVENT_TYPE` keys remain intact with `ANIMATION`, `FLAW`, and `HOVER` added |
| `ReplayRecorderOptions` | Adds `mode?: 'continuous' \| 'ring-buffer'`, `ringBufferMs?: number`, `chunkIntervalMs?: number`, `endpoint?: string`, `headers?: Record<string, string>`, `onFlush?: ( payload: ReplayRecording ) => void \| Promise<void>`, `flushCooldownMs?: number`, `keyframeBudget?: Partial<KeyframeBudgetConfig>`, `inlineSmallAssets?: boolean`, `captureCanvas?: boolean`, `maxInlineAssetBytes?: number`, `canvasThrottleMs?: number`, `flawThresholds?: Partial<FlawThresholdConfig>` | Calling `createRecorder()` with zero options preserves zero-config in-memory recording |
| `ReplayPlayer` & `ReplayPlayerOptions` | `createPlayer` and `loadRecording` accept `ReplayRecording \| ReplayRecording[]`; adds `appendChunk( chunk: ReplayRecording )`, `setSpeed( rate )` supporting negative reverse speeds from `-2` to `8`, `setFlawReel( enabled: boolean )`, `nextFlaw()`, `prevFlaw()`, `setInspectMode( enabled: boolean )`, and `onFlaw?: ( flaw: ReplayFlawEvent ) => void` | Existing `createPlayer( host, recording, { controls: true })` calls continue working unchanged |

### Output Structure

```text
replay/
├── examples/
│   └── index.html                  # Updated interactive showcase (flaw-reel, inspector, dual-mode, 5s fade)
├── src/
│   ├── constants.ts                # Event/flaw enums, semantic interactive selectors, default budgets & caps
│   ├── types.ts                    # Wire envelope, pruned ancestor box, animation/flaw/hover events, options
│   ├── scanner.ts                  # Viewport/ancestor pruning, untransformed coords, 1:1 masking, asset URLs/data-URLs
│   ├── styles.ts                   # Same-origin CSS rule slicer, stage/hover/url rewriter, CORS fallback
│   ├── compactor.ts                # Zero-closure RDP/motion kernel + Blob worker client with CSP fallback
│   ├── state-folder.ts             # Pure state folder, adaptive keyframe budget, rolling ring-buffer anchor
│   ├── flaws.ts                    # Error normalizer, priority click-flaw detector, per-target click counters
│   ├── transport.ts                # Re-entrancy-guarded fetch POST, cooldown/settlement, 60 KiB unload beacon
│   ├── recorder.ts                 # Dual-mode recorder orchestrator, head/root observers, pagehide lifecycle
│   ├── inspector.ts                # Unscaled Pause-to-Inspect HUD overlay (1:1 metrics, spacing, hover diff)
│   ├── player.ts                   # Multi-chunk player, keyframe reconciler, pure+WAAPI scrubber, flaw-reel
│   ├── index.ts                    # Public package barrel exports
│   └── tests/
│       ├── notes.md                # Living Vitest testing rules, jsdom quirks, and mocking conventions
│       ├── mocks/
│       │   └── browser-apis.ts     # Reusable typed mocks (Worker, CSSStyleSheet, Observers, Transport)
│       ├── scanner.test.ts         # Unit tests for U2 viewport/ancestor pruning, coords, masking, assets
│       ├── styles.test.ts          # Unit tests for U2 sliced CSS, hover/ID scoping, url(), CORS fallback
│       ├── compactor.test.ts       # Unit tests for U3 RDP kernel, motion synthesis, worker handshake & CSP
│       ├── state-folder.test.ts    # Unit tests for U4 adaptive keyframing, state folding, ring-buffer rebase
│       ├── flaws.test.ts           # Unit tests for U5 R10/R11/R12 grading and false-positive filters
│       ├── transport.test.ts       # Unit tests for U5 live fetch, recursion guard, cooldown, 60 KiB beacon
│       ├── recorder.test.ts        # Integration tests for U6 dual-mode flows, calm periods, abrupt unload
│       ├── player.test.ts          # Integration tests for U7 multi-chunk seek, reverse scrub, flaw-reel, HUD
│       └── replay.test.ts          # Updated end-to-end smoke suite verifying left/top stage placement
├── package.json
├── tsconfig.json
├── tsconfig.typecheck.json
├── tsup.config.ts
├── eslint.config.js
└── vitest.config.ts
```

### Sequencing and Phased Delivery

```mermaid
flowchart TB
  U1["U1. Wire Format Schema, Constants & Test Harness"] --> U2["U2. Pruned Ancestor Scanner, Sliced CSS & Assets"]
  U1 --> U3["U3. Zero-Closure Compactor Kernel & Worker Bridge"]
  U1 --> U4["U4. Pure State Folder, Adaptive Keyframer & Ring Anchor"]
  U1 --> U5["U5. Priority Click-Flaw Detector & Dual-Path Transport"]
  U4 --> U5
  U2 --> U6["U6. Dual-Mode Recorder & Unload Lifecycle Orchestration"]
  U3 --> U6
  U4 --> U6
  U5 --> U6
  U4 --> U7["U7. Designer Critique Player, Scrubber, Flaw-Reel, HUD & Demo"]
  U6 --> U7
```

- **Phase 1 — Foundation & Isolated Primitives (U1–U5):** Lock the backward-compatible v1 wire schema and `jsdom` test seams in U1, then build and unit-test each pure subsystem independently: DOM/CSS/asset capture in U2, zero-closure worker motion compaction in U3, adaptive keyframing and rolling state folding in U4, and priority click-flaw grading plus unload-safe transport in U5.
- **Phase 2 — Recorder & Critique Player Integration (U6–U7):** Compose U2–U5 inside `ReplayRecorder` in U6, then upgrade `ReplayPlayer`, add the unscaled `DesignerInspector` HUD, update the `src/tests/replay.test.ts` coordinate assertions, and expand `examples/index.html` in U7.

### System-Wide Impact and Risk Mitigation

- **Same-page recorder and player coexistence (`examples/index.html`):** Mounting `ReplayPlayer` inside `#replay-studio` on the live recorded page risks duplicate `#id` collisions, global CSS bleed, and self-recording loops. Mitigated by `[data-replay-ignore="true"]` subtree exclusion, `[data-orig-id]` attribute rewriting, and `[data-replay-stage="<instanceId>"]` CSS selector scoping per KTD2.
- **Bundler closure hoisting in inline `Blob` workers:** Under `tsup` CJS, ESM, and IIFE bundling, `esbuild` hoists module-level helpers such as `__defProp` and `__privateGet` outside serialized functions, causing runtime `ReferenceError` inside `Blob` workers. Mitigated by authoring `createCompactorKernel()` as a self-contained pure function with zero external references or class private fields per KTD3, and verifying worker execution against built `dist/` bundles in tests.
- **Transport failure recursion with patched `console.error`:** Failed `fetch` calls or rejecting `onFlush` callbacks logged via `console.error` would re-enter `ReplayRecorder`'s `console.error` hook, triggering infinite R10-to-R14 clip uploads. Mitigated by `#inInternalOp` re-entrancy isolation and `10000ms` clip flush cooldown per KTD7.
- **`jsdom@26` API gaps in automated verification:** `jsdom` lacks layout box metrics, `Element.prototype.animate`, `Worker`, `IntersectionObserver`, `ResizeObserver`, `CSS.escape`, `CSSKeyframesRule`, `CSSSupportsRule`, `document.adoptedStyleSheets`, and `HTMLCanvasElement.prototype.toDataURL`. Mitigated by runtime `typeof` / `try-catch` guards and numeric `CSSRule.type` discrimination across all browser boundaries, pure `<style>` injection, pure keyframe interpolation alongside WAAPI per KTD8, and deterministic typed mock seams in `src/tests/mocks/browser-apis.ts`.
- **Strict TypeScript + `radixxko-format` ESLint gate:** `tsconfig.typecheck.json` enforces `noUnusedLocals` and `noUnusedParameters` across both `src/` and `src/tests/`, while `eslint.config.js` enforces 4-space Allman braces, padded parens, aligned colons, zero keyword spacing on `if`/`for`/`while`/`catch`, mandatory blank lines before `if`/`for`/`while`/`return`, and no trailing commas. Every unit must satisfy the Verification Contract lint, typecheck, and build-and-test gates cleanly.

### Deferred Implementation Notes

- Exact CSS selector tokenizer split points for complex nested `:is()` / `:where()` / `:has()` pseudo-selectors containing `:hover` may be tuned during U2 implementation as long as standard compound, descendant, child, and comma-grouped `:hover` rules rewrite cleanly to `[data-replay-hover="true"]`.
- Exact visual styling of the Pause-to-Inspect HUD card and Flaw-Reel toolbar buttons in U7 remains flexible during implementation provided all R16, R18, and R19 metrics and controls are present and legible in both `fit` and `actual` modes.

---

## Implementation Units

### U1. Wire Format Schema, Constants, and Vitest Test Harness

- **Goal:** Establish the backward-compatible v1 recording, chunk, animation, flaw, and inspector TypeScript contracts, default threshold constants, Vitest v8 coverage configuration, and reusable typed browser API mocks.
- **Requirements:** Supports R1-R19 foundation and KTD1-KTD8 contracts.
- **Dependencies:** None.
- **Files:**
  - Modify `src/types.ts`
  - Modify `src/constants.ts`
  - Modify `vitest.config.ts`
  - Modify `package.json`
  - Create `src/tests/notes.md`
  - Create `src/tests/mocks/browser-apis.ts`
- **Approach:**
  1. Extend `src/types.ts` with pruned-ancestor and CSS-scoping fields on `VisualBox` per KTD1 and KTD2, `ReplayAnimationEvent` per KTD3, `ReplayFlawEvent` and `ReplayHoverEvent` per KTD2 and KTD6, chunk/clip metadata and sliced CSS dictionaries on `ReplayRecording`, plus v1 options on `ReplayRecorderOptions`, `ReplayPlayerOptions`, and `InspectorElementMetrics` per KTD4-KTD8.
  2. Extend `src/constants.ts` with `ANIMATION`, `FLAW`, and `HOVER` event constants, `REPLAY_FLAW_PRIORITY`, `INTERACTIVE_TAGS`, `INTERACTIVE_SELECTOR`, and default numeric constants for keyframe budgets, click-flaw thresholds, inline asset caps, and the `60000`-byte unload beacon limit.
  3. Update `package.json` description to reflect self-contained viewport visual session replay and designer critique rather than `translate3d` flat lists, and configure `coverage` (`provider: 'v8'`, `include: ['src/**/*.ts']`, `exclude: ['**/*.test.ts', 'src/tests/**', 'src/index.ts', 'src/types.ts']`) in `vitest.config.ts`.
  4. Initialize `src/tests/notes.md` with project-specific `Rules`, `Anti-Patterns`, and `Mocking Conventions` covering `jsdom` limitations, fake-timer teardown, `Blob` MIME prefix matching, and `radixxko-format` lint rules.
  5. Create `src/tests/mocks/browser-apis.ts` providing typed, zero-shared-state mock classes for `Worker` supporting instant handshake, delayed acks, and CSP `SecurityError` or `onerror` modes, alongside cross-origin `CSSStyleSheet` throwing `SecurityError` on `cssRules`, `IntersectionObserver`, `ResizeObserver`, and `fetch` / `navigator.sendBeacon` transport spies.
- **Patterns to follow:**
  - Colon-aligned multiline TypeScript types without member delimiters in `src/types.ts` and `as const` enums in `src/constants.ts`.
  - Sibling `../client/tests/notes.md` and `../timer/src/tests/notes.md` conventions for per-test mock isolation.
- **Test scenarios:**
  - Test expectation: none -- U1 defines compile-time types, constants, test configuration, and reusable test-double classes exercised directly by U2-U7 unit and integration suites.
- **Verification:** `tsconfig.typecheck.json` compiles all new types and mock classes cleanly with strict unused-symbol checks enabled, `eslint.config.js` passes with zero stylistic violations, and existing tests continue building and passing.

### U2. Pruned Ancestor Scanner, Sliced CSS Dictionary, and Asset/Privacy Normalizer

- **Goal:** Upgrade DOM scanning to emit pruned visual/interactive/clipping ancestor trees with untransformed parent-relative coordinates, character-accurate privacy masking, normalized assets with bounded opt-in inline snapshots, and scoped sliced CSS with cross-origin computed-style fallback.
- **Requirements:** Advances R1, R2, R3, R4, R5, R6 (Covers AE1, AE2); implements KTD1, KTD2, KTD5.
- **Dependencies:** U1.
- **Files:**
  - Modify `src/scanner.ts`
  - Create `src/styles.ts`
  - Create `src/tests/scanner.test.ts`
  - Create `src/tests/styles.test.ts`
- **Approach:**
  1. Build `StyleSheetSlicer` in `src/styles.ts` per KTD2 and R5: inspect `document.styleSheets` plus `document.adoptedStyleSheets` when defined, fingerprint sheets by rule count alongside first and last `cssText` entries, discriminate CSSOM rules via numeric `rule.type` values rather than `instanceof` globals missing in `jsdom`, collect `CSSStyleRule`, `@media` via `rule.conditionText || rule.media?.mediaText`, `@supports`, referenced `@keyframes`, matched `@font-face` declarations, and `:root`/`html`/`body` `--*` custom properties matched by captured elements, rewrite selectors to `[data-replay-stage="<uid>"]`, `[data-orig-id]`, and `[data-replay-hover="true"]`, normalize relative `url(...)` values across style and `@font-face` rules against `sheet.href || document.baseURI`, and flag elements reliant on CORS-blocked stylesheets so `scanner.ts` emits full `StyleRegistry` computed style records. Include a pure CSS identifier escaper so `jsdom` does not depend on `window.CSS.escape`.
  2. Upgrade `src/scanner.ts` retention logic per KTD1 so layout-only wrappers are pruned while elements with visual surfaces, direct text, replaced media, semantic interactivity, `:hover` selector participation from `StyleSheetSlicer`, non-visible `overflow`, `opacity < 1`, or active `transform` are retained with `parentId` set to their nearest retained ancestor.
  3. Compute untransformed box geometry in `src/scanner.ts` per KTD1: use `offsetWidth` and `offsetHeight` when positive, invert any active 2D/3D `computed.transform` translation/scale from `getBoundingClientRect()`, and express `(x, y)` relative to the retained `parentId` padding edge, or document/viewport origin for root and `fixed` boxes.
  4. Fix privacy masking in `src/scanner.ts` per KTD5 and export shared `shouldMaskElement` and 1:1 `maskText` helpers for live input events: scope `maskAllInputs` strictly to form and `[contenteditable]` controls, evaluate `data-replay-mask` and `maskSelector` via `element.closest(...)`, mask input values to exact `value.length`, and mask text nodes via `\S` to `•` replacement preserving whitespace word breaks.
  5. Implement asset normalization and opt-in inline snapshots in `src/scanner.ts` per KTD5: resolve `img`, `source`, and background URLs against `document.baseURI`, capture visible `selectedOptions[0]?.text` on `<select>`, record `w × h` placeholder dimensions on `<video>`, `<iframe>`, and `<canvas>`, and when `inlineSmallAssets` or `captureCanvas` is enabled, capture `toDataURL` snapshots throttled by `canvasThrottleMs` and capped at `maxInlineAssetBytes` inside `try/catch` blocks.
- **Execution note:** Implement new scanner and CSS slicer behaviors test-first using mocked layout rects and synthetic same-origin plus CORS-blocked `CSSStyleSheet` fixtures in `jsdom`.
- **Patterns to follow:**
  - `StyleRegistry` and inline-style rect fallback in `src/scanner.ts` (`getElementRect`).
  - Strict `radixxko-format` rules in `eslint.config.js`.
- **Test scenarios:**
  - **Covers AE1.** Scanning `div#box > div#wrap > div#test` alongside unstyled `<a id="card-hit" style="cursor: pointer">` with `a#card-hit:hover .label` omits `div#wrap`, retains `a#card-hit` as `parentId` of `.label`, records parent-padding-relative `x` and `y` on `div#test` and `.label`, and rewrites the hover rule to `[data-orig-id="card-hit"][data-replay-hover="true"] .label`.
  - **Covers AE2.** Scanning elements styled by both a same-origin stylesheet containing `:hover`, `@keyframes`, `@font-face` `src: url(../fonts/inter.woff2)`, `--brand` variables, and relative `url(../img/icon.png)` rules and a `MockCrossOriginStyleSheet` throwing `SecurityError` embeds the rewritten same-origin and `@font-face` rules with absolute URLs while populating `StyleRegistry` computed fallback styles for the cross-origin-styled element.
  - Element with active `transform: translateX(40px) translateY(-6px)` on the live page records its untransformed resting `(x, y, w, h)` so stage CSS `transform` application does not double-shift the box.
  - Unstyled wrapper with `overflow: hidden` or `opacity: 0.5` is retained as a clipping or group-opacity ancestor rather than pruned.
  - Enabling `maskAllInputs: true` masks `<input>`, `<textarea>`, `<select>`, and `[contenteditable="true"]` values 1:1 without masking `<h1>` or `<button>` labels, while `<div data-replay-mask><p>Jane Doe</p></div>` masks descendant text as `•••• •••` preserving the space and character count of strings longer than 16 characters.
  - Opt-in `captureCanvas: true` captures a `<canvas>` data URL when under `32768` bytes, throttles repeated captures within `1000ms`, and degrades cleanly to a sized placeholder without throwing when `toDataURL` throws `SecurityError` or exceeds `maxInlineAssetBytes`.
- **Verification:** `src/tests/scanner.test.ts` and `src/tests/styles.test.ts` pass with full branch coverage across pruning, coordinate inversion, CSS rewriting, CORS fallback, masking, and tainted-canvas fallback.

### U3. Zero-Closure Motion Compactor Kernel and CSP-Safe Inline Worker Bridge

- **Goal:** Synthesize continuous CSS transitions and 60fps script-driven visual or geometry mutations into single declarative animation events inside a zero-closure inline `Blob` worker, with automatic CSP main-thread fallback and synchronous unload tail truncation.
- **Requirements:** Advances R7, R8, R15 (Covers AE3, AE6); implements KTD3.
- **Dependencies:** U1.
- **Files:**
  - Create `src/compactor.ts`
  - Create `src/tests/compactor.test.ts`
- **Approach:**
  1. Author `createCompactorKernel()` in `src/compactor.ts` per KTD3 with zero external imports, zero module-level helper references, and zero `#private` class syntax inside the factory body so `createCompactorKernel.toString()` executes identically inside an isolated `Blob` `Worker` after `tsup` bundling across CJS, ESM, and IIFE outputs.
  2. Inside the kernel, track per-element continuous mutation trajectories across `opacity`, `transform`, `x`, `y`, `w`, `h`, `bg`, and `color`, apply Ramer-Douglas-Peucker simplification per KTD3, and emit a single `ReplayAnimationEvent` once a trajectory spans `>= 3` samples over `>= 80ms` and settles after `140ms` without a new sample, reverses direction, loses its target node, hits a chunk/clip boundary, or is truncated at `unloadTimestampMs`. Single-step discrete changes remain compact `ReplayPatchEvent` entries.
  3. Implement `CompactorWorkerClient` in `src/compactor.ts` per KTD3: assign monotonic `seq` numbers to outbound raw sample batches, retain unacknowledged batches in `#pendingBySeq`, spawn the `Blob` worker with a `150ms` `{ type: 'ready' }` handshake timer, delete `#pendingBySeq` entries only up to `ackSeq` on worker replies, and permanently switch to `requestIdleCallback` (or `setTimeout(..., 50)`) main-thread kernel execution if worker construction throws, `worker.onerror` fires, or the `150ms` handshake expires.
  4. Expose synchronous `drainPendingTail( truncateAtMs: number )` on `CompactorWorkerClient` so emergency unload (`R15`) immediately compacts all unacknowledged `#pendingBySeq` batches and truncates in-flight trajectories at `truncateAtMs` on the main thread without awaiting worker round-trips.
- **Technical design:** *(Directional guidance, not implementation specification)*
  ```text
  createCompactorKernel() -> {
    ingest(seq, rawSamplesAndPatches),
    settleUpTo(timestampMs) -> { ackSeq, compactedEvents },
    truncateAll(unloadTimestampMs) -> { ackSeq, compactedEvents }
  }
  Worker bootstrap string:
    "const kernel = (" + createCompactorKernel.toString() + ")();" +
    "self.postMessage({ type: 'ready' });" +
    "self.onmessage = (e) => { ... self.postMessage({ type: 'compacted', ackSeq, events }); };"
  ```
- **Patterns to follow:**
  - Monotonic sequence attribution pattern from `../mongodb-model/docs/solutions/architecture-patterns/batched-aggregator-observability-attribution.md` (delete exact acknowledged `seq` ranges rather than blind array clearing).
- **Test scenarios:**
  - **Covers AE3.** Feeding 300 `opacity` samples linearly stepping from `1` to `0` at 60fps over `5000ms` into the compactor produces a single `ReplayAnimationEvent` (`duration: 5000`, start keyframe `opacity: '1'`, end keyframe `opacity: '0'`) reducing event count by over 99%.
  - Non-linear 2D drag/motion trajectory with 120 intermediate points simplifies via Ramer-Douglas-Peucker to key inflection keyframes within `1.5px` spatial tolerance while preserving exact start and end timestamps.
  - Discrete single-frame button text or color toggle emits a normal `ReplayPatchEvent` without synthesizing a spurious animation.
  - Target element removed mid-transition immediately finalizes the active animation up to the removal timestamp before emitting the removal patch.
  - When `MockWorker` throws `SecurityError` synchronously, fires `onerror` asynchronously, or stays silent past `150ms` under simulated strict CSP, `CompactorWorkerClient` revokes the `blob:` URL, switches to idle main-thread compaction, and delivers all queued `seq` batches with zero dropped events.
  - **Covers AE6.** Calling `drainPendingTail( 1500 )` while `seq` batches for a `4000ms` slide transition from `0px` to `400px` are still unacknowledged in the worker synchronously returns the uncompacted delta tail plus a truncated `ReplayAnimationEvent` ending at `1500ms` (`150px` progress, `truncated: true`).
  - Evaluating the serialized worker bootstrap string in an isolated `Function` scope with no module globals succeeds without `ReferenceError`, proving `tsup`/`esbuild` helper safety.
- **Verification:** `src/tests/compactor.test.ts` passes across fake-timer settlement, RDP curve reduction, worker handshake, CSP fallback, isolated closure evaluation, and synchronous unload truncation.

### U4. Pure State Folder, Adaptive Activity-Volume Keyframer, and Rolling Ring-Buffer Anchor

- **Goal:** Provide a shared pure state-folding engine and activity-volume keyframe budget tracker that emits keyframes strictly on real UI churn, folds evicted ring-buffer history across zero-keyframe calm periods, and powers instant keyframe-indexed seeking.
- **Requirements:** Advances R9, R14, R17 (Covers AE4); implements KTD4.
- **Dependencies:** U1.
- **Files:**
  - Create `src/state-folder.ts`
  - Create `src/tests/state-folder.test.ts`
- **Approach:**
  1. Implement `AdaptiveKeyframer` in `src/state-folder.ts` per KTD4: accumulate `boxDeltas` from `upserts.length + moves.length + removals.length`, track distinct churned box IDs against active viewport box count for `viewportTurnoverRatio`, accumulate `activeMs` only across mutation intervals while ignoring idle gaps above `1000ms` and pointer/scroll-only events, enforce `minCooldownMs: 5000`, and signal when a fresh viewport keyframe is due.
  2. Implement `foldEventsToState( anchorSnapshot, events, targetTimeMs )` in `src/state-folder.ts` per KTD4: given a keyframe snapshot and ordered events, fold patches, geometry moves, inputs, scrolls, resizes, hover lineage, active `ReplayAnimationEvent` descriptors spanning `targetTimeMs`, and active error/flaw banners (`[ts, ts + 4000ms]`) into a deterministic `FoldedViewportState`.
  3. Implement `RollingRingBuffer` in `src/state-folder.ts` per KTD4: maintain a base `ReplaySnapshotEvent` plus post-anchor events; as `latestTimestamp - ringBufferMs` advances past older events—even during 90+ second calm periods with zero new keyframes—fold evicted pre-cutoff events into the base anchor snapshot, trim or preserve animations crossing `cutoff`, and export standalone clips with all timestamps rebased by `-cutoff` (`anchor.timestamp === 0`, `sessionOffsetMs: cutoff`) and unused `styles` / `cssRules` pruned.
  4. Build a binary-searched keyframe index helper `findNearestKeyframeIndex( events, targetTimeMs )` so `ReplayPlayer.seek()` resolves the nearest prior keyframe in `O(log K)` time.
- **Patterns to follow:**
  - Pure functional state transformation patterns in `src/scanner.ts`, avoiding DOM mutations inside `src/state-folder.ts` so the folder runs identically in recorder, worker, and player contexts.
- **Test scenarios:**
  - **Covers AE4.** Over 90 seconds of continuous pointer movements and scroll events with zero box mutations, `AdaptiveKeyframer` requests zero keyframes; when a drawer subsequently mutates 250 boxes (crossing `maxBoxDeltas: 240` or `70%` turnover after cooldown), it requests exactly one keyframe.
  - Rapid consecutive mutations within `minCooldownMs` (`5000ms`) do not trigger back-to-back keyframes until cooldown elapses.
  - Evicting a `30000ms` `RollingRingBuffer` at `t = 90000ms` when no keyframe occurred since `t = 0` folds all patches, input edits, and scroll offsets from `0..60000ms` into the rolling anchor, rebases the exported clip to `duration: 30000` (`events[0].timestamp === 0`, `sessionOffsetMs: 60000`), and prunes style IDs belonging exclusively to boxes removed before `60000ms`.
  - An `R7` animation spanning `58000ms..62000ms` across a `60000ms` ring-buffer cutoff remains intact and interpolated from its `60000ms` midpoint in the rebased clip.
  - `findNearestKeyframeIndex` and `foldEventsToState` reconstruct identical box maps, scroll coordinates, input values, and active animations when seeking forward to `t = 45000ms` and backward to `t = 12000ms` across multiple keyframes.
- **Verification:** `src/tests/state-folder.test.ts` passes with deterministic state parity across forward folding, backward keyframe seeking, zero-keyframe calm ring eviction, and timestamp rebasing.

### U5. Error Capture, Priority Click-Flaw Detector, and Dual-Path Zero-Infra Transport

- **Goal:** Detect synchronized runtime errors, grade repeated non-clickable clicks as high priority and single unresponsive control clicks as low priority without false alarms, and dispatch chunks or settled clips safely across live `fetch` and `60 KiB`-bounded unload beacon transport.
- **Requirements:** Advances R10, R11, R12, R13, R14, R15 (Covers F2, F3, AE5, AE6); implements KTD6, KTD7.
- **Dependencies:** U1, U4.
- **Files:**
  - Create `src/flaws.ts`
  - Create `src/transport.ts`
  - Create `src/tests/flaws.test.ts`
  - Create `src/tests/transport.test.ts`
- **Approach:**
  1. Implement `FlawDetector` in `src/flaws.ts` per KTD6: maintain per-target total and flaw click counters for R19 inspection and normalize R10 runtime errors across `onerror`, `unhandledrejection`, `console.error`, and `manual` sources. Evaluate clicks outside `INTERACTIVE_SELECTOR` across the sliding cluster window per KTD6 to emit high-priority R11 `ReplayFlawEvent` entries and update click counts on continued bursts. Schedule settlement checks on enabled semantic interactive controls per KTD6 to emit low-priority R12 `ReplayFlawEvent` entries when no UI, focus, scroll, or URL response occurs.
  2. Implement `ReplayTransport` in `src/transport.ts` per KTD7: support both `endpoint` HTTP POST and custom `onFlush` callbacks, wrap all outbound `fetch` calls and callbacks inside an `#inInternalOp` re-entrancy guard routing diagnostics exclusively via an optional `onTransportError` hook rather than patched `console.error` or unhandled rejections, and enforce the post-trigger coalescing settlement timer and clip flush cooldown per KTD6 and KTD7.
  3. Implement `flushOnUnload( mode, hasPendingHighPrioFlaw, buildPayload )` in `src/transport.ts` per KTD7: return immediately without uploading when `mode === 'ring-buffer'` and `hasPendingHighPrioFlaw === false`; otherwise serialize payload, measure UTF-8 byte length via `TextEncoder`, progressively shed optional inline data-URLs, oversized `<svg>` bodies, and oldest pre-flaw ring-buffer events beyond `5000ms` pre-roll when over `60000` bytes, and dispatch directly via `fetch` with `keepalive: true` whenever non-empty custom `headers` are configured, otherwise via `navigator.sendBeacon` JSON `Blob` falling back to `fetch` with `keepalive: true` when `sendBeacon` is unavailable or returns `false`.
- **Patterns to follow:**
  - Zero-dependency `fetch` JSON POST pattern in `../monitor/src/monitor.ts`, hardened with the `#inInternalOp` recursion barrier from Phase 1 learnings.
  - `Blob` MIME prefix assertions (`blob.type.startsWith('application/json')`) from `../client/tests/notes.md`.
- **Test scenarios:**
  - **Covers AE5.** Clicking an enabled `<button>` once with zero DOM, focus, scroll, or URL change within `600ms` emits a low-priority R12 `dead-control` flaw without triggering ring-buffer transport; clicking a non-clickable `span.pricing-badge` 4 times within `1200ms` inside `12px` radius emits a high-priority R11 `repeated-non-clickable` flaw, opens the `1000ms` settlement window, and flushes one clip containing both the R11 and earlier R12 flaw events.
  - Triple-clicking a `<p>` paragraph that results in non-empty `window.getSelection()` text does not emit a false R11 flaw.
  - Clicking `<button disabled>`, `<a href="https://example.com" target="_blank">`, `<a href="mailto:help@example.com">`, or `<select>` does not emit a false R12 dead-click flaw.
  - Overlapping rage-click at `t = 1000ms` followed by an uncaught error at `t = 1300ms` coalesces into a single clip upload after settlement, and subsequent errors within `10000ms` respect `flushCooldownMs`.
  - Simulated HTTP 500 or network rejection from `fetch` while `captureConsoleError: true` is active does not re-enter error capture or trigger recursive uploads.
  - **Covers F2 / F3.** Unload dispatch in `ring-buffer` mode uploads nothing when no high-priority flaw is pending, immediately flushes a pending-settlement high-priority clip when tab close occurs `200ms` after an R11 flaw, routes directly through `fetch` with `keepalive: true` when custom auth `headers` are configured so headers are not stripped by `sendBeacon`, and sheds an oversized `48 KiB` inline canvas data URL to a sized placeholder so a `75 KiB` clip drops below `60000` bytes and succeeds via `navigator.sendBeacon`.
- **Verification:** `src/tests/flaws.test.ts` and `src/tests/transport.test.ts` pass across fake-timer cadence windows, false-positive exclusions, transport recursion safety, settlement coalescing, and `60 KiB` unload shedding.

### U6. Recorder Orchestration Across Continuous Chunks, Ring-Buffer Clips, and Unload Lifecycle

- **Goal:** Wire pruned ancestor scanning, dynamic CSS slicing, off-thread motion compaction, adaptive keyframing, rolling ring-buffer folding, priority flaw detection, and unload-safe transport into `ReplayRecorder`.
- **Requirements:** Advances R1-R15 (Covers F1, F2, F3, AE1-AE6); implements KTD1-KTD7.
- **Dependencies:** U2, U3, U4, U5.
- **Files:**
  - Modify `src/recorder.ts`
  - Create `src/tests/recorder.test.ts`
- **Approach:**
  1. Refactor `ReplayRecorder` in `src/recorder.ts` to coordinate `StyleSheetSlicer` and pruned ancestor `scanViewport` from U2, `CompactorWorkerClient` from U3, `AdaptiveKeyframer` and `RollingRingBuffer` from U4, and `FlawDetector` plus `ReplayTransport` from U5 while routing `#handleInput` across `input`, `textarea`, `select`, and `[contenteditable]` targets through U2's shared ancestor-aware `shouldMaskElement` and 1:1 `maskText` helpers, preserving existing `start()`, `stop()`, `clear()`, `takeSnapshot()`, `flushDiff()`, `recordError()`, `getStats()`, and `exportRecording()` methods, and adding `flushClip()` and `flushChunk()`.
  2. Observe both `#root` and `document.head` via `MutationObserver` and re-check `StyleSheetSlicer` fingerprints on each scan pass so dynamically injected `<style>` tags and `CSSStyleSheet.insertRule()` CSS-in-JS mutations invalidate cached sheets and attach incremental CSS rule deltas to the current chunk or rolling buffer per KTD2.
  3. Record deterministic `ReplayHoverEvent` hover-ancestor chains (`hoveredIds`) on pointer target transitions so `ReplayPlayer` drives `[data-replay-hover="true"]` without live mouse interference per KTD2, and notify `FlawDetector` whenever visual patches, scroll, focus, or history/URL transitions occur so R11/R12 response checks cancel cleanly.
  4. Route `mode: 'continuous'` to flush self-contained keyframe-anchored chunks whenever `AdaptiveKeyframer` emits a new keyframe or `chunkIntervalMs` elapses with pending events, and route `mode: 'ring-buffer'` (the default when `endpoint` or `onFlush` is paired with `ringBufferMs`) to maintain `RollingRingBuffer` and trigger settled clip flushes on R10, R11, or manual triggers.
  5. Attach `pagehide` and `visibilitychange` listeners per KTD3 and KTD7: when transitioning to `hidden` or `pagehide`, invoke `CompactorWorkerClient.drainPendingTail( now )` and `ReplayTransport.flushOnUnload(...)`, advancing the continuous-mode flushed watermark without disconnecting observers so returning to `visible` resumes cleanly with zero duplicate events; disconnect all observers, workers, timers, and patched `console.error` cleanly on `stop()`.
- **Patterns to follow:**
  - Private `#field` / `#boundOn*` listener lifecycle in `src/recorder.ts`.
  - `afterEach` cleanup of `recorder.stop()`, `vi.useRealTimers()`, and `vi.restoreAllMocks()` per `src/tests/notes.md`.
- **Test scenarios:**
  - **Covers F1 / AE1 / AE2 / AE4.** Full recording lifecycle in `continuous` mode captures initial pruned snapshot + sliced CSS, masks live `ReplayInputEvent` typing inside an ancestor `<form data-replay-mask>` container 1:1, streams zero keyframes across 90s of calm pointer movement, emits a new keyframe-anchored chunk when heavy UI box mutations exceed `keyframeBudget`, and picks up newly injected `<style>` and `insertRule` rules when a lazy modal mounts.
  - **Covers F2 / AE5.** Full recording lifecycle in `ring-buffer` mode retains a `30s` rolling window across a `90s` visit, records an R12 dead-button pin without uploading, then auto-flushes a rebased `t = 0` self-contained clip containing both pins `1000ms` after a 4-click burst on a non-clickable badge.
  - **Covers F3 / AE6.** Dispatching `pagehide` `1500ms` into an active `4000ms` transition while `MockWorker` holds unacknowledged batches synchronously truncates the animation to `1500ms` and sends the complete tail via `sendBeacon`.
  - Switching `document.visibilityState` to `'hidden'` and back to `'visible'` flushes pending continuous events once on hide and continues recording subsequent mutations on return without duplicating pre-hide events.
  - Calling `recorder.stop()` restores original `console.error`, terminates the `Blob` worker, revokes object URLs, and detaches all `window` and observer listeners.
- **Verification:** `src/tests/recorder.test.ts` passes end-to-end across continuous chunking, rolling ring-buffer flaw clips, dynamic `<head>` styles, tab hide/return resumption, abrupt `pagehide` truncation, and leak-free teardown.

### U7. Designer Critique Player, Fast Keyframe Scrubbing, Flaw-Reel, Pause-to-Inspect HUD, and Demo Upgrade

- **Goal:** Upgrade `ReplayPlayer` with `left`/`top` pruned-ancestor reconciliation, scoped `<style>` rendering, client-side multi-chunk ingestion, fast forward/reverse keyframe scrubbing with deterministic mid-animation interpolation, Flaw-Reel navigation, an unscaled 1:1 Pause-to-Inspect designer overlay, and an updated interactive demo playground.
- **Requirements:** Advances R3, R5, R13, R16, R17, R18, R19 (Covers F4, AE1, AE2, AE3, AE4, AE5); implements KTD1, KTD2, KTD4, KTD5, KTD8.
- **Dependencies:** U1, U4, U6.
- **Files:**
  - Create `src/inspector.ts`
  - Modify `src/player.ts`
  - Modify `src/index.ts`
  - Create `src/tests/player.test.ts`
  - Modify `src/tests/replay.test.ts`
  - Modify `examples/index.html`
- **Approach:**
  1. Upgrade `ReplayPlayer` stage mounting in `src/player.ts` per KTD1, KTD2, and KTD5: assign a unique `data-replay-stage="<uid>"` attribute on `#viewportEl`, mount a scoped `<style>` element combining `rootVars`, `keyframesCss`, and `cssRules`, mount retained boxes inside their `parentId` DOM element or `#docCanvasEl` / `#fixedCanvasEl` for roots using `left: ${box.x}px; top: ${box.y}px; width: ${box.w}px; height: ${box.h}px` with `transform` left untouched, apply `[data-orig-id]` and `classNames`, drive `[data-replay-hover="true"]` strictly from folded `hoveredIds`, and swap broken `<img>` `onerror` targets or placeholder media boxes to clean dimension-preserving wireframe badges (`w × h`).
  2. Support multi-chunk ingestion in `src/player.ts` per KTD8: accept `ReplayRecording | ReplayRecording[]` in `createPlayer` and `loadRecording` and add `appendChunk( chunk )`, merging `styles`, `cssRules`, `keyframesCss`, and `rootVars` dictionaries while ordering chunk events by session offset.
  3. Replace `#resetStage()` teardown in `seek()` with `StateFolder` keyframe-indexed reconciliation per KTD4 and KTD8: fold state in memory from `findNearestKeyframeIndex( events, targetTimeMs )` and diff mounted `#boxElements` in place by updating changed attributes and coordinates, reparenting only when `parentId` or `fixed` changes, removing unmounted IDs, and clearing expired error banners. Support negative and fractional playback speeds from `-2x` to `8x`, freeze CSS `@keyframes` via `animation-play-state: paused` and negative `animation-delay` offsets while paused or scrubbing, and apply exact mid-animation styles from a pure TypeScript keyframe interpolator covering `opacity`, `transform` translate/scale, `width`, `height`, `left`, `top`, `backgroundColor`, and `color` paired with progressive WAAPI `el.animate()` sync when available.
  4. Add Flaw-Reel / Skip-Idle mode and priority-coded timeline pins in `src/player.ts` per KTD8: render distinct pin markers for red R10 errors, amber R11 high-priority non-clickable frustration clicks, and cyan R12 low-priority dead control clicks, alongside a `Flaw-Reel` toggle and `Prev Flaw` / `Next Flaw` controls that play merged `[max(0, pin.ts - 2000), min(duration, pin.ts + 1500)]` context windows and skip idle gaps automatically.
  5. Build `DesignerInspector` in `src/inspector.ts` per KTD8: mount `#inspectorOverlayEl` as an unscaled sibling inside `#stageWrapEl` above `#viewportEl`. When paused or in `inspectMode`, hit-test pointer hover and selection against folded box bounds in stage coordinates and project selection outlines plus top, right, bottom, and left neighbor-distance guides onto the unscaled HUD so labels stay crisp even at `0.25x` `fit` zoom. Display 1:1 recorded `w × h` and `(x, y)`, typography (`fontFamily`, `fontSize`, `fontWeight`, `lineHeight`), foreground/background/border colors, resting versus hover style diffs, and recorded total plus R11/R12 flaw click counts without mutating stage `[data-replay-hover]`.
  6. Export all new public classes, helpers, constants, and types in `src/index.ts`, update `src/tests/replay.test.ts` to assert `left: 20px; top: 80px` positioning with `style.transform === ''` instead of `translate3d(20px, 80px, 0)`, and upgrade `examples/index.html` to showcase a misleading non-clickable pricing status badge for R11, an unresponsive action button for R12, a 5-second fade scrubber demo for AE3, a `Continuous` versus `Ring-Buffer Clip` mode toggle, `Flaw-Reel` controls, and `Pause-to-Inspect` overlay instructions.
- **Patterns to follow:**
  - Existing `fit`, `actual` 1:1, and `fullscreen` viewport scaling architecture in `src/player.ts` (`#updateScale`).
  - Barrel export layout in `src/index.ts`.
- **Test scenarios:**
  - **Covers AE1.** Replaying the recorded `div#box > div#wrap > div#test` and `a#card-hit > .label` fixture mounts `div#test` inside `div#box` via `left`/`top` with `style.transform === ''`, omits `div#wrap`, and toggles `[data-replay-hover="true"]` on `a[data-orig-id="card-hit"]` when scrubbing across the recorded hover timestamp without reacting to unrecorded mouseover events on the paused stage.
  - **Covers AE2.** Replaying a recording after removing all host `<style>` tags from `document.head` renders sliced CSS rules and computed fallback styles intact, and triggering `error` on a stage `<img>` swaps it to a dimension-preserving wireframe placeholder preserving exact `width` and `height`.
  - **Covers AE3.** Seeking a paused player to `2500ms` inside a `5000ms` `opacity: 1 -> 0` `ReplayAnimationEvent` sets the stage element's inline `opacity` to `'0.5'` in `jsdom`, and playing in reverse (`speed: -1`) steps `currentTime` and interpolated `opacity` smoothly backward toward `'1'`.
  - **Covers AE4.** Scrubbing backward and forward across a multi-keyframe drawer recording preserves unchanged DOM element references (`prevButtonEl === nextButtonEl`) without blanking `#docCanvasEl` or leaving stale `#errorBannerEl` banners visible before an error's timestamp.
  - Loading an array of 3 sequential continuous chunks `[chunk0, chunk1, chunk2]` plus calling `player.appendChunk( emergencyTailChunk )` merges style dictionaries and plays seamlessly from `0` through the emergency unload tail.
  - **Covers F4 / AE5.** Enabling `Flaw-Reel` mode on a recording with idle gaps at `0..15s`, an R12 pin at `18s`, and an R11 pin at `42s` jumps playback directly to `16s` (`18s - 2s` pre-roll), then skips `19.5s..40s` directly to `40s`, while `nextFlaw()` and `prevFlaw()` step cleanly between pins.
  - **Covers F4.** Pausing playback in `fit` mode (`scale < 0.5`) and selecting a stage element in `DesignerInspector` renders crisp unscaled HUD badges reporting exact 1:1 recorded `w × h`, pixel spacing guides to its container/neighbor, font and color values, resting-versus-hover style diff, and `4 clicks (1 high-priority flaw)` without altering stage box coordinates.
- **Verification:** `src/tests/player.test.ts` and updated `src/tests/replay.test.ts` pass completely, CJS, ESM, IIFE, and `.d.ts` bundle outputs build cleanly without warnings, and `examples/index.html` exercises all v1 recorder and designer critique capabilities against `dist/index.global.js`.

---

## Verification Contract

| Gate | Command | Scope | Pass Criterion |
|---|---|---|---|
| Formatting & Lint | `npm run lint` | `src/**/*.ts` including `src/tests/**/*.ts` | Zero ESLint errors under strict `radixxko-format` stylistic rules |
| Strict Typecheck | `npm run typecheck` | `tsconfig.typecheck.json` covering `src/` and `src/tests/` | Zero TypeScript errors with `strict`, `noUnusedLocals`, `noUnusedParameters`, and `noImplicitReturns` |
| Bundle Build & Unit/Integration Suite | `npm test` | `tsup` bundle outputs (`dist/index.{js,cjs,global.js,d.ts,d.cts}`) plus `vitest run` across `src/tests/*.test.ts` | Clean CJS, ESM, IIFE, and `.d.ts` build plus 100% passing test suites across U2-U7 and AE1-AE6 |
| Branch Coverage Audit | `npm run coverage` | `@vitest/coverage-v8` across `src/**/*.ts` (excluding `index.ts`, `types.ts`, `src/tests/**`) | High statement and branch coverage across scanner, styles, compactor, state-folder, flaws, transport, recorder, player, and inspector, including CSP/CORS/beacon fallback branches |

---

## Definition of Done

- All 7 Implementation Units U1-U7 are implemented in dependency order with every Product Requirement R1-R19, Key Flow F1-F4, and Acceptance Example AE1-AE6 satisfied and covered by automated tests in `src/tests/`.
- `@webergency-utils/replay` retains zero runtime `dependencies` in `package.json` and builds clean `cjs`, `esm`, `iife` (`window.WebergencyReplay`), and TypeScript declaration artifacts in `dist/`.
- Inline `Blob` worker compaction (`createCompactorKernel`) executes without hoisted-helper `ReferenceError` when loaded from built bundle output and falls back cleanly when `Worker` or `blob:` URLs are blocked by CSP.
- `npm run lint`, `npm run typecheck`, `npm test`, and `npm run coverage` all exit `0` with no skipped or flaky tests and `src/tests/notes.md` up to date.
- All prototype dead-end code (`translate3d` box positioning, `16`-character mask truncation, snapshot-blocked ring-buffer pruning, full-teardown `innerHTML = ''` seeking, and any temporary scratch scaffolding) is removed from the diff.
