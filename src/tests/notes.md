# Testing Notes

## Rules

- All unit and integration test suites live in `src/tests/*.test.ts` with reusable typed mocks in `src/tests/mocks/`.
- Every `it(...)` block follows Visual AAA (`// Arrange`, `// Act`, `// Assert` separated by blank lines) and maintains zero shared mutable state across tests.
- All test files and mock files inside `src/tests/` are linted by `eslint.config.js` (`radixxko-format` 4-space Allman braces, padded parens, aligned colons, zero keyword spacing on `if`/`for`/`while`/`catch`, blank lines before `if`/`for`/`while`/`return`, no trailing commas) and typechecked by `tsconfig.typecheck.json` (`strict`, `noUnusedLocals`, `noUnusedParameters`).
- Tear down every `ReplayRecorder` (`recorder.stop()`), `ReplayPlayer` (`player.destroy()`), fake timer (`vi.useRealTimers()`), and global mock (`restore()`, `vi.restoreAllMocks()`) inside `afterEach`.
- Assert `Blob` MIME types using `blob.type.startsWith('application/json')` rather than exact equality because runtimes may append `;charset=utf-8`.

## Anti-Patterns

- Never perform live network requests; route all `fetch` and `navigator.sendBeacon` calls through `createTransportSpies()` in `src/tests/mocks/browser-apis.ts`.
- Never assert on `#private` class fields, rely on `window.CSS.escape` in `jsdom@26`, or query retired inspectable stage attributes (`[data-selector]`, `[data-orig-id]`, or passive `classNames`); `ReplayPlayer` mounts its stage and toolbar inside an open `ShadowRoot` (`player.shadowRoot`), so resolve rendered stage boxes and controls via `player.shadowRoot.querySelector(...)` (`[data-box-id="<id>"]`) rather than the light-DOM host container.
- Never mutate `window`, `document.head`, `URL.createObjectURL`, `Worker`, `requestIdleCallback`, `CompressionStream`, `DecompressionStream`, or `console.error` without restoring the original bindings in `afterEach`.
- Never pipe binary or gzip data via `Blob.prototype.stream()` or `new Response(blob)` in Vitest (`jsdom@26`'s `Blob` lacks `.stream()` and `.arrayBuffer()` and silently coerces `new Response(blob)` to `"[object Blob]"`). Always pipe `Uint8Array` directly through `CompressionStream('gzip')` / `DecompressionStream('gzip')` `writable.getWriter()` and `readable.getReader()`, and read `Blob` inputs via `blob.arrayBuffer()` with `FileReader.readAsArrayBuffer` fallback.

## Mocking Conventions

- `jsdom@26` returns `0` for `offsetWidth`, `offsetHeight`, and `getBoundingClientRect()` unless stubbed or backed by inline `left`/`top`/`width`/`height` fallback; use `mockElementLayout()` from `src/tests/mocks/browser-apis.ts` when testing nested padding edges, transforms, and viewport intersection.
- `jsdom@26` does not implement `Worker`, `IntersectionObserver`, `ResizeObserver`, `requestIdleCallback`, `Element.prototype.animate`, `Element.prototype.getAnimations`, or `HTMLCanvasElement.prototype.toDataURL`; install deterministic typed doubles (`installMockWorker()`, `installMockIdleCallback()`, `installMockIntersectionObserver()`, `installMockResizeObserver()`) from `src/tests/mocks/browser-apis.ts` per test.
- Drive protocol `v: 3` budgeted dirty-element slices deterministically via `installMockIdleCallback()` (`flushNext` / `flushAll`), and stub `Element.prototype.matches(':hover')` + `window.getComputedStyle` or `Element.prototype.getAnimations` when exercising lazy computed `:hover` resets and active CSS `@keyframes` loop enrollment in `jsdom@26`.
- Assert binary / gzipped HTTP and beacon payloads via `CapturedFetchCall.bodyBytes` and `CapturedBeaconCall.bodyBytes` from `createTransportSpies()` (avoid `TextDecoder`-decoded `bodyText` for binary bodies), use `stubCompressionStreams()` from `src/tests/mocks/browser-apis.ts` to test `CompressionStream` / `DecompressionStream` unavailability or deterministic fake-timer delays, and use `readShadowComputedStyle()` from `src/tests/mocks/browser-apis.ts` when asserting CSS cascade rules inside `player.shadowRoot` (`jsdom@26` `window.getComputedStyle` ignores `ShadowRoot` `<style>` sheets).
