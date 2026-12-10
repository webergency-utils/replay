---
title: Fix scroll viewport lead prefetch
type: fix
date: 2026-11-03
topic: scroll-viewport-lead-prefetch
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Fix Scroll Viewport Lead Prefetch - Plan

## Goal Capsule

- **Objective:** Replay viewers watching a scrolled session no longer see blank cutoff strips when scroll reveals content; boxes that are about to enter the viewport are already in the recording stream (causally before the revealing `SCROLL`) and stay warm/mountable through that reveal.
- **Means:** Shared fixed lead band for recorder capture/dormancy (and optional player pre-mount), nested lead handling beyond document-rooted IO, and lead `PATCH` timestamps ordered at or before reveal `SCROLL` (KTD1–KTD5).
- **Authority Hierarchy:** Product Contract `R1`–`R6` govern behavior; Planning Contract `KTD1`–`KTD5` govern mechanism; Implementation Units `U1`–`U4` execute without overriding either.
- **Product Contract Preservation:** Product Contract authored in this bootstrap plan (`product_contract_source: ce-plan-bootstrap`).
- **Stop Conditions:** Halt if lead-band prefetch requires a new runtime dependency, breaks zero-layout hot-path invariants on live mutation callbacks, or forces always-on full-document capture into every continuous chunk.
- **Execution Profile & Tail Ownership:** `execution: code`. Execute `U1`→`U4` in order. Caller owns commit, push, and PR.

---

## Product Contract

### Summary

Eliminate scroll cutoff by capturing and emitting boxes in a fixed lead band *before* they enter the visible viewport, keeping them warm while they remain in that band, and ensuring those boxes exist in folded player state (and may pre-mount) at or before the discrete reveal `SCROLL` sample — without inventing scroll-position interpolation in v1.

### Problem Frame

Today the recorder observes elements with `IntersectionObserver` using `rootMargin` from `viewportMarginPx` (default 100px) and moves non-intersecting boxes to dormant/eviction quickly. The scanner’s `measureElement` in-viewport test uses the same margin. When an `IntersectionObserver` exists, the scroll handler does **not** force a sweep — it relies on IO alone — and lead upserts are stamped with `now()` after throttled `SCROLL` events, so patches can land *after* the scroll that should have revealed them. The player’s `isVisible` culls to the exact viewport with **no** lead margin while `docCanvasEl` is translated by discrete `scrollX`/`scrollY` samples (state-folder steps scroll at event timestamps; there is no separate scroll tween interpolator). Playback between samples and fast live scroll therefore show empty bands: content was never emitted ahead of the scroll, was ordered after it, or was culled from the stage before the scroll position arrives.

### Key Decisions

- **Send-before-enter / appear-at-reveal** (session-settled: user-directed — chosen over diagnosing via `ce-debug` first or fixing player cull alone). Product phrasing “during tween” means content must not be missing when scroll motion reveals it; v1 keeps discrete `SCROLL` samples (no StateFolder scroll interpolator). Governs R1, R2, R5.
- **Fixed lead band over velocity-aware prefetch for v1** (session-settled: user-approved via unredirected scoping call-out — chosen over directional/velocity prefetch: simpler, predictable wire/CPU). Governs R3, R4.
- **Document/window and nested overflow scrollers in the same fix** (session-settled: user-approved via unredirected scoping call-out — chosen over window-only first). Governs R4, R6.
- **Keep warm longer inside the lead band** (session-settled: user-approved via unredirected scoping call-out — chosen over today’s quicker dormancy outside a thin margin). Governs R3, R5.

### Actors

- A1. **End-user browser session** — live page scrolling the window or nested overflow containers while recording.
- A2. **Replay viewer** — watches playback at seek/tick times around recorded `SCROLL` samples and must not see blank strips when those samples reveal content.

### Requirements

- R1. Content that will enter the viewport within the configured lead band must already be present in the emitted recording stream with event timestamps at or before the `SCROLL` that first reveals it (causal order, not merely eventually present later in the chunk).
- R2. At any seek/tick time at or after the revealing `SCROLL` (and, if player lead pre-mount is enabled, at times when folded scroll is still one lead band short of reveal), lead boxes must already be present in folded state and eligible to mount; missing/late capture must not leave empty strips at the reveal sample.
- R3. Boxes must not transition to dormant/eviction solely for leaving the tight visible viewport while they remain inside the lead band.
- R4. The lead band must apply to document/window scroll and to nested `scrollable` containers (overflow scroll) without requiring always-on full-page capture.
- R5. Recorder scanner in-viewport checks, IntersectionObserver `rootMargin`, and player stage visibility must share one lead-band definition (same configured pixel lead, including defaults).
- R6. Existing continuous and ring-buffer modes, unload shedding caps, and zero synchronous layout/style reads inside live mutation/transition/animation callbacks must remain intact.

