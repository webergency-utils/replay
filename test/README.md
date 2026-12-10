# Replay End-to-End Test Harness

Dve oddelené stránky pre čisté E2E testovanie nahrávania (`Record` SDK) a prehrávania uložených session zo servera (`ReplayPlayer`):

- **`http://localhost:3000/test/record.html`** — nahrávaná stránka (z `frontend/examples/index.html` + `new Record()`). Obsahuje horný ovládací panel s `data-replay-ignore="true"` pre konfiguráciu SDK, štart/stop nahrávania, `setUserID`, `setMetadata`, `history.pushState` a `fetch()` / `XHR` test.
- **`http://localhost:3000/test/`** (`test/index.html`) — čistý prehrávač uložených nahrávok zo servera (bez nahrávania). Zobrazuje zoznam session z `GET <endPoint>/sessions`, veľký `ReplayPlayer` stage a záložky `Metadata / Browser / Device`, `Pages` a `Network Requests`.

## Quick Start / Rýchly štart

1. **Build frontend SDK** *(already built / už zbuildované)*:
   ```bash
   cd frontend && npm run build
   ```

2. **Start backend server** *(vyžaduje bežiace MongoDB / requires running MongoDB)*:
   ```bash
   cd server && cp .env.example .env && npm run dev
   ```
   Server beží predvolene na `http://localhost:4000` (`/api/replay/*`).

3. **Serve repo root & open both pages** *(z koreňa repozitára / from repo root)*:
   ```bash
   npx serve .
   # 1) Recorded page: http://localhost:3000/test/record.html
   # 2) Playback viewer: http://localhost:3000/test/
   ```
   alebo / or:
   ```bash
   python3 -m http.server 4173
   # 1) Recorded page: http://127.0.0.1:4173/test/record.html
   # 2) Playback viewer: http://127.0.0.1:4173/test/
   ```

## Čo otestovať / What to Test

1. **Na `test/record.html` (Recorded Page)**:
   - V hornom `data-replay-ignore="true"` paneli klikni **Init** → **Start** (`POST /session/start`).
   - Otestuj **setUserID** a **setMetadata** (`POST /session/identify`).
   - Otestuj **pushState** tlačidlá (`POST /session/page`) a **fetch() / XHR** tlačidlá (`recordRequests: true`).
   - Interaguj so stránkou: UX Flaw Critique Lab (R11/R12), `div#box > div#wrap > div#test`, `Toggle Layout Shift Banner`, 5s fade & motion loop, nested scroll, formuláre (`mask` vs `clearText`, password vždy zamaskovaný) a error triggery.
   - Klikni **Stop** (`POST /session/chunk` + `POST /session/end`).

2. **Na `test/index.html` (Playback Viewer)**:
   - Klikni **Refresh Sessions** (voliteľne filtruj podľa `userId`).
   - Vyber session v ľavom paneli — `ReplayPlayer` rozbalí gzip chunky (`chunkGzBase64` → `Uint8Array`) a prehrá nahrávku bez ovládacieho panela.
   - Skontroluj záložky **Metadata / Browser / Device**, **Pages** a **Network Requests**.
