---
title: Lookahead Approximate Video Replay - Plan
type: feat
date: 2026-11-01
topic: lookahead-approximate-video-replay
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: ce-brainstorm
execution: code
---

# Lookahead Approximate Video Replay - Plan

## Goal Capsule

- **Objective:** UX designers, QA engineers, and support agents can watch high-resemblance, uninspectable session videos with timeline pins to diagnose user friction and bugs without recording slowing down the end user's live browser experience.
- **Means:** Replace live synchronous DOM/CSS inspection reads with dirty-element journaling, interaction micro-checkpoints, budgeted idle slices, and lookahead motion approximation (`KTD1`–`KTD8`).
- **Authority Hierarchy:** Product Contract `R1`–`R12` govern product behavior; Planning Contract `KTD1`–`KTD8` govern implementation mechanism within cited `R` constraints; Implementation Units `U1`–`U7` execute unit-local changes without overriding either.
- **Product Contract Preservation:** Product Contract unchanged — all `R1`–`R12`, `A1`–`A2`, `F1`–`F3`, and `AE1`–`AE5` are preserved in place, and planning-deferred questions are resolved in `KTD1`–`KTD8`.
- **Stop Conditions:** Halt if runtime `dependencies` in `package.json` become non-zero, if `createRecorder` tree-shaking pulls in decoder/player code, if full or recorder-only `min+gzip` bundle caps regress, or if synchronous layout or computed-style calls remain inside live observer, transition, animation, or unload callbacks.
- **Execution Profile & Tail Ownership:** `execution: code`. Execute `U1` through `U7` in dependency order, running a fresh package build before bundle and worker-isolation tests against `dist/`. Caller owns git commit, branch push, and PR creation.

---

## Product Contract

### Summary

Transform `@webergency-utils/replay` into a low-overhead, uninspectable session video recorder and player with click, input, error, and UX-flaw timeline pins across continuous and ring-buffer modes. Live browser callbacks journal dirty elements and lightweight interaction checkpoints without synchronous layout reads, while budgeted idle slices and a multi-second lookahead window convert buffered activity into approximate loops, simplified trajectories, or clean keyframes before emission.

### Problem Frame

UX designers, QA engineers, and customer support agents use session recordings to watch what happened on screen, see where clicks, inputs, hovers, and errors occurred, and spot user frustration. They do not inspect live DOM attributes, class lists, or sliced CSS rules inside the replay stage.

Today, the recorder pays steep main-thread and payload costs to support DOM/CSS inspection and synchronous motion tracking. Live mutation callbacks scan added subtrees and force `getComputedStyle` and `getBoundingClientRect` reads on `style` and `class` mutations; `transitionrun` and `transitionstart` listeners read layout synchronously mid-frame; and viewport scans parse document stylesheets and run selector matching across candidate DOM trees to slice CSS and `:hover` rules. Carrying passive element selectors, original DOM IDs, class names, sliced stylesheet tables, and the `DesignerInspector` HUD also inflates wire payloads and player bundle size without helping video viewers do their job.

### Key Decisions

- **Remove DOM/CSS inspection and passive element selectors, IDs, and class names** (session-settled: user-directed — chosen over retaining `DesignerInspector` and passive element selectors, IDs, and class names: playback is strictly uninspectable visual video for UX, QA, and support, capturing target labels lazily on click or input events at most). Governs R9, R10, R12.
- **Retain compact positional wire framing with browser-native stream compression and zero runtime dependencies** (session-settled: user-approved — chosen over verbose object JSON or external compression libraries: preserves minimal wire payload and bundle footprint with zero runtime dependencies). Governs R9, R12.
- **Multi-second lookahead buffering over realtime emission** — delaying stream output by several seconds lets the recorder evaluate an element's buffered history off the hot path before committing to a loop, trajectory, patch, or keyframe. Governs R1, R5, R6.
- **High visual resemblance with lazy interaction styling over full-page stylesheet slicing** — keeping 28-property computed styles, inline SVGs, and lazy hover/focus computed styles preserves visual fidelity for UX review while retiring stylesheet AST sweeps. Governs R3, R4, R10.
- **Keep continuous and ring-buffer modes with lightweight timeline scrubber pins** — UX, QA, and support still jump straight to clicks, inputs, errors, rage-clicks, and dead-controls on the video timeline without DOM inspection chrome. Governs R7, R9, R11.
- **Bounded unload flush over unbudgeted final DOM scan** — sudden tab closes drain queued interaction and error pins plus the latest settled visual state within unload limits rather than stalling page exit. Governs R8.
- **Clean removal of pre-release inspect surfaces and schemas** — deletes public inspect-mode options, exports, and pre-release inspectable box fields outright instead of maintaining deprecated shims. Governs R9, R10, R12.

### Actors

- A1. **End-user browser session** — host web application executing live user interactions, animations, and route changes while `@webergency-utils/replay` records in the background.
- A2. **Replay viewer** — UX designer, QA engineer, or support agent watching the recorded video and scrubbing timeline pins to understand user behavior or reproduce an issue.

### Requirements

**Live Hot-Path & Dirty Journaling**

- R1. Live DOM mutation, transition, animation, pointer, and scroll callbacks must record only lightweight dirty-element markers and event coordinates without running synchronous computed-style or layout-geometry reads on the live hot path.
- R2. User interaction boundaries — clicks, form inputs, focus shifts, route changes, and runtime errors — must schedule a bounded micro-checkpoint so short-lived UI states like dropdown menus, modals, and validation toasts are captured before dismissal.
- R3. Hover and focus visual changes must be captured lazily for the interacted element chain via computed styles rather than parsing document stylesheets or pre-matching passive DOM nodes.

**Budgeted Reads & Lookahead Window Approximation**

- R4. Dirty-element visual capture must execute in budgeted idle or frame-spare slices that preserve the 28-property computed visual style set and sanitized inline SVGs while enforcing configured privacy masking rules.
- R5. Before emitting continuous chunks or folding ring-buffer history, a multi-second lookahead window must aggregate buffered observations and classify element activity into repeating loops for cyclic motion like spinners, simplified trajectories for multi-step movement like drags and slides, folded state patches, or a keyframe reset under heavy subtree churn.
- R6. Approximated motion does not require sub-frame easing parity with the host page, provided resting endpoints, duration window, and recognizable motion character are preserved.

**Capture Modes, Timeline Diagnostics & Unload**

- R7. The recorder must support both continuous chunked recording and rolling ring-buffer clip capture triggered by runtime errors, UX flaws, or manual flush calls.
- R8. When a page hides or unloads mid-window, the recorder must flush all queued interaction, error, and UX-flaw events alongside the latest settled visual state within unload byte and time caps rather than forcing an unbudgeted DOM scan.
- R9. Recorded boxes and wire frames must omit passive element selectors, original DOM IDs, class names, and sliced stylesheet rule tables, capturing target path labels lazily only on click, input, or UX-flaw events when those events occur.

**Uninspectable Video Playback & Package Surface**

- R10. The player must render recordings as an uninspectable visual video stage driven by computed style identifiers, lazy hover/focus style identifiers, box geometry, sanitized vector/media content, and approximated motion tracks.
- R11. The player controls bar must retain timeline scrubber pins and navigation for clicks, inputs, runtime errors, rage-clicks, and dead-controls, falling back to generic target labels whenever optional event-time target labels are absent.
- R12. Public DOM/CSS inspection classes and types, player inspect-mode options and toolbar controls, passive selector-builder exports, backward decoding for pre-release inspectable box schemas, and runtime package dependencies must remain absent from `@webergency-utils/replay`.

### Key Flows

```mermaid
flowchart TB
  Live["Live DOM & Input Callbacks (R1)"] --> Journal["Dirty-Element Journal & Pointer/Scroll Log"]
  Interact["Click / Input / Focus / Route / Error (R2, R3)"] --> Micro["Bounded Interaction Micro-Checkpoint"]
  Journal --> Slices["Budgeted Idle Read Slices (R4)"]
  Micro --> Slices
  Slices --> Window["Multi-Second Lookahead Window Director (R5, R6)"]
  Window -->|"Cyclic motion"| Loop["Declarative Loop Track"]
  Window -->|"Multi-step movement"| Curve["Simplified Trajectory Track"]
  Window -->|"High subtree churn"| Keyframe["Clean Keyframe Reset"]
  Window -->|"Discrete UI delta"| Patch["Folded State Patch"]
  Loop --> Emit["Compact Compressed Frame / Ring Buffer (R7, R9)"]
  Curve --> Emit
  Keyframe --> Emit
  Patch --> Emit
  Unload["Page Hide / Tab Close Mid-Window (R8)"] --> FastFlush["Flush Queued Events + Latest Settled Visual State"]
```

- F1. **Live activity journaling and lookahead window emission**
  - **Trigger:** A1 interacts with the host page while animations, DOM mutations, and pointer/scroll events occur.
  - **Actors:** A1
  - **Steps:** Live listeners append dirty-element references and pointer/scroll samples without reading layout. Budgeted idle slices sample dirty elements' computed visual styles and geometry. When the multi-second lookahead window closes, the director classifies buffered element histories into loops, simplified trajectories, folded patches, or a keyframe reset and dispatches the compressed frame.
  - **Outcome:** Smooth live frame times on A1's device and compact approximated video frames delivered to continuous transport or folded into the rolling ring buffer.
  - **Covers:** R1, R4, R5, R6, R7, R9

- F2. **Fleeting transient UI and lazy hover/focus capture**
  - **Trigger:** A1 hovers a button, opens a dropdown menu, and clicks an item that closes the menu within a few hundred milliseconds.
  - **Actors:** A1, A2
  - **Steps:** Entering or focusing the control schedules a lazy computed-style read for the interacted chain. The click boundary runs a bounded micro-checkpoint capturing the open menu state and lazy click target label before dismissal. Subsequent idle slices record the closed state.
  - **Outcome:** A2 sees the button hover feedback, the open dropdown menu, the click ripple, and menu closure in sequence without missed intermediate context.
  - **Covers:** R2, R3, R4, R9, R10, R11