### Key Flows

```mermaid
sequenceDiagram
  participant User as A1 scroll
  participant IO as IntersectionObserver lead band
  participant Rec as ReplayRecorder
  participant Wire as Emitted frames
  participant Pl as ReplayPlayer

  User->>IO: Element enters lead band (before viewport)
  IO->>Rec: Dirty / wake dormant / scan slice
  Rec->>Wire: Upserts / shownIds for lead boxes
  Note over Wire: Lookahead still applies; lead content is staged before reveal
  User->>Wire: Later SCROLL at reveal position
  Wire->>Pl: Seek / tick at discrete SCROLL sample
  Pl->>Pl: Folded state already has lead boxes; optional lead pre-mount
  Pl-->>User: Reveal sample shows content; no blank strip
```

### Acceptance Examples

- AE1. **Fast window scroll down a long page.** Given a tall page recorded with default lead settings, when A1 scrolls quickly so new cards enter the viewport each frame, the continuous stream already contains those cards’ boxes (or shownIds) with timestamps at or before the revealing `SCROLL`, and A2’s playback at that reveal timestamp (and immediately after) shows those cards without empty strips.
- AE2. **Reverse scroll.** Given content that left the exact viewport but remained in the lead band, when A1 scrolls back, no full remount upsert storm is required for that content while it stayed warm; A2 sees it immediately.
- AE3. **Nested overflow.** Given a scrollable panel with content below its clip, when A1 scrolls that panel, lead content inside the panel is emitted before it becomes visible in the panel’s clip (causally ordered vs that panel’s `SCROLL`), and A2 at the reveal sample shows that content without blanking.
- AE4. **Hot-path invariant.** Live mutation/transition/animation callbacks still perform zero synchronous `getComputedStyle` / `getBoundingClientRect` reads; lead-band work stays on idle/micro-checkpoint/IO paths.

### Success Criteria

- Manual or automated playback of a fast vertical scroll recording shows no blank ahead-of-viewport band under default lead settings.
- Default lead is at least one viewport height on the scroll axis (or an equivalent shared default documented in options), with `viewportMarginPx` remaining overridable.
- `npm test`, `npm run typecheck`, and `npm run lint` pass; recorder-only and full bundle budgets remain within the repo’s current gates (raise only with justification in the PR).

### Scope Boundaries

**In scope**

- Shared lead-band config and defaults across scanner, recorder IO/dormancy, and player cull.
- Warm retention inside the lead band; nested overflow scroll lead behavior.
- Tests covering AE1–AE4.

**Deferred for later**

- Velocity- or direction-aware asymmetric prefetch.
- StateFolder linear interpolation of window/nested scroll between consecutive `SCROLL` samples.
- Mutation-time patch timestamps unrelated to scroll lead.
- Always-on full document capture / removing dormancy entirely.

**Outside this product's identity**

- Changing lookahead watermark semantics, wire protocol major version, or inspectable DOM replay.

### Dependencies / Assumptions

