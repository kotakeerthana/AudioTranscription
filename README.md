# Audio Transcription

Capture audio from the **active Chrome tab** and transcribe it in near real-time. Includes **Streaming** (live), **Chunked (30s)** with **auto-fallback**, **offline queueing + auto-sync**, exports, and a clean sidepanel UI.

- **Demo video (2–3 min):** `<ADD_LINK>`
- **Public backend URL:** `<ADD_DEPLOYED_BACKEND_URL>` (use `http://localhost:8080` for local dev)

---

## Table of Contents

- [Features](#features)
- [Architecture](#architecture)
- [Repository Structure](#repository-structure)
- [Setup](#setup)
- [Install the Extension](#install-the-extension)
- [Run the Backend (Local)](#run-the-backend-local)
- [Deploy the Backend](#deploy-the-backend)
- [Configuration](#configuration)
- [Using the App](#using-the-app)
- [Performance](#performance)
- [Known Limitations](#known-limitations)
- [Packaging for Submission](#packaging-for-submission)
- [Security & Privacy](#security--privacy)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## Features

- **Sidepanel UI** (MV3): Start / Pause / Resume / Stop, status pill, connection indicator, session timer
- **Live transcript** with auto-scroll and periodic timestamps
- **Modes**  
  - **Streaming** (lowest latency; provider partials/finals)  
  - **Chunked (30s)** (batch; ~30s + processing)  
  - **Auto fallback** (Streaming → Chunked on instability)
- **Offline queue** (IndexedDB): buffers chunks when offline and **auto-syncs** on reconnect
- **Exports**: Copy to clipboard, **.txt** and **.json** downloads
- **Error handling**: friendly messages, **exponential backoff**, graceful degradation
- **Accessibility**: ARIA live region, keyboard shortcuts (S/P/R/X)
- **UI/UX**: professional dark theme, clear feedback, status badges

> Current build targets **tab audio**. M

---

## Architecture

**PNG:** `docs/architecture.png`  
**Source (Mermaid):** `docs/architecture.mmd`

```mermaid
flowchart TD
  subgraph EXT["Chrome Extension (MV3)"]
    UI["Sidepanel UI"]
    CAP["tabCapture / getDisplayMedia"]
    REC["MediaRecorder (1s / 30s)"]
    NET["WebSocket /stt/stream • HTTP /stt/chunk"]
    IDB["IndexedDB (offline queue)"]
    CFG["chrome.storage.sync (prefs, backendURL)"]
  end

  subgraph BE["Backend (Node/Express)"]
    STREAM["/stt/stream (WS proxy → provider)"]
    CHUNK["/stt/chunk (batch → provider)"]
    HEALTH["/healthz"]
  end

  subgraph STT["Speech Providers"]
    G["Google STT / Gemini"]
    D["Deepgram (fallback)"]
  end

  UI --> CAP --> REC --> NET
  NET --> STREAM --> G --> STREAM
  NET --> CHUNK  --> G --> CHUNK
  REC --> IDB
  IDB --> NET
  BE --> D
```

> Export PNG locally:  
> `npm i -D @mermaid-js/mermaid-cli`  
> `npx mmdc -i docs/architecture.mmd -o docs/architecture.png -b transparent -w 1600 -H 1000`

---

## Repository Structure

```
AudioTranscription/
├─ extension/                 # Chrome extension (manifest, HTML, CSS, JS, icons)
├─ backend/                   # Node backend (Express + WS proxy)
│  ├─ server.js (or index.js)
│  ├─ package.json
│  ├─ .env.example            # committed (template only)
│  ├─ .env                    # NOT committed (real secrets)
│  └─ keys/                   # local key files (NOT committed)
├─ docs/
│  ├─ architecture.mmd
│  └─ architecture.png
├─ reports/
│  ├─ images/
│  │  ├─ streaming-perf.png
│  │  ├─ chunked-perf.png
│  │  ├─ task-manager.png
│  │  └─ task-manager-chunked.png
│  ├─ data/                   # optional JSON metrics
│  └─ performance.md
├─ .gitignore
├─ README.md
└─ (optional) eslint.config.mjs
```

---

## Setup

### Requirements

- **Chrome 88+**
- **Node 18+** (for backend & tooling)

### Secrets (do not commit)

Add to **root `.gitignore`**:

```
node_modules/
dist/
build/
npm-debug.log*

# Secrets
backend/.env
backend/keys/**
*.pem
*.key
*.p12
*.pfx
service-account.json
```

Create **`backend/.env.example`** (template; commit this):

```ini
PORT=8080
CORS_ORIGIN=http://localhost:3000

PRIMARY_PROVIDER=google
FALLBACK_PROVIDER=deepgram

GOOGLE_PROJECT_ID=
GOOGLE_APPLICATION_CREDENTIALS=./service-account.json   # local dev only
GOOGLE_APPLICATION_CREDENTIALS_JSON=                    # hosted: paste JSON string here

DEEPGRAM_API_KEY=
OPENAI_API_KEY=
FIREWORKS_API_KEY=
```

Create **`backend/.env`** (local only; **do not commit**) and fill real values.  
Place your Google service account JSON at `backend/service-account.json` (or use the `*_JSON` env for hosting).

---

## Install the Extension

1. Open `chrome://extensions` and toggle **Developer mode** on.  
2. Click **Load unpacked** → select the **`extension/`** folder (where `manifest.json` lives).  
3. Pin the extension and open the **Sidepanel**.  
4. In the sidepanel settings, set **Backend URL** (e.g., `http://localhost:8080` or your deployed URL).

---

## Run the Backend (Local)

```bash
cd backend
npm install
cp .env.example .env   # fill values
node index.js           # or: npm start
```

Health check: `GET http://localhost:8080/health` → `{"ok": true}`

> **Endpoints**
> - `GET /health` – health probe (200 JSON)  
> - `POST /stt/chunk` – accepts `audio/webm` (Opus), returns `{ text }`  
> - `WS /stt/stream` – streaming proxy → emits `{ type: "partial"|"final", text }`

---


## Configuration

The extension stores settings in **`chrome.storage.sync`** (edited via the sidepanel):

- `backendURL` – where to send `/stt/stream` & `/stt/chunk`
- `timestampIntervalSec` – default **15s** (visual time markers)

---

## Using the App

1. Open a tab that plays audio (e.g., a talk/lecture).  
2. Open the sidepanel, pick **Mode** (Streaming / Chunked / Auto).  
3. Click **Start** → transcript appears (Streaming: live partials/finals; Chunked: ~30s batches).  
4. **Pause/Resume** or **Stop** as needed.  
5. **Export .txt/.json** or **Copy** to save the transcript.

**Shortcuts**  
- **S** – Start  
- **P** – Pause  
- **R** – Resume  
- **X** – Stop

---

## Performance

Full report with screenshots: `reports/performance.md`

**Summary (10-minute runs)**

| Mode      | Avg CPU % | Peak CPU % | Mem Avg (MB) | Mem Peak (MB) | Long Tasks/min | TBT (ms/min) | Offline queued @2m | Flush time (s) |
|-----------|-----------|------------|--------------|---------------|----------------|--------------|--------------------|----------------|
| Streaming | ~0.1      | ~0.3       | ~84          | ~85           | ≈0             | ≈0–5         | —                  | —              |
| Chunked   | ~0.6      | ~1.2       | ~71          | ~75           | ≈1             | ≈5–10        | **2**              | ~6–10          |

- CPU/Memory from Chrome **Task Manager**
- Long tasks/TBT from DevTools **Performance** captures
- Offline queue demo shows **queued: 2** and quick **flush after reconnect**

---

## Known Limitations

- **Microphone capture disabled** in this build (tab audio only)  
- Streaming timestamps are provider-driven (not fixed every X seconds)  
- Chunked mode has **~30s + processing** latency by design  
- Some DRM/protected tabs may restrict audio capture

---

## Packaging for Submission

1. **Extension ZIP**  
   - Bump `"version"` in `extension/manifest.json`.  
   - Zip the **`extension/`** folder → `twinmind-transcriber-<version>.zip`.  
   - Attach to a **GitHub Release** or share via Drive/Dropbox.

2. **Docs**  
   - `docs/architecture.png` (PNG exported from Mermaid)  
   - `reports/performance.md` + screenshots in `reports/images/`

3. **README**  
   - This file with **Demo link**, **Setup**, **Install**, **Run backend**, **Performance**, **Known limitations**.

---

## Security & Privacy

- No provider keys in the extension; credentials are **server-side only**.  
- Audio blobs/frames are transmitted to your backend and onward to the STT provider; nothing is stored client-side beyond transient offline queue (IndexedDB) for retry.  

---

## Troubleshooting

- **No transcript appears**  
  - Check **Backend URL** in the sidepanel.  
  - Verify `GET /health` returns `{"ok": true}`.  
  - See DevTools Console (sidepanel) for errors.

- **“tabCapture failed”**  
  - Some tabs (e.g., DRM video) may block capture. Try another tab or allow screen-audio via `getDisplayMedia`.

- **CORS error**  
  - Add your extension origin to the backend’s CORS allowlist (`CORS_ORIGIN`), or use `"*"` during local dev.

- **Offline test doesn’t queue**  
  - Ensure offline queue (IndexedDB) code is included and `sendChunk` enqueues on failure; reconnect to trigger auto-sync.

---

## Linting 

- ESLint config (flat) can live at `eslint.config.mjs` or `backend/eslint.config.mjs`.  
- Run from backend:  
  ```bash
  cd backend
  npx eslint . --max-warnings=0
  ```
---

## License

MIT