- F3. **Abrupt tab close mid-lookahead window**
  - **Trigger:** A1 triggers an error or clicks a broken control and closes the browser tab before the active lookahead window settles.
  - **Actors:** A1, A2
  - **Steps:** `pagehide` or `visibilitychange` halts further DOM scanning, packages the latest settled visual state together with all buffered click, input, scroll, error, and UX-flaw events under unload byte limits, and dispatches via beacon/keepalive transport.
  - **Outcome:** Unload completes without blocking page teardown, and A2 still sees the visual state leading into exit plus every trailing interaction and error pin.
  - **Covers:** R7, R8, R11

### Acceptance Examples

- AE1. **Cyclic spinner and drag trajectory inside one lookahead window**
  - **Covers:** R1, R5, R6, R10
  - **Given:** Recording is active on a page showing a loading spinner rotating continuously for 3 seconds while A1 drags a card across the viewport.
  - **When:** The multi-second lookahead window closes and compacts buffered samples.
  - **Then:** Live mutation and pointer callbacks perform zero synchronous `getComputedStyle` or `getBoundingClientRect` calls, the spinner emits as one repeating loop definition rather than per-frame style patches, and the dragged card replays along a simplified continuous trajectory between its start and drop positions.

- AE2. **Sub-second dropdown open and click-to-close**
  - **Covers:** R2, R4, R10
  - **Given:** A1 clicks a trigger that mounts a dropdown menu and clicks a menu option 300ms later, immediately unmounting the menu before the multi-second window timer expires.
  - **When:** The interaction micro-checkpoints and lookahead window are replayed by A2.
  - **Then:** The video displays the mounted dropdown menu before the second click ripple lands and removes the menu afterward, rather than showing a cursor clicking empty space.

- AE3. **Hover visual feedback without preserved class names or stylesheet slicing**
  - **Covers:** R3, R9, R10
  - **Given:** A button styled via utility classes changes background color on `:hover`.
  - **When:** A1 moves the pointer over the button and out again.
  - **Then:** No `classNames`, `origId`, `selector`, or sliced stylesheet rules appear in the recorded box payload, yet A2 sees the hovered background color appear and clear during playback via computed hover style state.

- AE4. **Abrupt unload with pending dirty mutations**
  - **Covers:** R8, R11
  - **Given:** Multiple non-critical DOM nodes were marked dirty 100ms ago and have not yet been sampled by an idle slice when A1 closes the tab immediately after a runtime error.
  - **When:** Unload flushing runs on `pagehide`.
  - **Then:** The recorder dispatches within the unload byte cap using the latest settled visual state plus the queued runtime error and trailing pointer/click events without scanning the un-sampled dirty DOM nodes.

- AE5. **Uninspectable player stage with timeline flaw and error pins**
  - **Covers:** R9, R10, R11, R12
  - **Given:** A recording containing a rage-click UX flaw, a masked text input change, and a runtime error is loaded into `ReplayPlayer`.
  - **When:** A2 plays the video and clicks timeline scrubber pins.
  - **Then:** No `Inspect` toggle or element-metrics overlay exists in the player UI or package exports, stage DOM nodes expose no original selectors, IDs, or class lists, and clicking each scrubber pin seeks directly to the flaw or error moment with readable fallback or lazy event labels.

### Success Criteria

- Automated instrumentation confirms live observer and animation callbacks in `src/recorder.ts` trigger zero synchronous layout or computed-style reads during active user interaction, per R1 and R3.
- Utility-class-heavy pages such as Tailwind or Radix layouts achieve material snapshot wire-byte reduction against the inspectable `v: 2` baseline by retiring passive selectors, IDs, class lists, and sliced CSS rule tables, per R9.
- Deleting `src/inspector.ts`, retiring stylesheet rule slicing in `src/styles.ts`, and removing passive selector generation measurably reduces the minified+gzipped full and player bundle sizes while preserving zero runtime dependencies in `package.json`, per R12.
- `ce-plan` can specify dirty-journal structures, idle slice budgets, lookahead loop and trajectory heuristics, and updated wire tuple layouts without inventing product scope or viewer behavior.

### Scope Boundaries

- **No realtime sub-second spectator streaming:** Multi-second lookahead buffering latency is intentional, and live co-browsing is out of scope.
- **No pixel or bitmap video encoding:** Recordings remain styled layout boxes, text, sanitized SVGs, and motion tracks rather than canvas screenshots or WebCodecs MP4/WebM streams.
- **No sub-frame easing curve parity:** Motion fidelity stops at the recognizable character and endpoint bar defined in R6.
- **No legacy inspectable playback or deprecated inspect shims:** Pre-release inspectable frame compatibility and deprecated inspect APIs are excluded, per R9 and R12.

#### Deferred to Follow-Up Work

- **Canvas 2D and WebGL command-stream capture:** `<canvas>` elements continue using their existing placeholder and safe snapshot fallback rather than recording draw commands.
- **Cross-reload dictionary persistence:** `SessionDictionaryState` stays scoped to a single recorder session epoch rather than persisting across full browser page reloads.

### Dependencies / Assumptions

- Target browsers provide `MutationObserver` and `IntersectionObserver`. Where `CompressionStream`, inline `Blob` `Worker`, or `requestIdleCallback` are unavailable or blocked by CSP, the package falls back to uncompressed JSON transport, main-thread budgeted slices, and timer slices respectively.
- Because `@webergency-utils/replay` is pre-release on its feature branch, compact wire tuple slots and public TypeScript exports can remove inspect-only fields cleanly without migration shims.

### Sources / Research

- Prior implementation plans: `docs/plans/2026-10-29-2213-feat-designer-visual-session-replay-plan.md`, `docs/plans/2026-10-31-0108-feat-compact-replay-wire-protocol-plan.md`
- Current live hot-path observers and synchronous reads: `src/recorder.ts` (`#handleRootMutations`, `#recordStyleMutationSample`, `#extractElementFullMotionProps`, `#handleTransitionStart`, `#handleUnloadFlush`)
- Stylesheet AST slicing and hover candidate sweeps to retire: `StyleSheetSlicer` in `src/styles.ts`, plus `scanViewport` and `buildVisualBox` in `src/scanner.ts`
- Existing worker trajectory compactor, adaptive keyframer, ring buffer, and unload transport to extend: `src/compactor.ts`, `src/state-folder.ts`, `src/transport.ts`
- Existing computed-style stage rendering, optional flaw/click selector fallbacks, and inspector coupling: `src/player.ts`, `src/flaws.ts`, `src/inspector.ts`, `src/codec.ts`, `src/index.ts`, `src/tests/notes.md`

---

## Planning Contract

### Key Technical Decisions