- `viewportMarginPx` already wires IO `rootMargin` and scanner margin; player currently has no matching option.
- Player scroll is discrete at `SCROLL` event timestamps in `state-folder` (no scroll-position interpolator). Mid-sample seek times keep the previous sample’s scroll offsets. `state.boxes` holds all non-removed boxes regardless of cull; player `isVisible` controls stage DOM mounting (`boxElements` / `[data-box-id]`). v1 treats recorder causal lead + warm retention as the primary fix; player lead pre-mount is optional polish that must not break existing stage-culling / overflow-rebasing tests.
- Nested overflow already emits target-scoped `SCROLL` events. Document-rooted IntersectionObserver clips targets against intermediate overflow ancestors with **0px** margin (`rootMargin` applies only to `root`), and `measureElement` currently tests BCR only against the window band — so nested lead children fail IO-intersect and/or `hasArea` even when dirtied. Nested fix must teach scanner lead-of-ancestor clip and prevent dormancy solely from document-IO non-intersect while still inside a scrollable ancestor’s lead band.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Single lead-band pixel value shared by scanner, recorder, and player** (session-settled product defaults applied). When `viewportMarginPx` is omitted, the effective lead is `max(100, viewportH)` (one viewport height on the vertical axis; avoid widescreen `viewportW` inflation). When the caller sets `viewportMarginPx` explicitly, that value wins after clamping to `>= 0` (tiny explicit values stay tiny). Expose the same option on `ReplayPlayerOptions`. Advances R5.
- KTD2. **Fixed lead band for v1** — document IntersectionObserver keeps uniform `rootMargin: Npx` (not velocity-skewed). On scroll, drain/schedule **targeted** lead work (IO entry drain + nested-descendant dirty), **not** a global `needsSweep` full-tree rescan while IO is installed (that would break pure-scroll zero-patch invariants). Advances R1, R4; defers directional prefetch.
- KTD3. **Dormancy only outside the lead band** — non-intersecting document-IO must not dormant a box that still intersects its enclosing scrollable ancestor’s lead-expanded clip (intersected with the window lead band). Eviction via `maxDormantBoxes` remains the memory backstop. Advances R3, R4.
- KTD4. **Player lead pre-mount is secondary** — prefer keeping exact-clip `isVisible` if expanding it regresses stage-culling / overflow-rebasing tests. If enabled: expand the **document/viewport** clip by the lead margin, and expand an ancestor clip in `walkAnc` **only when `hasBoxScroll(anc)`** (never static `overflow: hidden` non-scrollables). Pin existing tight-boundary / rebasing characterization tests to `viewportMarginPx: 0`. Does **not** require StateFolder scroll interpolation. Advances R2, R5.
- KTD5. **Lead capture before SCROLL in time order (async-safe)** — never run layout scans synchronously inside the live `scroll` listener (`commitPendingScroll` today can run there). From the scroll handler: enqueue targeted dirty work and `scheduleMicroCheckpoint` / idle only. Achieve causal order by (a) back-stamping / splicing lead `PATCH` upserts ahead of the staged `SCROLL` in lookahead inside `pushEvent` / `applyIncrementalScanResult`, and (b) in `drainBoundedDirtyAndForceSettle`, run `drainPendingObservers` + `runDirtyPass` **before** `flushPendingScrollEvents`. Keep global `needsSweep = true` gated on `!intersectionObserver` for window scroll. Advances R1, R6.

### High-Level Technical Design

```mermaid
flowchart LR
  subgraph Record
    M[viewportMarginPx lead]
    S[scanner measureElement margin]
    IO[IO rootMargin]
    D[dormant only if outside lead]
    M --> S
    M --> IO
    IO --> D
  end
  subgraph Playback
    P[player viewportMarginPx]
    V[isVisible expanded clip]
    P --> V
  end
  M -. same default semantics .-> P
```

### Implementation Constraints

- Zero runtime `dependencies` in `package.json`.
- No synchronous layout/style reads in live observer/transition/animation **or scroll** callbacks (R6 / AE4); lead scans stay on idle/micro-checkpoint / `drainBoundedDirtyAndForceSettle`.
- Prefer extending `viewportMarginPx` over a second divergent knob unless player naming clarity requires an alias that documents equivalence.

### Sequencing

1. U1 shared lead default + option wiring  
2. U2 recorder dormancy + scroll-triggered lead scan (incl. nested)  
3. U3 player option + optional lead pre-mount  
4. U4 end-to-end / regression tests  

### Sources & Research

- Local: `src/recorder.ts` (`setupIntersectionObserver`, `handleIntersectionEntries`, `transitionBoxToDormant`, scroll listeners), `src/scanner.ts` (`measureElement` / `viewportMarginPx`), `src/player.ts` (`reconcileAtTime`, `isVisible`), `src/state-folder.ts` (discrete scroll apply), `src/types.ts` (`ReplayRecorderOptions.viewportMarginPx`), tests under `src/tests/recorder.test.ts` (dormant / nested scroll), `src/tests/player.test.ts` (scroll planes). Pattern dossier: research scratch `repo-research.md` (session).
- Institutional learnings: none in `docs/solutions/` (empty).
- External research: skipped — strong local IntersectionObserver / cull patterns.

### Assumptions

- Confirmed scoping call-outs without further redirection: fixed lead band; include nested overflow; keep warm longer inside the lead band.
- One viewport-height default lead is sufficient for typical continuous `scrollThrottleMs` (120ms) gaps; extreme flings that exceed one viewport height per throttle window combined with the 4ms idle slice budget may still outrun a single fixed band — residual risk; callers can raise `viewportMarginPx`.

---

## Implementation Units

### U1. Shared lead-band default and option alignment

- **Goal:** One lead-band definition with a larger safe default, wired through recorder options into scanner + IO, and mirrored on the player options type.
- **Requirements:** R5
- **Dependencies:** none
- **Files:**
  - `src/constants.ts` (optional named default helper or documented default policy)
  - `src/types.ts`
  - `src/recorder.ts` (default resolution)
  - `src/scanner.ts` (consume same resolved margin)
  - `src/tests/codec.test.ts` / option-facing tests as needed
- **Approach:** Resolve effective lead per KTD1 (`explicit !== undefined ? max(0, explicit) : max(100, viewportH)`). Pass resolved value into `scanOpts.viewportMarginPx` and IO `rootMargin`. Add the same option to `ReplayPlayerOptions`. Do not use `max(..., viewportW)` for the implicit vertical default.
- **Patterns to follow:** Existing `viewportMarginPx` defaulting at recorder construction.
- **Test scenarios:**
  - **Happy path:** Constructing a recorder with no margin option yields effective lead `max(100, viewportH)`; IO mock receives matching `rootMargin`.
  - **Edge cases:** Explicit `viewportMarginPx: 20` yields effective lead 20 (existing tests that pass 10|20|50|100 keep those values).
  - **Error / failure paths:** Negative margin clamps to 0.
- **Verification:** Unit tests for default resolution; typecheck clean.

### U2. Recorder lead-band dormancy and scroll-triggered capture

- **Goal:** Emit lead content before viewport entry; keep warm inside the band; cover nested overflow scroll.
- **Requirements:** R1, R3, R4, R6, AE1, AE2, AE3, AE4
- **Dependencies:** U1
- **Files:**
  - `src/recorder.ts`
  - `src/tests/recorder.test.ts`
  - `src/tests/mocks/browser-apis.ts` (IO root / rootMargin assertions if needed)
- **Approach:**
  1. **Window lead:** Keep document IO `rootMargin` = lead; intersecting entries wake/dirty as today.
  2. **Scroll path (no global sweep, no sync scan):** When IO is installed, do **not** set `needsSweep = true` on window scroll. Do **not** call `runDirtyPass` / force-settle from inside the live `scroll` listener. Enqueue only unhydrated (`!hydratedEls.has(el)`) or `pendingExpandElements` candidates; `scheduleMicroCheckpoint` / idle. Nested scroll: bounded BFS that enqueues unhydrated descendants **directly into `dirtyEls`** (visited wrappers alone will not expand children).
  3. **Causal order (KTD5):** Back-stamp / splice lead `T_PATCH` upserts ahead of the staged `SCROLL` in lookahead; in `drainBoundedDirtyAndForceSettle`, `drainPendingObservers` + `runDirtyPass` before `flushPendingScrollEvents`.
  4. **Nested lead (scanner + dormancy):** Update `measureElement` / incremental expansion so descendants of a scrollable ancestor are retained when their BCR intersects that ancestor’s lead-expanded clip ∩ window lead band. `handleIntersectionEntries` must not dormant on viewport-IO non-intersect when the element is inside a retained scrollable ancestor and still within that ancestor’s lead margin. No second IO root in v1.
- **Patterns to follow:** Existing nested scroll tests, dormant eviction via `maxDormantBoxes`, pure-scroll zero-patch expectation.
- **Test scenarios:**
  - **Happy path (AE1):** Element just below viewport but inside lead becomes dirty/upserted; after scroll commit, new lead upserts have `timestamp <=` that scroll’s timestamp.
  - **Edge cases (AE2):** Leaving tight viewport but staying in lead does not emit removal/eviction; reverse scroll shows no forced remount upsert for that id. Pure window scroll of already-hydrated layout still yields zero unexpected patches.
  - **Integration (AE3):** Nested panel scroll emits lead child boxes before they enter the panel clip, causally ordered vs that panel’s `SCROLL`, even when document IO would report non-intersecting.
  - **Error / failure paths (AE4):** Spies confirm zero `getComputedStyle`/`getBoundingClientRect` inside mutation/transition/animation **and scroll** callbacks after the change.