- KTD1. **De-inspected stage and slimmed style utilities** (session-settled: user-directed — chosen over retaining `DesignerInspector` and passive element selectors, IDs, and class names: playback is strictly uninspectable visual video for UX, QA, and support, capturing target labels lazily on click or input events at most). Relocate `computeBoxStageRect` and `isBoxVisibleInViewport` without `cssRules` opacity-rule checks into `src/player.ts` before deleting `src/inspector.ts`. Strip `StyleSheetSlicer` from `src/styles.ts` while retaining `measureUtf8Bytes`, `resolveAssetUrl`, `rewriteCssUrls`, `safeMatches`, and `safeClosest`, and keep `buildShortSelector` internal-only for lazy event labels resolved via the nearest interactive ancestor. Advances R9, R10, R12.
- KTD2. **Protocol `v: 3` 9-slot box tuples and confirmed-dictionary gzip framing** (session-settled: user-approved — chosen over verbose object JSON, external compression libraries, or retaining `v: 2` 10-slot inspectable box tuples with empty-string sentinels: preserves minimal wire payload and zero-dependency bundle footprint while retiring pre-release inspectable schemas cleanly). Increment `REPLAY_PROTOCOL_VERSION` to `3`, drop `selector` slot `2`, `ruleIds` flag bit, `origId`, `classNames`, and top-level `cr`, `kf`, `rv`, and inspector-only `bc` tables, and add optional `selector` tail encoding on `INPUT` events alongside `CLICK` and `FLAW`. Track confirmed-dispatched `SessionDictionaryState` watermarks so synchronous `pagehide` beacons re-include any dictionary entries still mid-flight in async `CompressionStream('gzip')`. Advances R8, R9, R11, R12.
- KTD3. **Budgeted dirty-queue slices, post-event micro-checkpoints, and active CSS animation enrollment**. Live `MutationObserver`, `transitionrun`, `transitionstart`, `transitionend`, and `animationstart` callbacks only enqueue dirty `Element` references and set structural flags without calling `getComputedStyle`, `getBoundingClientRect`, or `querySelectorAll('*')`. Budgeted idle slices use `requestIdleCallback` with a `4ms` slice budget and `setTimeout` fallback, tightening timer latency to `<= 120ms` whenever `FlawDetector.hasPendingChecks` is true. Each slice drains connected dirty elements, sweeps `#knownElements` for detached descendants after `childList` removals, and enrols elements with `computed.animationName !== 'none'` into `#activeAnimatedElements` so pure CSS `@keyframes` spinners are sampled without `StyleSheetSlicer`. Capture-phase listeners for `click`, `input`, `change`, `focusin`, `focusout`, `submit`, `popstate`, `hashchange`, and runtime errors pre-allocate target `boxId`s and schedule a bounded micro-checkpoint (`<= 16` nodes within `<= 32ms`) so transient menus and toasts are sampled before unmount and notify `FlawDetector` within its `600ms` settle window. Advances R1, R2, R4, AE1, AE2.
- KTD4. **Unified monotonic lookahead watermark and byte-cost window director**. Buffer all visual, motion, pointer, scroll, interaction, error, and flaw timeline events behind one monotonic lookahead watermark `T_settled = nowTs - lookaheadWindowMs` (`2000ms` default). Coalesce intermediate overwritten box states inside the window before they enter `SessionDictionaryState`, and split motion segments across `visibilitychange('hidden')` gaps. At window settlement, compare estimated delta bytes from `estimateCompactBoxBytes`, `estimateCompactStyleBytes`, and `estimateCompactEventBytes` plus `AdaptiveKeyframer` churn against a clean keyframe reset stamped at the churn-burst end timestamp. Call `AdaptiveKeyframer.markKeyframeEmitted` when a keyframe wins while preserving the pre-window anchor for intra-window events. Advances R5, R6, R7.
- KTD5. **Direct complete `hoverStyleId` replacement, hover-taint recovery, and zero-opcode focus patches**. Populate `VisualBox.hoverStyleId` lazily on pointer-entered interactive chains while suppressing hover reads during and for `200ms` after scrolling until pointer coordinates move. Emit complete computed `hoverStyle` declarations in `ReplayPlayer` rather than merging `{ ...baseStyle, ...hoverStyle }` so hover resets to CSS defaults such as `opacity: 1` or `background-color: transparent` render accurately. Track `#hoverTaintedElements` whenever an element is sampled while `:hover` matches so `mouseout` recovers resting `box.styleId` via a 1-element read. Handle focus visuals via 1-element `focusin` and `focusout` micro-checkpoints updating `box.styleId`, and filter `outline*` and `box-shadow` property names on `transitionrun` so `FlawDetector` dead-control detection remains exact. Advances R3, R10, AE3.
- KTD6. **Zero-closure loop synthesis and phase-preserving `sliceAnimationAtCutoff`**. Extend `createCompactorKernel()` in `src/compactor.ts` — keeping zero outer imports, constants, or `#private` syntax — to detect cyclic multi-sample oscillations and active CSS animation cycles over the lookahead window. Emit finite-duration `ReplayAnimationEvent` tracks carrying `periodMs`, optional `alternate`, and `phaseOffsetMs` alongside Ramer-Douglas-Peucker trajectory simplification. Preserve the immutable 1-cycle `[0..1]` keyframe waveform and update `phaseOffsetMs` in `sliceAnimationAtCutoff` and `interpolateAnimationKeyframeAt` in `src/state-folder.ts`, mapping `periodMs`, `iterations`, `direction`, and `iterationStart` into `ReplayPlayer` WAAPI playback. Advances R5, R6, R7, R10, AE1.
- KTD7. **Three-tier drain matrix across periodic, explicit, error, and unload boundaries** (session-settled: user-approved — chosen over running DOM scans on `pagehide` unload or dropping unsampled dirty nodes on explicit programmatic flushes: prevents page-exit stalls while guaranteeing up-to-the-moment visual state for explicit callers and incident clips). Periodic `chunkIntervalMs` ticks flush only settled events up to `nowTs - lookaheadWindowMs`. Ring-buffer clip triggers via `flushClip` and explicit programmatic calls (`takeSnapshot`, `flushDiff`, `stop`, `exportRecording`, manual `flushChunk`) run a bounded dirty-element drain capped by node count and millisecond budget, then force-settle the active lookahead buffer. Live `onError` callbacks and `pagehide` or `visibilitychange('hidden')` unload flushes perform zero new DOM reads, synchronously draining only already-sampled lookahead observations and pending scroll coordinates into trial-dictionary unload shedding (`<= 60,000` UTF-8 bytes). Advances R7, R8, AE4.
- KTD8. **Priority-ordered scrubber pins separated from `Flaw-Reel` auto-skip windows** (session-settled: user-approved — chosen over restricting scrubber pins to flaws and errors only or expanding `Flaw-Reel` auto-skip to every click and input: gives UX, QA, and support direct interaction scrubbing without diluting incident auto-skip). Maintain `#timelinePins` in `ReplayPlayer` covering `ERROR`, `FLAW`, `CLICK`, and coalesced `INPUT` typing bursts within `1500ms` on the same `targetId`. Render overlapping pins in priority order `ERROR > FLAW > CLICK > INPUT` with generic label fallbacks `'button'`, `'input'`, `'control'`, and `'element'`, while keeping `#flawWindows`, `getFlawWindows()`, `nextFlaw()`, and `prevFlaw()` scoped strictly to `ERROR` and `FLAW` events. Advances R11, AE5.

### High-Level Technical Design

#### 1. Component Topology & Lookahead Data Flow

```mermaid
flowchart TB
  subgraph LiveBrowser["Live Host Page (Zero Synchronous Layout on Observers)"]
    MO["MutationObserver / transition* / animation*"] -->|"Dirty Element + Flags"| DJ["Dirty-Element Journal & Active-Anim Set (src/recorder.ts)"]
    UI["click / input / change / focus* / submit / route / async post-error"] -->|"Pre-alloc boxId + <=32ms deadline"| MC["Bounded Micro-Checkpoint Queue"]
    Ptr["mousemove / scroll / mouseover"] -->|"200ms post-scroll hover guard"| EvLog["Raw Pointer / Scroll / Hover Log"]
  end

  subgraph BudgetedSampling["Budgeted Sampling & Off-Thread Compaction"]
    DJ --> Slice["Yieldable Incremental Scanner (src/scanner.ts, <=4ms/slice)"]
    MC --> Slice
    Slice -->|"Pre-lookahead non-focus delta"| Flaw["FlawDetector rage-click & dead-control (src/flaws.ts, <=120ms slice cap)"]
    Slice -->|"Motion & CSS anim samples"| Worker["Zero-Closure Compactor Kernel (src/compactor.ts Blob Worker)"]
    Slice -->|"Sampled box states"| LA["Lookahead Staging Buffer (T_settled = now - 2000ms)"]
    EvLog --> LA
    Flaw --> LA
    Worker -->|"Loop (periodMs/phaseOffsetMs) or RDP Curve"| LA
  end

  subgraph FramingAndPlayback["v3 Codec, Transport & Uninspectable Player"]
    LA -->|"Byte-cost Patch vs Keyframe"| Fold["RollingRingBuffer / Confirmed SessionDictionaryState"]
    Fold -->|"v3 9-slot box tuples + gzip"| Tx["ReplayTransport (src/transport.ts)"]
    Tx --> Player["ReplayPlayer Stage + Viewport Culling + Scrubber Pins (src/player.ts)"]
  end
```

#### 2. Per-Element Observation & Recovery State Machine

```mermaid
stateDiagram-v2
  [*] --> Clean
  Clean --> DirtyQueued: MutationObserver / resize
  Clean --> MicroCheckpointQueued: click / input / focusin / focusout / submit
  Clean --> HoverTainted: mouseover lazy computed-style read
  Clean --> ActiveCssAnimation: animationstart or animationName != none

  DirtyQueued --> SampledInLookahead: Budgeted idle slice (connected)
  MicroCheckpointQueued --> SampledInLookahead: Post-event <=32ms bounded read
  HoverTainted --> SampledInLookahead: hoverStyleId diffed; mouseout schedules 1-node resting recovery
  ActiveCssAnimation --> SampledInLookahead: Periodic idle-slice phase sample or getAnimations()

  DirtyQueued --> DetachedRemoved: !isConnected on childList sweep
  ActiveCssAnimation --> Clean: animationend / animationcancel / animationName == none
  SampledInLookahead --> SettledCommitted: Watermark T_settled or explicit/clip force-settle
  SettledCommitted --> Clean
  DetachedRemoved --> SettledCommitted: Emit box removal
```

#### 3. Confirmed-Dictionary Watermark Across Async Gzip vs. Synchronous Unload

```mermaid
sequenceDiagram
  participant Rec as ReplayRecorder
  participant Dict as SessionDictionaryState
  participant Gz as Async CompressionStream
  participant Tx as ReplayTransport (fetch / sendBeacon)

  Rec->>Dict: Stage Chunk fn=1 delta entries (unconfirmed)
  Rec->>Gz: Start async gzip for fn=1
  Note over Rec,Tx: Scenario A — Normal completion
  Gz-->>Tx: Compressed bytes ready
  Tx->>Dict: Mark fn=1 dictionary entries confirmed at fetch dispatch
  Note over Rec,Tx: Scenario B — Abrupt pagehide while fn=1 is still in Gz
  Rec->>Rec: Zero DOM reads; drain sampled lookahead + compactor tail
  Rec->>Dict: Read confirmed watermark (prior to in-flight fn=1)
  Rec->>Tx: Trial-shed <=60KB & sendBeacon self-sufficient unload frame
```

#### 4. Drain & Budget Decision Matrix

| Trigger Boundary | New DOM Reads Allowed | Budget / Deadline | `FlawDetector` Notification | Lookahead & Dictionary Action |
|---|---|---|---|---|
| Live `MutationObserver`, `transition*`, `animation*` | None (`0` layout/style calls) | Immediate O(1) set add | Filter `outline*`/`box-shadow` on `transitionrun` | Enqueue dirty `Element` / structural removal flag |
| Interaction boundary (`click`, `input`, `change`, `focus*`, `submit`, route, async post-error) | Target + ancestor/child micro-subtree | `<= 16` nodes within `<= 32ms` (`rAF` + `setTimeout(0)`) | Immediate on non-focus-ring delta | Pre-allocate `boxId`; stage micro-checkpoint into lookahead |
| Background dirty drain (`FlawDetector.hasPendingChecks === true`) | Queued dirty elements | `<= 4ms` per slice; timer cap `<= 120ms` | Immediate on non-focus-ring delta (beats `600ms` dead-control timer) | Append sampled states to lookahead buffer |
| Background dirty drain (no pending dead-control check) | Queued dirty + `#activeAnimatedElements` | `<= 4ms` per `requestIdleCallback` / `50ms` timer fallback | N/A | Append sampled states & periodic animation samples to lookahead |
| Periodic `chunkIntervalMs` tick | None during flush | Settled watermark `nowTs - lookaheadWindowMs` | Already notified at sample time | Compact & emit events `<= T_settled`; drop overwritten transient styles |
| Ring-buffer clip (`flushClip`) or explicit API (`stop`, `exportRecording`, manual `flushChunk`, `takeSnapshot`, `flushDiff`) | Bounded drain of remaining dirty queue | Hard node + ms safety cap (`takeSnapshot` scans full viewport) | Notify on drained deltas | Force-settle entire lookahead buffer so caller/clip gets current state |
| Abrupt unload (`pagehide`, `visibilitychange: 'hidden'`) & synchronous `options.onError` callback export | **None (`0` DOM reads)** | Synchronous in-memory only (`<= 60,000` B unload cap) | Flush pending scroll samples only | Force-compact already-sampled lookahead against confirmed dictionary |