- **Verification:** `npx vitest run src/tests/recorder.test.ts`.

### U3. Player option wiring + optional lead pre-mount

- **Goal:** Mirror lead option on the player; only expand `isVisible` if it does not regress stage virtualization invariants (KTD4).
- **Requirements:** R2, R5, AE1
- **Dependencies:** U1
- **Files:**
  - `src/player.ts`
  - `src/types.ts` (if not finished in U1)
  - `src/tests/player.test.ts`
- **Approach:** Wire `ReplayPlayerOptions.viewportMarginPx` with U1’s resolution policy. Default path may keep exact-clip culling; R2’s must-not-blank-at-reveal is primarily satisfied by U2 (box already in folded state → mounts under exact clip at reveal `SCROLL`). If lead pre-mount ships: expand document clip by lead; in `walkAnc` expand only when `hasBoxScroll(anc)`; pass `viewportMarginPx: 0` in existing tight-boundary / child-rebasing characterization tests; add dedicated lead-mount tests. Assert stage DOM (`boxElements` / `[data-box-id]`), not merely `state.boxes` membership. No StateFolder scroll interpolation.
- **Patterns to follow:** Existing `isVisible` / `computeStageRect` / scroll-plane tests.
- **Test scenarios:**
  - **Happy path:** At the reveal `SCROLL` timestamp, lead-captured box mounts in stage DOM under exact-clip culling.
  - **Edge cases:** Existing virtualization / rebasing tests stay green (`viewportMarginPx: 0` where needed).
  - **Optional pre-mount:** Seek to a discrete pre-reveal `SCROLL` sample whose folded scroll places the box in `(viewportH, viewportH + margin]`; assert it is mounted in stage DOM (still visually clipped by stage overflow).
- **Verification:** `npx vitest run src/tests/player.test.ts`.

### U4. End-to-end scroll lead regression coverage

- **Goal:** Prove recorder→player path has no blank strip at reveal `SCROLL` under fast scroll.
- **Requirements:** R1–R6, AE1–AE4
- **Dependencies:** U2, U3
- **Files:**
  - `src/tests/replay.test.ts` and/or focused recorder+player integration in `src/tests/recorder.test.ts` / `player.test.ts`
- **Approach:** Build a tall fixture, drive scroll samples with lead-sized gaps, export/decode, seek/play at the reveal `SCROLL` timestamp (and optionally a prior sample where scroll places the target in the lead band). Assert lead box ids are in folded state **and** mounted in stage DOM (`[data-box-id]`). No fictional mid-tween scrollY. Assert bundle gates still pass; bump budgets only with measured justification.
- **Test scenarios:**
  - **Happy path:** At reveal scroll sample, lead card is present in folded state and mounted in stage DOM.
  - **Edge cases:** Explicit tiny `viewportMarginPx` still allows cutoff (documents tradeoff) — optional characterization.
  - **Error / failure paths:** Unchanged security/tree-shake gates in `replay.test.ts`.
- **Verification:** `npm test`.

---

## Verification Contract

| Gate | Concrete Command | Applicability | Pass / Exit Criterion |
|---|---|---|---|
| Typecheck | `npm run typecheck` | U1–U4 | Exit 0 |
| Lint | `npm run lint` | U1–U4 | Exit 0 |
| Recorder suite | `npx vitest run src/tests/recorder.test.ts` | U2, U4 | Exit 0; AE1–AE4 covered |
| Player suite | `npx vitest run src/tests/player.test.ts` | U3, U4 | Exit 0; lead cull cases pass |
| Full suite + build | `npm test` | U4 | Exit 0; bundle budgets within configured caps |

---

## Definition of Done

- **Global:** R1–R6 and AE1–AE4 satisfied; Verification Contract all green; abandoned experiments removed from the diff.
- **U1:** Shared default/option documented by tests; recorder and player resolve the same lead policy.
- **U2:** Lead capture + warm dormancy + nested scroll behavior covered by failing-without-fix tests.
- **U3:** Player option wired; exact-clip path keeps existing virtualization tests green (or lead pre-mount covered if shipped).
- **U4:** End-to-end or integration regression for fast scroll blanking is green.