#### 5. Protocol `v: 3` Positional Tuple Grammar Sketch

*Directional guidance — not implementation specification.*

```text
ReplayRecording (v: 3):
  { v: 3, ts, d, st, e, sid?, fn?, m?: 0|1, so?, tu?: 1, sb?, s?: string[], sy?: CompactStyleTuple[], rs? }
  // Retired top-level fields: cr (cssRules), kf (keyframesCss), rv (rootVars), bc (baseClickCounts)

VisualBox Tuple (9-slot fixed header + sparse bitmask tail; retired slot: selector, retired bits: origId, classNames, ruleIds):
  [ id, tagStrId, x, y, w, h, styleId, order, flags, ...presentNumFields(parentId, hoverStyleId, scrollLeft, scrollTop), ...presentStrFields(placeholderLabel, text, value, placeholder, inputType, src, svg) ]

Event Tuples (updated opcodes):
  INPUT:     [ 6, dt, targetId, valueStrId, inputFlags?(checkedTriBits0to1 | hasSelectorBit2), selStrId? ]
  ANIMATION: [ 8, dt, targetId, durationMs, easingStrId, keyframesTuple[], animFlags(truncated | cyclic | alternate | hasPhaseOffset), periodMs?, phaseOffsetMs? ]
```

### Alternative Approaches Considered

- **Dedicated `FOCUS` wire opcode and `VisualBox.focusStyleId` vs. 1-element `focusin`/`focusout` `styleId` micro-checkpoint (`KTD5`):** Adding a dedicated `focusStyleId` slot and `FoldedViewportState.focusedId` would mirror `hoverStyleId`, but requires new codec flags, state-folder fields, and player stylesheet selectors while duplicating `isFocusRingOnlyPatch` handling in `src/flaws.ts`. Sampling a 1-element micro-checkpoint on `focusin` and `focusout` updates `box.styleId` through existing `PATCH` upserts with zero new wire opcodes, exact seek/ring-buffer folding, and native compatibility with `FlawDetector`.
- **Emit interaction events immediately while delaying only visual `PATCH`/`ANIMATION` events vs. unified monotonic lookahead watermark (`KTD4`):** Streaming clicks and hovers out immediately while visual mutations sit in a 2-second lookahead buffer causes chunks to reference unmounted `targetId`s and drops delayed patches behind interim keyframe snapshots. Holding all timeline events behind one monotonic `T_settled = nowTs - lookaheadWindowMs` watermark (with force-settle on ring-buffer clips and explicit API flushes) guarantees causal event ordering.
- **Retain `v: 2` tuple arity with empty-string `selector` sentinels vs. clean `v: 3` 9-slot box tuple cutover (`KTD2`):** Writing `""` into slot `2` of every box tuple would keep `v: 2` slot indices but waste bytes on every box upsert and violate `R12`'s clean removal of pre-release inspectable schemas. Bumping `REPLAY_PROTOCOL_VERSION` to `3` removes the dead slot and retired `cr`/`kf`/`rv`/`bc` tables cleanly and gives deterministic version rejection on stale pre-release payloads.

### System-Wide Impact

- **Live Main-Thread Frame Budget:** Removing synchronous `getComputedStyle`, `getBoundingClientRect`, `querySelectorAll('*')`, and `StyleSheetSlicer` `element.matches()` sweeps from live mutation, transition, and unload callbacks eliminates forced synchronous layouts induced by `@webergency-utils/replay` during active user interaction.
- **Wire Payload & Memory Footprint:** Dropping passive `selector`, `origId`, `classNames`, and `cr`/`kf`/`rv`/`bc` tables cuts string-table cardinality by ~70–80% on utility-class pages; dropping overwritten intermediate box styles inside the 2-second lookahead window prevents transient hover/motion styles from bloating `SessionDictionaryState`.
- **Security & Privacy Invariants:** Privacy input and text masking via `shouldMaskElement` in `src/scanner.ts`, SVG `<script>`/`foreignObject`/`on*` sanitization, and `javascript:`/`vbscript:`/`@import` CSS URL blocking via `resolveAssetUrl` and `rewriteCssUrls` in `src/styles.ts` remain intact after `StyleSheetSlicer` removal. Removing `origId` and `classNames` further improves privacy by preventing customer-identifying DOM IDs or semantic class tokens from leaking passively into recordings.
- **Public Package Surface & Tree-Shaking (`src/index.ts`):** Breaking pre-release export removal deletes `DesignerInspector`, `isBoxVisibleInViewport`, `BoxVisibilityOptions`, `TargetClickSummary`, `DesignerInspector*`, `Inspector*`, `buildShortSelector`, and `ReplayPlayerOptions.inspectMode` / `onInspectSelect`. `package.json` keeps `"sideEffects": false` and `0` runtime `dependencies`, and `createRecorder` remains cleanly tree-shaken from decoder and player code.

### Risks & Dependencies

| Risk | Impact | Mitigation |
|---|---|---|
| Pure CSS `@keyframes` spinners emit zero `MutationObserver` records and freeze once `StyleSheetSlicer` (`cr`/`kf`) is removed | Violates `AE1` / `R5` on `.animate-spin` and skeleton loaders | `scanViewport` and idle slices check `computed.animationName !== 'none'` (plus `animationstart`) to enrol elements in `#activeAnimatedElements`, sampling phase/keyframes across idle slices into loop `ReplayAnimationEvent`s (`KTD3`, `KTD6`). |
| `FlawDetector` `600ms` dead-control timer fires false positives when lookahead buffers patches for `2000ms`, or false negatives if focus-ring transitions cancel dead-control checks | Breaks UX-flaw timeline pins (`R7`, `R11`) | Notify `FlawDetector` at pre-lookahead idle/micro-checkpoint sample time, cap slice scheduling to `<= 120ms` while `hasPendingChecks` is true, and ignore `outline*`/`box-shadow` on `transitionrun` (`KTD3`, `KTD5`). |
| Capture-phase `click` fires before bubble-phase app handlers mount (Click 1) or unmount (Click 2) a transient dropdown | Cursor appears to click empty air (`AE2`) or misattributes `targetId` to `body` | Pre-allocate `targetEl` `boxId` in capture phase and run micro-checkpoints on a `<= 32ms` post-event `rAF` + `setTimeout(0)` deadline so Click 1 captures the mounted menu before Click 2 arrives (`KTD3`). |
| Unretained wrapper `<div>` removal leaves retained child boxes stranded as ghost elements when full `scanViewport` is replaced by dirty-node reads | Stale UI lingers on replay stage | Set a `hadChildListRemoval` flag in `#handleRootMutations` and sweep `#knownElements` for `!el.isConnected || !root.contains(el)` during the next slice to emit explicit box `removals` (`KTD3`). |
| `pagehide` fires while an earlier continuous chunk is mid-compression in async `CompressionStream('gzip')` | Unload beacon (`fn: N+1`) references string/style IDs from undelivered `fn: N`, stalling decoder | Track confirmed-dispatched dictionary state separately from in-flight staged chunks so synchronous unload frames re-include unconfirmed dictionary entries or self-heal (`KTD2`, `KTD7`). |
| Idle slice samples an element while `:hover` is active, or `:hover` resets a resting non-default property back to default (`opacity: 0.7 -> 1`) | Control stays stuck in hovered state or bleeds resting styles (`AE3`) | Track `#hoverTaintedElements` for 1-node `mouseout` resting recovery and emit complete computed `hoverStyle` records directly in `ReplayPlayer` without `{ ...baseStyle, ...hoverStyle }` fallback bleed (`KTD5`). |
| `tsup`/`esbuild` hoists outer helpers or constants into module scope outside `createCompactorKernel.toString()` | Runtime `ReferenceError` inside inline `Blob` `Worker` | Keep all loop periodicity and trajectory math inside `createCompactorKernel()` 100% self-contained and enforce the `new Function` isolation test against built `dist/index.js` (`KTD6`, `U2`, `U7`). |

### Phased Delivery & Sequencing

1. **Foundation (`U1`, `U2`):** `U1` locks `v: 3` types, 9-slot box tuples, `INPUT` optional `selector`, and `ANIMATION` loop wire encoding. `U2` builds zero-closure loop and trajectory compaction plus phase-preserving loop state folding.
2. **Capture Pipeline (`U3`, `U4`, `U5`):** `U3` slims `src/styles.ts` and adds yieldable dirty and micro-checkpoint scanning in `src/scanner.ts`. `U4` rewires `src/recorder.ts` to zero-layout dirty journaling, micro-checkpoints, lazy hover/focus, and active CSS animation sampling. `U5` wires the unified lookahead watermark, 3-tier drain matrix, and confirmed-dictionary unload transport.
3. **Playback & Full-Package Verification (`U6`, `U7`):** `U6` relocates viewport culling into `src/player.ts`, deletes `src/inspector.ts`, adds direct hover styling and priority-ordered scrubber pins, and cleans `src/index.ts` and `examples/index.html`. `U7` verifies end-to-end integration, security, wire benchmarks, and bundle/tree-shaking gates.

---

## Implementation Units

### U1. Protocol v3 Types, 9-Slot Box Tuples, and Loop/Input Event Codec

- **Goal:** Update wire types and compact positional codec to `REPLAY_PROTOCOL_VERSION = 3`, retiring passive box DOM-identity and stylesheet-slicing fields while adding lazy `ReplayInputEvent.selector` and cyclic `ReplayAnimationEvent` loop metadata.
- **Requirements:** R5, R6, R9, R11, R12 (`KTD1`, `KTD2`, `KTD6`)
- **Dependencies:** None
- **Files:**
  - `src/constants.ts`
  - `src/types.ts`
  - `src/codec.ts`
  - `src/flaws.ts`
  - `src/tests/codec.test.ts`
  - `src/tests/flaws.test.ts`
- **Approach:**
  1. Set `REPLAY_PROTOCOL_VERSION = 3` in `src/constants.ts` and add default budget constants (`DEFAULT_LOOKAHEAD_WINDOW_MS = 2000`, `DEFAULT_IDLE_SLICE_BUDGET_MS = 4`, `DEFAULT_MICRO_CHECKPOINT_MAX_NODES = 16`, `DEFAULT_MICRO_CHECKPOINT_DEADLINE_MS = 32`, `DEFAULT_PENDING_FLAW_SLICE_CAP_MS = 120`, `DEFAULT_INPUT_PIN_COALESCE_MS = 1500`).
  2. In `src/types.ts`, remove `selector`, `origId`, `classNames`, and `ruleIds` from `VisualBox`. Remove `cr`, `kf`, `rv`, `bc`, `cssRules`, `keyframesCss`, `rootVars`, `clickCounts`, and `baseClickCounts` from `ReplayRecording`, `DecodedReplayFrame`, `ReplayDecodeContext`, `FoldedViewportState`, and `SessionDictionaryState`, along with `TargetClickSummary`, `DesignerInspector*`, `Inspector*`, `BoxVisibilityOptions`, and `ReplayPlayerOptions.inspectMode` / `onInspectSelect`. Add optional `lookaheadWindowMs?: number` and `idleSliceBudgetMs?: number` to `ReplayRecorderOptions`, optional `selector?: string` to `ReplayInputEvent`, and optional `periodMs?: number`, `phaseOffsetMs?: number`, and `alternate?: boolean` to `ReplayAnimationEvent`.
  3. In `src/flaws.ts`, update `NON_STYLE_BOX_KEYS` to drop removed `VisualBox` keys (`'selector'`, `'origId'`, `'classNames'`). Remove retired inspector click-count tracking (`#clickCounts`, `getClickCounts()`, `exportClickCounts()`, and `state-folder` click-count imports) and update `src/tests/flaws.test.ts` accordingly.
  4. In `src/codec.ts`, shrink `encodeBox` and `decodeBox` from 10 header slots to 9 (`[id, tagStrId, x, y, w, h, styleId, order, flags, ...tail]`). Remove `'origId'` and `'classNames'` from `BOX_STR_KEYS`, drop `ruleIds` bit packing, and delete `cr`, `kf`, `rv`, and `bc` table encoding and decoding. Encode optional `intern( event.selector )` on `REPLAY_EVENT_OPCODE.INPUT` (`opcode 6`) tuples while preserving tri-state `checked` in bits `0–1` and `hasSelector` in bit `2` of optional `inputFlags`, encode cyclic loop flags plus finite positive `periodMs` and non-negative `phaseOffsetMs` on `opcode 8` `ANIMATION` tuples, update `estimateCompactBoxBytes` and `estimateCompactEventBytes`, and reject non-`v: 3` frames deterministically per `KTD2`.
- **Execution note:** Implement `v: 3` codec validation and round-trip unit tests first so downstream units build against verified tuple layouts and byte estimators.
- **Patterns to follow:** Atomic staged `ReplayDecodeContext` mutation (`createStagedStringResolver`), `isUnsafeObjectKey` prototype-pollution filtering, and bounded `DecompressionStream` reader/writer lock cleanup in `src/codec.ts`.
- **Test scenarios:**
  - **Happy path:** Round-trip `encodeReplayFrame` / `decodeReplayFrame` and gzip `encodeReplayWireBytes` / `decodeReplayWireBytes` on `v: 3` frames containing 9-slot `VisualBox`es, `INPUT` events with and without `selector`, and cyclic `ANIMATION` events carrying `periodMs`, `phaseOffsetMs`, and `alternate: true`.
  - **Edge cases:** `VisualBox` with all sparse optional numeric and string fields populated vs. minimal 9-slot box; `ANIMATION` loop with `phaseOffsetMs: 0` omitted from tail vs. non-zero `phaseOffsetMs` preserved; multi-frame `SessionDictionaryState` / `ReplayDecodeContext` delta stream where `INPUT.selector` interns once on first keystroke and reuses the string ID on subsequent keystrokes.
  - **Error and failure paths:** Decoding `v: 1` or `v: 2` payloads throws a clear protocol-version error (`R12`); `ANIMATION` tuple with `periodMs <= 0`, `NaN`, `Infinity`, or unknown flag bits throws a validation error without mutating `ReplayDecodeContext`; truncated 8-slot box tuple is rejected cleanly.
  - **Integration scenarios:** `estimateCompactBoxBytes` and `estimateCompactEventBytes` match actual `JSON.stringify` UTF-8 byte lengths within tight tolerance across 9-slot boxes and loop `ANIMATION` events.
- **Verification:** `src/types.ts`, `src/codec.ts`, and `src/flaws.ts` compile cleanly under strict TypeScript checks, and all `v: 3` codec and flaw unit tests pass.

### U2. Zero-Closure Lookahead Loop & Trajectory Kernel and Loop-Phase State Folding

- **Goal:** Extend the self-contained worker compactor kernel to synthesize repeating loop tracks and simplified motion trajectories across multi-second windows, and update state folding and ring-buffer cutoff slicing to preserve cyclic loop phase.
- **Requirements:** R5, R6, R7, AE1 (`KTD4`, `KTD6`)
- **Dependencies:** U1
- **Files:**
  - `src/compactor.ts`
  - `src/state-folder.ts`
  - `src/tests/compactor.test.ts`
  - `src/tests/state-folder.test.ts`
- **Approach:**
  1. Inside `createCompactorKernel()` in `src/compactor.ts`, keep zero outer imports, constants, or `#private` fields while extending per-target sample buffering across the multi-second lookahead window. Accept declarative CSS animation cycle hints alongside periodic transform, opacity, and geometry samples. Detect repeating cyclic waveforms (`>= 2` periods or monotonous `0 -> 360deg` rotation and `A -> B -> A` oscillation within spatial/opacity tolerance) to emit one finite-duration `ReplayAnimationEvent` with `periodMs`, `alternate`, and `phaseOffsetMs`, falling back to Ramer-Douglas-Peucker trajectory simplification for non-cyclic drags and slides per `KTD6`.
  2. Add hidden-tab segment splitting in `CompactorWorkerClient` / `createCompactorKernel()` so observations separated by a `visibilitychange('hidden')` gap settle separately instead of bridging across backgrounded tab time.
  3. In `src/state-folder.ts`, update `interpolateAnimationKeyframeAt` to compute cyclic local progress using `((elapsedMs + phaseOffsetMs) / periodMs)` with alternating forward/reverse pass handling when `alternate: true`, and update `flushCompletedAnimationsUpTo` to evaluate final resting state at `timestamp + duration`. Update `sliceAnimationAtCutoff` to preserve the immutable 1-cycle `[0..1]` keyframe template while advancing `phaseOffsetMs = ((phaseOffsetMs + (cutoffMs - timestamp)) % cycleSpan)` and baking `interpolateAnimationKeyframeAt(anim, cutoffMs)` into the anchor box. Remove `cssRules`, `keyframesCss`, `rootVars`, and `clickCounts` / `baseClickCounts` tracking plus unused `ensureClickSummary`, `serializeClickCounts`, `hydrateClickCountsMap`, and `cloneClickCountsRecord` helpers from `src/state-folder.ts`.
- **Patterns to follow:** Self-contained `createCompactorKernel` function factory and monotonic `seq` / `ackSeq` `#pendingBySeq` synchronous fallback in `src/compactor.ts`; `RollingRingBuffer` anchor-folding invariants in `src/state-folder.ts`.
- **Test scenarios:**
  - **Happy path:** `Covers AE1.` Feeding 3 seconds of `750ms`-period rotation samples (`0deg -> 90deg -> 180deg -> 270deg -> 360deg`) alongside a 25-point curved card drag into `createCompactorKernel` emits one cyclic `ReplayAnimationEvent` with `periodMs: 750` and `duration: 3000` for the spinner and one simplified RDP trajectory `ReplayAnimationEvent` for the dragged card.
  - **Edge cases:** Alternating pulse loop (`opacity: 1 -> 0.4 -> 1 -> 0.4`, `alternate: true`) interpolates accurately at quarter-cycle, half-cycle, and three-quarter-cycle timestamps; erratic pointer drag jitter that crosses back once without periodic cadence classifies as an RDP trajectory rather than a false loop; hidden-tab gap splits motion into pre-hide and post-resume tracks.
  - **Error and failure paths:** `buildCompactorWorkerScript()` evaluated via `new Function('self', script)` in an isolated scope with zero globals executes loop and trajectory compaction without `ReferenceError`; worker `onerror` or handshake timeout seamlessly switches `CompactorWorkerClient` to main-thread budgeted slices without losing pending samples.
  - **Integration scenarios:** `RollingRingBuffer` evicting the first `1300ms` of a `3000ms` spinner loop (`periodMs: 800`) via `sliceAnimationAtCutoff` preserves the full `[0..1]` 1-cycle waveform with `phaseOffsetMs: 500`, and `foldEventsToState` at `t = 1500ms` produces identical interpolated transform/geometry before and after ring-buffer eviction.
- **Verification:** `compactor.test.ts` (including `new Function` worker script isolation) and `state-folder.test.ts` pass with exact loop phase continuity across arbitrary seek and ring-buffer cutoff timestamps.

### U3. Stylesheet Slicer Retirement and Yieldable Incremental Dirty/Micro-Checkpoint Scanner

- **Goal:** Retire `StyleSheetSlicer` from `src/styles.ts` while preserving shared URL/UTF-8/selector security helpers, remove passive DOM-identity extraction from `src/scanner.ts`, and add bounded micro-checkpoint and yieldable idle-slice DOM readers.
- **Requirements:** R1, R2, R3, R4, R9, R12, AE3 (`KTD1`, `KTD3`, `KTD5`)
- **Dependencies:** U1
- **Files:**
  - `src/styles.ts`
  - `src/scanner.ts`
  - `src/tests/styles.test.ts`
  - `src/tests/scanner.test.ts`
  - `src/tests/mocks/browser-apis.ts`
- **Approach:**
  1. Slim `src/styles.ts` down to `measureUtf8Bytes`, `resolveAssetUrl`, `rewriteCssUrls` (preserving `stripCssComments`, `stripCssImports`, and `javascript:`/`vbscript:`/non-raster `data:` URL sanitization), `safeMatches`, and `safeClosest`, deleting `StyleSheetSlicer` and all CSSOM/AST rule-rewriting helpers per `KTD1`.
  2. In `src/scanner.ts`, remove `styleSlicer` options, `collectHoverParticipants` full-DOM candidate sweeps, and passive `box.selector`, `box.origId`, `box.classNames`, and `box.ruleIds` population from `scanViewport` and `buildVisualBox`.
  3. Keep `buildShortSelector` as an internal helper in `src/scanner.ts` and add `resolveLazyEventSelector( target )` using `safeClosest( target, INTERACTIVE_SELECTOR ) ?? target` backed by a `WeakMap<Element, string>` cache so clicking an `<svg>`/`<path>` inside a `<button>` or typing 30 keystrokes into an `<input>` resolves and caches a concise label once (`button.checkout` or `input[type="email"]`) while respecting privacy masking.
  4. Add two incremental sampling entry points in `src/scanner.ts` sharing `extractVisualStyle`, `invertTransformRect`, `shouldMaskElement`, `StyleRegistry`, and `inheritedCache`:
     - `scanMicroCheckpoint( targets, context, maxNodes )` — reads at most `maxNodes` (`16` default) connected elements covering the interacted target, its nearest retained ancestor chain, and newly mounted overlay or menu subtrees. It returns updated `VisualBox`es, newly detected `animationName !== 'none'` elements, and `el.matches(':hover')` hover-taint flags.
     - `scanDirtySlice( dirtyQueue, context, budgetMs, nowFn )` — pops deduplicated dirty elements (and expands newly mounted `childList` roots iteratively without `querySelectorAll('*')`) until `nowFn() - startMs >= budgetMs`, leaving remaining nodes queued for the next slice so no slice exceeds its millisecond budget.
  5. Normalize `var(--*)` presentation attributes on inline `<svg>` clones using the element's computed style during `serializeSanitizedSvg` so inline icons using custom-property `fill`/`stroke` attributes stay accurate without `:root` `rv` tables, and add deterministic `requestIdleCallback` mock helpers in `src/tests/mocks/browser-apis.ts` (cleaning up unused CSSOM stylesheet mocks).
- **Patterns to follow:** `StyleRegistry` `ext` base-style factoring, `inheritedCache` container bubbling, `invertTransformRect` 2D/3D matrix inversion, and `shouldMaskElement` privacy redaction in `src/scanner.ts`.
- **Test scenarios:**
  - **Happy path:** `scanViewport` and `scanDirtySlice` produce 9-slot `VisualBox`es preserving all 28+ computed visual style properties, sanitized inline `<svg>` markup, form values/masking, and scroll offsets while emitting zero `selector`, `origId`, `classNames`, or `ruleIds` fields (`R4`, `R9`).
  - **Edge cases:** `scanDirtySlice` given 120 dirty elements and a `4ms` simulated clock budget yields mid-queue after the budget expires and completes remaining elements on subsequent slice calls without duplicating or dropping boxes; `resolveLazyEventSelector` called on an inner `<path>` inside `<button class="pay-btn">` returns `'button.pay-btn'` and reuses the `WeakMap` entry on repeat calls.
  - **Error and failure paths:** `rewriteCssUrls` and `resolveAssetUrl` continue stripping `javascript:`, `vbscript:`, `@import`, CSS `url("data:image/svg+xml,...")` script payloads, and SVG `<script>`/`onload`/`foreignObject` vectors.
  - **Integration scenarios:** `scanMicroCheckpoint` on a newly opened dropdown trigger + menu captures the menu container and its option items within the `16`-node budget without walking unrelated page sections.
- **Verification:** `styles.test.ts` and `scanner.test.ts` pass with zero `StyleSheetSlicer` references, strict `noUnusedLocals` cleanliness across `src/tests/mocks/browser-apis.ts`, and verified slice-yielding behavior.

### U4. Recorder Dirty Journaling, Interaction Micro-Checkpoints, Lazy Hover/Focus, and Active CSS Animation Tracking

- **Goal:** Eliminate all synchronous layout and computed-style calls from live `ReplayRecorder` DOM/animation listeners, replacing them with dirty journaling, `<= 32ms` interaction micro-checkpoints, lazy hover/focus computed styles with resting recovery, and periodic idle-slice sampling of active CSS `@keyframes` elements.
- **Requirements:** R1, R2, R3, R4, R5, R9, F1, F2, AE1, AE2, AE3 (`KTD3`, `KTD5`, `KTD6`)
- **Dependencies:** U2, U3
- **Files:**
  - `src/recorder.ts`
  - `src/flaws.ts`
  - `src/tests/recorder.test.ts`
  - `src/tests/flaws.test.ts`
- **Approach:**
  1. Refactor `#handleRootMutations`, `#handleTransitionStart`, `#handleTransitionEnd`, and `#handleCssAnimation` in `src/recorder.ts` to perform `O(1)` dirty-set journaling across `#dirtyElements`, `#pendingAddedRoots`, `#hadChildListRemoval`, `#pendingTransitionTargets`, and `#activeAnimatedElements` with zero synchronous `getComputedStyle`, `getBoundingClientRect`, or `querySelectorAll('*')` calls per `R1`. On `transitionrun`/`transitionstart`, inspect `event.propertyName` directly to ignore `outline*` and `box-shadow` focus-ring transitions before notifying `FlawDetector`.
  2. Schedule budgeted slices via `requestIdleCallback` with a `50ms` `setTimeout` fallback, tightening timer latency to `<= 120ms` when `this.#flawDetector.hasPendingChecks` is true per `KTD3`. Each slice runs `scanDirtySlice`, sweeps `#knownElements` for `!el.isConnected || !this.#root.contains(el)` when `#hadChildListRemoval` is set so unretained wrapper removals emit box `removals`, and notifies `FlawDetector.notifyPatch` immediately on non-focus-ring deltas. Sample `#activeAnimatedElements` via `element.getAnimations?.()` metadata or periodic computed transform/opacity samples into `CompactorWorkerClient` until `animationend`, `animationcancel`, detachment, or `animationName === 'none'`.
  3. Wire capture-phase interaction micro-checkpoints on `click`, `input`, `change`, `focusin`, `focusout`, `submit`, `popstate`, `hashchange`, and runtime errors. Pre-allocate `#getElementId(target)` so `ReplayClickEvent.targetId` and `ReplayInputEvent.targetId` match not-yet-scanned targets, attach lazy `selector` labels on `CLICK`, `INPUT`, and `FLAW` events via `resolveLazyEventSelector`, and schedule `scanMicroCheckpoint` on a `<= 32ms` `requestAnimationFrame` + `setTimeout(0)` deadline (`AE2`).
  4. Implement lazy hover and focus visual state per `KTD5`. On `mouseover` — suppressed during and for `200ms` after scroll until real pointer coordinates move — schedule a bounded 1–3 element computed-style read on the hovered interactive chain to populate `box.hoverStyleId` when distinct from resting `box.styleId`. Track `#hoverTaintedElements` whenever an element is sampled while `:hover` matches, recover clean resting `box.styleId` via a 1-element read on `mouseout`, and capture focus ring entry and exit via 1-element `focusin` and `focusout` micro-checkpoints.
- **Execution note:** Write spy-instrumented tests asserting zero `getComputedStyle` and `getBoundingClientRect` calls inside live `MutationObserver`, `transitionrun`, `transitionstart`, and `animationstart` callbacks first so no synchronous read slips back into a hot-path handler.
- **Patterns to follow:** `#inInternalOp` error isolation wrapper, stationary-scroll `200ms` hover suppression (`#lastScrollTs` / last pointer coordinates), and `preserveDormant` scroll-hydration tracking in `src/recorder.ts`.
- **Test scenarios:**
  - **Happy path:** `Covers AE1.` Mutating inline `style`/`class` 60 times and firing `transitionrun`/`animationstart` on a `.animate-spin` element triggers zero `getComputedStyle` or `getBoundingClientRect` calls during the live callbacks, while subsequent budgeted idle slices capture the resting state and synthesize a cyclic loop `ReplayAnimationEvent`.
  - **Edge cases:** `Covers AE2.` Click 1 mounts a dropdown menu in bubble phase and Click 2 (`300ms` later) unmounts it in bubble phase; the post-Click-1 micro-checkpoint captures the open menu boxes and assigns Click 2's `targetId` and lazy `selector` to the clicked menu item before unmount removes the menu. `Covers AE3.` Pointer enters a button to populate `hoverStyleId` with zero `classNames` or `origId`, clicks while hovered so `#hoverTaintedElements` records the taint, and leaves the button so `mouseout` restores clean resting `box.styleId`.
  - **Error and failure paths:** Removing an unretained outer `<div>` wrapper unmounts its three retained child cards on the next slice sweep with zero ghost boxes; an exception thrown by a mocked host getter during an idle slice is isolated via `#reportError` without crashing the host app.
  - **Integration scenarios:** Clicking an interactive `<button>` that updates DOM state via a micro-checkpoint within `200ms` cancels the `FlawDetector` `600ms` dead-control timer with no false positive, whereas clicking a dead `<button>` that only transitions `:focus` `box-shadow` fires a `dead-control` `ReplayFlawEvent` after `600ms`.
- **Verification:** Spy assertions confirm zero synchronous layout/style reads in live observer and animation callbacks, transient menus and CSS spinners record accurately, and `FlawDetector` rage-click and dead-control accuracy holds across both live and dead controls.

### U5. Unified Lookahead Watermark Staging, Drain Matrix, and Confirmed-Dictionary Unload Transport

- **Goal:** Stage all timeline events behind a unified monotonic lookahead watermark with byte-cost patch-vs-keyframe selection, enforce the 3-tier drain matrix across periodic, explicit, error, and unload boundaries, and protect `SessionDictionaryState` against concurrent async gzip + `pagehide` races.
- **Requirements:** R5, R7, R8, R9, F1, F3, AE4 (`KTD2`, `KTD4`, `KTD7`)
- **Dependencies:** U4
- **Files:**
  - `src/recorder.ts`
  - `src/transport.ts`
  - `src/tests/recorder.test.ts`
  - `src/tests/transport.test.ts`
- **Approach:**
  1. Introduce the lookahead staging buffer in `src/recorder.ts` (`lookaheadWindowMs` default `2000ms`), coalescing intermediate overwritten box upserts and styles for the same `boxId` inside the window before registering into `#sessionDict`. Preserve micro-checkpoint states bracketed by discrete user clicks or inputs so `AE2` open-then-close menus are never collapsed away. Evaluate settled window slices using `estimateCompactBoxBytes`, `estimateCompactStyleBytes`, `estimateCompactEventBytes`, and `AdaptiveKeyframer` churn to emit either folded patches and animations or a clean keyframe reset stamped at the churn-burst end timestamp, calling `AdaptiveKeyframer.markKeyframeEmitted` while preserving the pre-window anchor for intra-window events per `KTD4`.
  2. Hold all continuous-mode events (`PATCH`, `ANIMATION`, `SNAPSHOT`, `CLICK`, `INPUT`, `HOVER`, `SCROLL`, `RESIZE`, `POINTER`, `ERROR`, `FLAW`) behind `T_settled = nowTs - this.#lookaheadWindowMs` on periodic `chunkIntervalMs` ticks so interaction events never emit chunks ahead of the `PATCH` that mounted their target.
  3. Implement the 3-tier drain matrix (`KTD7`):
     - `pagehide` and `visibilitychange('hidden')` in `#handleUnloadFlush` plus synchronous `options.onError` callback export perform **zero** DOM reads (`0` `scanViewport`, `getBoundingClientRect`, or `getComputedStyle` calls), synchronously flushing pending scroll coordinates, draining already-sampled lookahead observations plus `compactor.drainPendingTail`, and dispatching.
     - Explicit `takeSnapshot()`, `flushDiff()`, `stop()`, `exportRecording()`, manual `flushChunk()`, and ring-buffer `flushClip()` / `#buildDecodedRingBufferClip()` execute a bounded dirty-queue drain (`takeSnapshot` scans the full viewport) and force-settle the entire lookahead buffer so programmatic callers and error/flaw ring-buffer clips include the latest visual state; `clear()` cancels scheduled idle/micro-checkpoint timers and resets dirty journals and lookahead staging.
  4. In `src/transport.ts` and `src/recorder.ts`, remove retired `cr`, `kf`, `rv`, and `bc` cloning, string ref-counting, and Step 4 shedding logic, and update `60,000`-byte trial-dictionary unload shedding to trim optional event `selector` tails, non-essential `hoverStyleId`s, and older motion or patch events first. Track confirmed-dispatched `SessionDictionaryState` watermarks in `#confirmedSessionDict` alongside staged async gzip chunks so if `pagehide` fires while an async `CompressionStream('gzip')` chunk is still in flight, `#handleUnloadFlush` encodes against `#confirmedSessionDict` or emits a self-contained healing keyframe without orphaning dictionary IDs per `KTD2`.
- **Patterns to follow:** Trial-dictionary cloning via `cloneSessionDictionaryState`, `tu: 1` post-truncation healing snapshot via `#armPostTruncationHealing`, and `#sessionEpoch` stale-callback fencing in `src/recorder.ts` and `src/transport.ts`.
- **Test scenarios:**
  - **Happy path:** In continuous mode (`chunkIntervalMs: 2000`, `lookaheadWindowMs: 2000`), high-frequency style thrash on 40 elements inside one window collapses intermediate overwritten styles out of `SessionDictionaryState` and selects a clean keyframe reset when estimated patch+style bytes exceed keyframe bytes, without back-to-back keyframe storms on the next window.
  - **Edge cases:** `Covers AE4.` Dirty DOM mutations queued `100ms` before `pagehide` right after a runtime error trigger zero `getComputedStyle` or `getBoundingClientRect` calls during `#handleUnloadFlush`, yet the beacon payload contains the latest settled visual state plus the runtime error and trailing click/pointer pins under `60,000` bytes.
  - **Error and failure paths:** `pagehide` firing while `Chunk 1` (`fn: 1`) is suspended mid-`CompressionStream('gzip')` dispatches an unload beacon whose dictionary tables are 100% decodable by `ReplayPlayer` even when `Chunk 1`'s in-flight `fetch` is aborted by page teardown; returning to a hidden tab after `tu: 1` unload truncation emits a self-healing `SNAPSHOT` keyframe.
  - **Integration scenarios:** In `ring-buffer` mode (`settlementWindowMs: 1000`, `lookaheadWindowMs: 2000`), a runtime error triggers a bounded micro-checkpoint and force-settles the 2-second lookahead buffer into `#ringBuffer` when `settlementWindowMs` fires, producing a self-contained gzip clip that includes the exact UI state and interactions leading into the crash.
- **Verification:** Continuous multi-chunk streams, ring-buffer error clips, and `pagehide` unload beacons decode without missing dictionary entries, causal ordering gaps, or synchronous unload DOM reads.

### U6. Uninspectable Video Player Stage, Direct Hover Styling, Expanded Scrubber Pins, and Inspector Deletion

- **Goal:** Delete `src/inspector.ts` after relocating viewport visibility culling into `src/player.ts`, strip all inspect-mode UI/APIs and stage DOM-identity attributes, render complete computed hover styles and cyclic WAAPI loop animations, and expand scrubber timeline pins to clicks, coalesced inputs, errors, and UX flaws.
- **Requirements:** R3, R6, R9, R10, R11, R12, F2, AE1, AE3, AE5 (`KTD1`, `KTD5`, `KTD6`, `KTD8`)
- **Dependencies:** U5
- **Files:**
  - `src/player.ts`
  - `src/inspector.ts` *(delete)*
  - `src/index.ts`
  - `examples/index.html`
  - `src/tests/player.test.ts`
- **Approach:**
  1. Relocate `StageBoxRect`, `computeBoxStageRect`, and `isBoxVisibleInViewport` without `cssRules` or `hasRuleOpacityOverride` from `src/inspector.ts` as internal helpers in `src/player.ts`, then delete `src/inspector.ts` (`KTD1`).
  2. In `src/player.ts`, remove `DesignerInspector` instantiation, `#inspectBtnEl` `Inspect` toolbar button, `inspectMode`, `setInspectMode()`, `inspectBox()`, `getInspectedMetrics()`, `onInspectSelect`, `sanitizeAndScopeCssRule` / `sanitizeKeyframesRule`, `#mergedCssRules` / `#mergedKeyframesCss` / `#mergedRootVars`, and stage element `data-selector`, `data-orig-id`, and `box.classNames` projection while retaining `.r-s<id>`, `data-box-id`, `data-style-id`, `data-hover-style-id`, and `data-replay-hover="true"`.
  3. Update `#rebuildScopedStyleSheet` and `#applyBoxStateToElement` in `src/player.ts` so `[data-hover-style-id][data-replay-hover="true"]` emits the complete `hoverStyle` declaration block rather than merging `{ ...baseStyle, ...hoverStyle }` per `KTD5`, resetting omitted CSS defaults such as `background-color: transparent`, `opacity: 1`, `box-shadow: none`, `transform: none`, and `text-decoration: none` whenever `baseStyle` set them.
  4. Update `#syncWaapiAnimation` in `src/player.ts` to play cyclic `periodMs` `ReplayAnimationEvent` tracks using `duration: anim.periodMs`, `iterations: anim.duration / anim.periodMs`, `direction: anim.alternate ? 'alternate' : 'normal'`, and `iterationStart` derived from `phaseOffsetMs`, synchronized cleanly across `play()`, `pause()`, `seek()`, and `setSpeed()` (`KTD6`).
  5. Separate `#timelinePins` from `#flawWindows` in `src/player.ts` per `KTD8`, populating `#timelinePins` for `ERROR`, `FLAW`, `CLICK`, and consecutive `INPUT` bursts on the same `targetId` coalesced within `1500ms`. Sort and render overlapping pins in `ERROR > FLAW > CLICK > INPUT` priority order, format pin tooltips with lazy `event.selector` or generic fallbacks (`'button'`, `'input'`, `'control'`, `'element'`), and keep `Flaw-Reel (N)`, `getFlawWindows()`, `nextFlaw()`, and `prevFlaw()` scoped strictly to `ERROR` and `FLAW` events.
  6. Remove deleted inspector, stylesheet, `TargetClickSummary`, and `buildShortSelector` exports from `src/index.ts`, and update `examples/index.html` across both the main demo studio copy and the payload debug modal to replace retired `Pause-to-Inspect Designer HUD`, `Styles & Sliced CSS`, `v2` badges, and `cr`/`kf`/`rv` fields with `v3` uninspectable lookahead video and timeline-pin copy.
- **Patterns to follow:** Scoped `<style>` `[data-replay-stage="<instanceId>"]` isolation, `.r-s<baseId>` shared style classes, viewport box virtualization (`#reconcileAtTime`), and serialized binary/async `appendRecording` ingestion queue in `src/player.ts`.
- **Test scenarios:**
  - **Happy path:** `Covers AE5.` Loading a `v: 3` recording containing normal clicks, a 10-keystroke input burst, a rage-click flaw, and a runtime error renders an uninspectable stage without an `Inspect` button, `data-selector`, `data-orig-id`, or original `class` tokens. Scrubber pins render and seek accurately with lazy or fallback labels for the click, single coalesced input burst, flaw, and error while `Flaw-Reel` count stays at `2` (`ERROR` and `FLAW` only).
  - **Edge cases:** `Covers AE3.` Hovering a box whose resting style has `opacity: 0.6` and `backgroundColor: 'rgb(240, 240, 240)'` and whose `hoverStyleId` resets `opacity: 1` and `backgroundColor: transparent` renders opaque and transparent while hovered and restores resting styles when pointer leaves. `Covers AE1.` Seeking mid-cycle into a paused cyclic spinner (`periodMs: 800`, `phaseOffsetMs: 200`) and resuming at `2x` playback speed aligns WAAPI `currentTime` and `iterationStart` without visual phase jump.
  - **Error and failure paths:** Passing a non-`v: 3` recording or corrupted gzip stream into `createPlayer` / `appendRecording` rejects cleanly without mounting partial inspector/stage state; off-viewport boxes continue unmounting via relocated `isBoxVisibleInViewport` while overflowing visible children remain mounted.
  - **Integration scenarios:** Appending 4 sequential `v: 3` gzipped delta chunks into `ReplayPlayer` updates `#timelinePins` incrementally across chunks without resetting current playback time or duplicating coalesced input pins.
- **Verification:** `src/inspector.ts` is deleted, `src/index.ts` exports zero inspector or `buildShortSelector` symbols, `examples/index.html` debug view works cleanly on `v: 3` frames, and all `player.test.ts` suites pass.

### U7. End-to-End Integration, Security, Wire-Benchmark, and Bundle/Tree-Shaking Verification

- **Goal:** Prove end-to-end recorder-to-player fidelity, XSS/CSS breakout defenses, wire-size improvements, worker isolation, `createRecorder` tree-shaking, and minified+gzipped bundle reductions across the built `dist/` artifacts.
- **Requirements:** R1, R5, R8, R9, R10, R11, R12, AE1, AE2, AE3, AE4, AE5 (`KTD1`, `KTD2`, `KTD4`, `KTD7`, `KTD8`)
- **Dependencies:** U5, U6
- **Files:**
  - `src/tests/replay.test.ts`
  - `package.json`
- **Approach:**
  1. Update `package.json` `"description"` to reflect low-overhead lookahead approximate video session replay with timeline pins (verifying `"sideEffects": false` and `0` runtime `"dependencies"` remain untouched).
  2. Update `src/tests/replay.test.ts` end-to-end suites: migrate `[data-selector]` stage queries to `[data-box-id]` / stage content lookups, update security sanitization tests for `v: 3` (retaining hostile custom-element tag downgrades, SVG `<script>`/`onload`/`foreignObject` stripping, and `javascript:`/`@import` CSS `backgroundImage`/`src` breakout assertions without retired `cssRules`), and add an end-to-end lookahead integration test exercising a CSS spinner + card drag + 300ms dropdown click-to-close + hover reset + error pin from `createRecorder` through gzip transport into `createPlayer`.
  3. Update and tighten the 40-sweep benchmark and bundle-size assertions in `src/tests/replay.test.ts` so they verify:
     - substantial snapshot wire-byte savings on utility-class cards vs. the prior inspectable baseline, plus zero resent dictionary tables on pure scroll/pointer delta chunks (and single-time lazy `selector` interning on first click);
     - `createCompactorKernel` `new Function` isolation against built `dist/index.js`;
     - `createRecorder` `esbuild` tree-shaking (`hasDecodeString === false`, zero player/decoder leakage);
     - reduced full ESM/IIFE `min+gzip` and `min` bundle sizes well below the prior inspectable caps.
- **Execution note:** Always run a full package build (`tsup`) before running `vitest` so `src/tests/replay.test.ts` audits fresh `dist/index.js` and `dist/index.global.js` bundles rather than stale build output.
- **Patterns to follow:** `esbuild` + `zlib.gzipSync` bundle audit harness and JSDOM end-to-end recorder->transport->player harness in `src/tests/replay.test.ts`; `jsdom@26` binary stream rules in `src/tests/notes.md`.
- **Test scenarios:**
  - **Happy path:** `Covers AE1, AE2, AE3, AE5.` Full end-to-end `createRecorder` -> gzip `ReplayTransport` -> `createPlayer` session records a utility-class UI with an active CSS spinner, card drag, 300ms dropdown open/select/close, button hover, masked password input, rage-click, and runtime error, then replays every visual transition and timeline scrubber pin accurately with zero passive selectors/IDs/classes in the wire frames.
  - **Edge cases:** `Covers AE4.` End-to-end continuous stream interrupted mid-lookahead window by `pagehide` flushes trailing events and latest settled state via `sendBeacon` with zero unload DOM scans and replays cleanly in `ReplayPlayer`.
  - **Error and failure paths:** Hostile DOM containing `<script>`, `<svg onload="...">`, `style="background-image: url(javascript:alert(1)); @import url(https://evil.test)"`, and prototype-polluting attributes (`__proto__`, `constructor`) produces zero executable scripts, event attributes, `@import` fetches, or polluted prototypes on the player stage.
  - **Integration scenarios:** Built `dist/index.js` passes the `createRecorder`-only `esbuild` tree-shaking check with `hasDecodeString === false`, passes the `createCompactorKernel` `new Function` isolation check, and keeps `0` runtime `dependencies`. It also meets the 40-sweep wire byte budget (`<= 24 KiB` raw, `<= 6 KiB` gzip) and shrinks full `min+gzip` bundle size below the inspectable `83,531` B cap.
- **Verification:** Fresh build, strict typecheck, ESLint formatting check, all Vitest test suites, and V8 coverage thresholds pass with zero warnings or errors.

---

## Verification Contract

| Gate | Concrete Command | Applicability | Pass / Exit Criterion |
|---|---|---|---|
| Package build (`dist/` CJS, ESM, IIFE, `.d.ts`) | `npm run build` | `U1`–`U7` (mandatory before `vitest`) | Exits `0`; emits clean `dist/index.js`, `dist/index.cjs`, `dist/index.global.js`, and `.d.ts` without `DesignerInspector` or `buildShortSelector` exports |
| Strict TypeScript typecheck | `npm run typecheck` | `U1`–`U7` | Exits `0` (`tsc -p tsconfig.typecheck.json --noEmit` with `strict`, `noUnusedLocals`, `noUnusedParameters`) |
| Formatting & lint (`radixxko-format`) | `npm run lint` | `U1`–`U7` | Exits `0` with `0` errors and `0` warnings across `src/` and `src/tests/` |
| Full unit, integration, security & bundle audit suite | `npm test` | `U1`–`U7` | Exits `0` (`npm run build && vitest run`); 100% of test suites pass |
| Live hot-path zero-layout invariant | `npx vitest run src/tests/recorder.test.ts` | `U4`, `U5`, `U7` | `0` calls to `getComputedStyle`, `getBoundingClientRect`, or `querySelectorAll('*')` inside `MutationObserver`, `transition*`, `animation*`, and `pagehide` callbacks |
| Bundle size, tree-shaking & zero-dependency audit | `npm test -- src/tests/replay.test.ts` | `U6`, `U7` | `0` runtime `dependencies`; `hasDecodeString === false` on `createRecorder` bundle; `recorderOnlyMinGz <= 54,015` B; full ESM `min+gzip` measurably reduced below `83,531` B (target `<= 72,000` B after inspector + slicer removal); 40-sweep wire export `<= 24,576` B raw and `<= 6,144` B gzip |
| Code coverage check | `npm run coverage` | `U7` | Exits `0` (`npm run build && vitest run --coverage`) maintaining high statement, branch, function, and line coverage across `src/**/*.ts` |

---

## Definition of Done

- **Global Completion Criteria:**
  - `docs/plans/2026-11-01-0140-feat-lookahead-approximate-video-replay-plan.md` requirements `R1`–`R12`, flows `F1`–`F3`, and acceptance examples `AE1`–`AE5` are satisfied and verified by automated tests.
  - `src/inspector.ts` is deleted, `StyleSheetSlicer` is retired from `src/styles.ts`, and zero public exports or stage attributes expose `DesignerInspector`, `inspectMode`, `buildShortSelector`, `data-selector`, `data-orig-id`, or passive `classNames`.
  - Every command in the Verification Contract (`npm run build`, `npm run typecheck`, `npm run lint`, `npm test`, `npm run coverage`) exits `0` on a clean build.
  - **Abandoned-attempt & dead-code cleanup:** All dead helpers, unused CSSOM mock utilities, commented-out legacy `v: 2` / inspector branches, and temporary debugging or scratch files from approaches that did not pan out are removed from the diff (`noUnusedLocals` and `noUnusedParameters` enforced).
- **Per-Unit Done Criteria:**
  - `U1`: `v: 3` 9-slot box tuples, `INPUT.selector`, and cyclic `ANIMATION` tuples round-trip and reject non-`v: 3` frames cleanly.
  - `U2`: `createCompactorKernel()` synthesizes loops and RDP trajectories in an isolated `new Function` worker context, and `sliceAnimationAtCutoff` preserves loop phase across ring-buffer evictions.
  - `U3`: `src/styles.ts` retains only shared URL/UTF-8/selector helpers, and `src/scanner.ts` provides yieldable `scanDirtySlice` and bounded `scanMicroCheckpoint` with zero passive DOM identity fields.
  - `U4`: Live observer/animation callbacks perform zero synchronous layout/style reads; transient dropdowns, CSS spinners, lazy hover/focus recovery, and `FlawDetector` rage-click and dead-control checks pass.
  - `U5`: Unified `T_settled` lookahead watermark, byte-cost keyframe selection, 3-tier drain matrix, and confirmed-dictionary `pagehide` unload transport pass.
  - `U6`: `src/inspector.ts` is deleted; `ReplayPlayer` renders uninspectable video with viewport culling, direct hover resets, cyclic WAAPI loops, and priority-ordered click/input/error/flaw scrubber pins separated from `Flaw-Reel` windows.
  - `U7`: Full `dist/` build, end-to-end replay, XSS/CSS security suite, 40-sweep wire benchmark, worker isolation, and `createRecorder` tree-shaking/bundle-size gates pass.
