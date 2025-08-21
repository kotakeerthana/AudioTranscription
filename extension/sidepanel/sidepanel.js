import { expoBackoff } from "../lib/backoff.js";
import { addChunk, getChunks, deleteChunks } from "../lib/idb.js";

const ui = {
  start: document.getElementById("startBtn"),
  pause: document.getElementById("pauseBtn"),
  resume: document.getElementById("resumeBtn"),
  stop: document.getElementById("stopBtn"),
  exportTxt: document.getElementById("exportTxt"),
  exportJson: document.getElementById("exportJson"),
  copy: document.getElementById("copyBtn"),
  modeSelect: document.getElementById("modeSelect"),
  recDot: document.getElementById("rec-dot"),
  status: document.getElementById("status-text"),
  tabTitle: document.getElementById("tabTitle"),
  timer: document.getElementById("timer"),
  conn: document.getElementById("conn"),
  badgeTab: document.getElementById("badgeTab"),
  text: document.getElementById("text")
};
const metrics = { samples: [], start: 0 };
let perfInterval = null;
const streamCommitEverySec = 10;   // <- change cadence here
let streamCommitTimer = null;
let lastCommitMs = 0;

let mediaStream = null;
let recording = false;
let paused = false;
let startTs = null;
let timerInt = null;
let switchingMode = false;
let chunkPaused = false;
let stopping = false;
let queueCount = 0;           
let isFlushing = false;       
let flushTimer = null;      
let flushBackoffMs = 0;       
let connStatus = "disconnected"; 
const MAX_QUEUE_ITEMS = 200;  
let recTab = null;
let wsTab = null;
let chunkRotateTimerTab = null;

let bufferText = "";
let paragraph = "";
let tsPending = false;
let tsToPrint = "";
let tsShownInUI = false;
let ws = null;
let networkOnline = navigator.onLine;
let currentMode = "idle";
window.addEventListener("online", () => networkOnline = true);
window.addEventListener("offline", () => networkOnline = false);

const state = {
  mode: "auto",
  backendURL: "http://localhost:8080",
  deepgramKey: "",
  timestampIntervalSec: 10
};



async function init() {

  const stored = await chrome.storage.sync.get(["mode","backendURL","deepgramKey","timestampIntervalSec"]);
  Object.assign(state, {
    mode: stored.mode || state.mode,
    backendURL: stored.backendURL || state.backendURL,
    deepgramKey: stored.deepgramKey || state.deepgramKey,
    timestampIntervalSec: stored.timestampIntervalSec ?? state.timestampIntervalSec
  });
  ui.modeSelect.value = state.mode;

  const { tabId, title } = await sendMessagePromise({ type: "GET_ACTIVE_TAB" });
  ui.tabTitle.textContent = title || "Current tab";

  window.addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() === "s") ui.start.click();
    if (e.key.toLowerCase() === "p") ui.pause.click();
    if (e.key.toLowerCase() === "r") ui.resume.click();
    if (e.key.toLowerCase() === "x") ui.stop.click();
  });

  ui.modeSelect.onchange = async () => {
    if (recording) {
      ui.modeSelect.value = state.mode;
      appendText("\n[Stop recording to change mode]\n");
      return;
    }
    state.mode = ui.modeSelect.value;
    await chrome.storage.sync.set({ mode: state.mode });
  };

  ui.start.onclick = start;
  ui.pause.onclick = pause;
  ui.resume.onclick = resume;
  ui.stop.onclick = stop;
  ui.copy.onclick = copyTranscript;
  ui.exportTxt.onclick = () => exportFile("txt");
  ui.exportJson.onclick = () => exportFile("json");

  setStatus("Idle");
  setConn("disconnected");
  tickTimer(0);
  // Initialize queue counter from IndexedDB 
  initQueueCount();

  // Auto-flush when network comes back
  window.addEventListener("online", () => {
    networkOnline = true;
    scheduleFlushQueue(0); // flush ASAP
  });
  window.addEventListener("offline", () => {
    networkOnline = false;
    setConn("offline");
  });
}

function scheduleFlushQueue(delayMs = 0) {
  try { if (flushTimer) clearTimeout(flushTimer); } catch {}
  flushTimer = setTimeout(flushOfflineQueueWithBackoff, delayMs);
}

async function flushOfflineQueueWithBackoff() {
  if (isFlushing || !networkOnline) return;
  isFlushing = true;

  try {
    const before = queueCount;
    await flushOfflineQueue();         // uses  existing function
    const sent = Math.max(0, before - queueCount);

    if (queueCount > 0) {
      // some items remain — back off and try again
      flushBackoffMs = Math.min(flushBackoffMs ? flushBackoffMs * 2 : 5000, 120000);
      scheduleFlushQueue(flushBackoffMs);
      setConn(`connected (retry in ${Math.round(flushBackoffMs/1000)}s)`);
    } else {
      // cleared
      flushBackoffMs = 0;
      setConn("connected");
    }
  } catch {
    // unexpected error — back off and retry
    flushBackoffMs = Math.min(flushBackoffMs ? flushBackoffMs * 2 : 5000, 120000);
    scheduleFlushQueue(flushBackoffMs);
  } finally {
    isFlushing = false;
  }
}

async function initQueueCount() {
  try {
    const items = await getChunks(1000);
    queueCount = items.length;
    updateConnBadge();
  } catch {
  }
}

function sampleOnce() {
  const used = performance.memory
    ? Math.round(performance.memory.usedJSHeapSize / 1048576)
    : null; // Chrome-only
  metrics.samples.push({
    t: Date.now(),
    mode: (window.currentMode || 'idle'),
    usedMB: used,
    queued: (typeof queueCount === 'number' ? queueCount : null),
  });
}

function startMetrics() {
  metrics.samples = [];
  metrics.start = Date.now();
  perfInterval = setInterval(sampleOnce, 1000); // 1 Hz
}

function stopMetrics() {
  try { clearInterval(perfInterval); } catch {}
  perfInterval = null;
}

async function exportPerfJSON() {
  const data = {
    duration_s: Math.round((Date.now() - metrics.start)/1000),
    samples: metrics.samples
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'performance-report.json'; a.click();
  URL.revokeObjectURL(url);
}

function setStatus(s) { ui.status.textContent = s; }
function setRec(on) { ui.recDot.classList.toggle("on", on); }

function tickTimer(seconds) {
  const mm = String(Math.floor(seconds/60)).padStart(2,"0");
  const ss = String(seconds%60).padStart(2,"0");
  ui.timer.textContent = `${mm}:${ss}`;
}

function humanTs() {
  const elapsed = Math.floor((Date.now() - startTs) / 1000);
  if (elapsed > 0 && elapsed % state.timestampIntervalSec === 0) {
    if (!tsPending) {
      tsPending = true;
      tsToPrint = ui.timer.textContent;
      tsShownInUI = false;
    }
  }
}
function setConn(s) {
  connStatus = s;
  updateConnBadge();
}

function updateConnBadge() {
  const extra = queueCount > 0 ? ` • queued: ${queueCount}` : "";
  ui.conn.textContent = `${connStatus}${extra}`;
}

// optional badge update
function updateChannelBadges() {
  if (ui.badgeTab) ui.badgeTab.style.display = "inline";
}

function appendText(t) {
  if (tsPending && tsToPrint) {
    bufferText += `\n[${tsToPrint}] `;
    tsPending = false;
    tsShownInUI = false;
    tsToPrint = "";
  }
  bufferText += t;
  ui.text.textContent = bufferText;
  scrollToBottom();
}

function renderPartial(t) {
  const stamp = (tsPending || tsShownInUI) && tsToPrint ? `\n[${tsToPrint}] ` : "";
  if (tsPending && !tsShownInUI) tsShownInUI = true;

  const current = bufferText.endsWith(paragraph)
    ? bufferText.slice(0, -paragraph.length)
    : bufferText;

  paragraph = stamp + t;
  ui.text.textContent = current + paragraph;
  scrollToBottom();

}

function scrollToBottom() {
  const scroller = document.getElementById('transcript') || ui.text.parentElement;
  if (!scroller) return;
  scroller.scrollTop = scroller.scrollHeight;
}

function createRecorder(stream, timesliceMs, onData) {
  const mr = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus", bitsPerSecond: 128000 });
  if (onData) mr.ondataavailable = onData;
  mr.start(timesliceMs);
  return mr;
}

async function enterStreaming() {
  await stopStreaming();

  // TAB streaming
  wsTab = await connectStreamingWS(state.mode === "auto");
  if (!wsTab && state.mode === "auto") {
    await enterChunked("stream unavailable");
    return;
  }

  if (wsTab) {
    wsTab.onmessage = (ev) => handleStreamingMessage(ev, "TAB");
    wsTab.onclose = async () => {
      setConn("disconnected");
      if (state.mode === "auto" && recording && !switchingMode && currentMode !== "chunked") {
        await enterChunked("stream closed");
      }
    };
    wsTab.onerror = async () => {
      if (state.mode === "auto" && recording && !switchingMode && currentMode !== "chunked") {
        await enterChunked("stream error");
      }
    };
  }
  setConn("connected");

  // Recorder for TAB 
  recTab = createRecorder(mediaStream, 1000, async (ev) => {
    if (!ev.data || ev.data.size === 0) return;
    const buf = await ev.data.arrayBuffer();
    if (wsTab?.readyState === 1) wsTab.send(buf);
    else if (state.mode === "auto" && recording && !switchingMode && currentMode !== "chunked") {
      await enterChunked("stream unstable");
    }
  });

  currentMode = "streaming";
  setStatus(state.mode === "auto" ? "Streaming (Auto)" : "Streaming");
  updateChannelBadges();
}

async function queueChunk(blob, meta = {}) {
  //simple cap to avoid unbounded growth
  try {
    const snapshot = await getChunks(MAX_QUEUE_ITEMS + 50);
    if (snapshot.length >= MAX_QUEUE_ITEMS) {
      // Drop the oldest overflow items 
      const overflow = snapshot.length - MAX_QUEUE_ITEMS + 1;
      const toDrop = snapshot.slice(0, overflow).map(i => i.id);
      if (toDrop.length) await deleteChunks(toDrop);
      queueCount = Math.max(0, snapshot.length - toDrop.length) + 1;
    }
    else {
       queueCount = snapshot.length + 1;
     }

  } catch { /* ignore */ }

  await addChunk(blob, meta);
  queueCount++;
  updateConnBadge();
  appendText("\n[queued for offline sync]\n");
}

async function enterChunked(reason = "") {
  await stopStreaming();

  if (chunkRotateTimerTab) { clearTimeout(chunkRotateTimerTab); chunkRotateTimerTab = null; }

  await startChunkWindowFor("TAB", mediaStream, (id) => chunkRotateTimerTab = id);

  currentMode = "chunked";
  setConn("chunking");
  setStatus(state.mode === "auto" ? `Chunked (Auto${reason ? ": " + reason : ""})` : "Recording (30s chunks)");
  if (reason) appendText(`\n[switched to Chunked: ${reason}]\n`);
  updateChannelBadges();
}

async function startChunkWindowFor(label, stream, setTimer) {
  if (!stream) return;

  try {
    if (label === "TAB" && chunkRotateTimerTab) { clearTimeout(chunkRotateTimerTab); chunkRotateTimerTab = null; }
  } catch {}

  const rec = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus", bitsPerSecond: 128000 });
  let parts = [];

  rec.ondataavailable = (ev) => {
    if (ev.data && ev.data.size) parts.push(ev.data);
  };

  rec.onstop = async () => {
    if (parts.length) {
      const blob = new Blob(parts, { type: "audio/webm;codecs=opus" });
      parts = [];
      const { ok, drop } = await sendChunk(blob, label);
      if (!ok && !drop) {
        await queueChunk(blob, { note: "offline or failed", label });
      }
    }

    if (recording && !stopping && (state.mode === "chunked" || currentMode === "chunked")) {
      await startChunkWindowFor(label, stream, setTimer);
    }
  };

  rec.start();
  const timerId = setTimeout(() => { try { rec.stop(); } catch {} }, 30000);

  if (label === "TAB") chunkRotateTimerTab = timerId;

  if (typeof setTimer === "function") {
    try { setTimer(timerId); } catch {}
  }

  if (label === "TAB") recTab = rec;
}

async function connectStreamingWS(allowFallback) {
  let wsConn = null;
  let connected = false;

  let attempt = 0;
  for (const delay of expoBackoff(3, 300)) {
    attempt++;
    try {
      wsConn = new WebSocket(`${state.backendURL.replace(/\/+$/,'')}/stt/stream`);
      wsConn.binaryType = "arraybuffer";
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("WS timeout")), 5000);
        wsConn.onopen = () => { clearTimeout(t); resolve(); };
        wsConn.onerror = e => { clearTimeout(t); reject(e); };
      });
      connected = true;
      break;
    } catch (e) {
      setConn(`retry ${attempt}/3 in ${delay}ms`);
      await sleep(delay);
    }
  }

  if (connected) return wsConn;

  if (allowFallback && state.deepgramKey) {
    let dgAttempt = 0;
    for (const delay of expoBackoff(3, 300)) {
      dgAttempt++;
      try {
        const params = new URLSearchParams({ model: "nova-2", smart_format: "true", interim_results: "true", encoding: "opus", sample_rate: "48000" });
        wsConn = new WebSocket(`wss://api.deepgram.com/v1/listen?${params.toString()}`, ["token", state.deepgramKey]);
        wsConn.binaryType = "arraybuffer";
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("DG timeout")), 5000);
          wsConn.onopen = () => { clearTimeout(t); resolve(); };
          wsConn.onerror = e => { clearTimeout(t); reject(e); };
        });
        return wsConn;
      } catch {
        setConn(`fallback retry ${dgAttempt}/3 in ${delay}ms`);
        await sleep(delay);
      }
    }
  }

  return null;
}

function handleStreamingMessage(ev, label) {
  const prefix = '';

  try {
    const msg = JSON.parse(ev.data);
    if (msg && typeof msg.text === "string") {
      if (msg.type === "partial") {
        // Show partials for TAB
        if (label === "TAB" && msg.text) {
          renderPartial(msg.text);
        }
      } else {
        if (msg.text) appendText(msg.text + "\n");
        paragraph = "";
      }
      return;
    }
  } catch { /* fall through to Deepgram parsing */ }

  // Deepgram JSON
  const dg = safeParse(ev.data);
  const t = dg?.channel?.alternatives?.[0]?.transcript;
  if (typeof t === "string" && t.length) {
    if (dg.is_final) {
      appendText( t + "\n");
      paragraph = "";
    } else if (label === "TAB") {
      renderPartial(t);
    }
  }
}

async function start() {
  if (recording) return;

  switchingMode = false;
  stopping = false;
  try { if (timerInt) clearInterval(timerInt); } catch {}
  await cleanupStream();

  setStatus("Starting…");
  setConn("connecting");
  setRec(false);

  // 1) Acquire TAB audio
  try {
    mediaStream = await new Promise((resolve, reject) => {
      chrome.tabCapture.capture({ audio: true, video: false }, (stream) => {
        if (chrome.runtime.lastError || !stream) {
          reject(chrome.runtime.lastError || new Error("tabCapture failed"));
        } else {
          resolve(stream);
        }
      });
    });
  } catch {
    try {
      const ds = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      ds.getVideoTracks().forEach(t => t.stop());
      mediaStream = ds;
    } catch (e2) {
      appendText(`\n[Tab] Could not capture tab audio: ${e2?.message || 'unknown error'}\n`);
      setStatus("Idle");
      setConn("disconnected");
      return;
    }
  }

  // 2) Choose mode
  try {
    if (state.mode === "streaming" || state.mode === "auto") {
      await enterStreaming();
    } else {
      await enterChunked();
    }
  } catch (e) {
    appendText(`\n[!] Failed to start in ${state.mode} mode: ${e?.message || e}\n`);
    try { await enterChunked("failed to start"); } catch {}
  }

  // 3) UI + timers
  startTs = Date.now();
  timerInt = setInterval(() => {
    const secs = Math.floor((Date.now() - startTs) / 1000);
    tickTimer(secs);
    if (typeof humanTs === "function") humanTs();
  }, 1000);

  recording = true;
  paused = false;
  ui.start.disabled = true;
  ui.pause.disabled = false;
  ui.resume.disabled = true;
  ui.stop.disabled = false;
  setRec(true);
  setStatus("Recording");

  updateChannelBadges();
  if (networkOnline) scheduleFlushQueue(0);

}

async function pause() {
  if (!recording || paused) return;

  if (currentMode === "streaming") {
    try { if (recTab && recTab.state !== "inactive") recTab.pause(); } catch {}
  } else if (currentMode === "chunked") {
    try { if (chunkRotateTimerTab) { clearTimeout(chunkRotateTimerTab); chunkRotateTimerTab = null; } } catch {}
    try { if (recTab && recTab.state !== "inactive") recTab.stop(); } catch {}
  }

  paused = true;
  ui.pause.disabled = true;
  ui.resume.disabled = false;
  setStatus("Paused");
  setRec(false);
}

async function resume() {
  if (!recording || !paused) return;

  if (currentMode === "streaming") {
    try { if (recTab && recTab.state === "paused") recTab.resume(); } catch {}
  } else if (currentMode === "chunked") {
    await startChunkWindowFor("TAB", mediaStream, (id) => { chunkRotateTimerTab = id; });
  }

  paused = false;
  ui.pause.disabled = false;
  ui.resume.disabled = true;
  setStatus("Recording");
  setRec(true);
}

async function stop() {
  if (!recording) return;

  stopping = true;
  setStatus("Stopping…");
  setRec(false);

  try { if (typeof chunkRotateTimerTab !== "undefined" && chunkRotateTimerTab) { clearTimeout(chunkRotateTimerTab); chunkRotateTimerTab = null; } } catch {}

  const stopOne = (rec) => {
    if (!rec || rec.state === 'inactive') return Promise.resolve();
    return new Promise(resolve => {
      try {
        rec.addEventListener('stop', resolve, { once: true });
        rec.stop();
      } catch { resolve(); }
    });
  };

  const stops = [];
  if (typeof recTab !== "undefined") stops.push(stopOne(recTab));

  await Promise.all(stops);
  await stopStreaming();

  if (currentMode === "chunked" || state.mode === "chunked") {
    await flushOfflineQueue();
  }

  await cleanupStream();
  try { clearInterval(timerInt); } catch {}
  tickTimer(0);

  recording = false;
  paused = false;
  switchingMode = false;
  stopping = false;
  currentMode = "idle";

  try { recTab = null; } catch {}

  ui.start.disabled = false;
  ui.pause.disabled = true;
  ui.resume.disabled = true;
  ui.stop.disabled = true;

  setStatus("Stopped");
}
const _start = start;
start = async function(...args) {
  startMetrics();
  return _start.apply(this, args);
};

const _stop = stop;
stop = async function(...args) {
  const result = await _stop.apply(this, args);
  stopMetrics();
  return result;
};

async function cleanupStream() {
  [mediaStream].forEach(stream => {
    if (stream) {
      stream.getTracks().forEach(t => t.stop());
    }
  });
  mediaStream = null;
}

async function stopStreaming() {
  for (const s of [ws, wsTab]) {
  try { if (s && s.readyState <= 1) s.close(); } catch {}
  }
  ws = null; wsTab = null;
}

async function sendChunk(blob, label = null) {
  if (!networkOnline) return { ok: false, drop: false };
  const prefix = '';

  let attempt = 0;
  for (const delay of expoBackoff(3, 300)) {
    attempt++;
    try {
      const url = `${state.backendURL.replace(/\/+$/,'')}/stt/chunk`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "audio/webm" },
        body: blob
      });

      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data?.text) appendText(data.text + "\n");
        return { ok: true, drop: true };
      } else {
        const info = await res.json().catch(() => ({}));
        appendText(`\\n[server rejected chunk: ${info?.error || 'bad-request'}]\\n`);
        return { ok: false, drop: true };
      }
    } catch (e) {
      if (attempt < 3) {
        setConn(`retry ${attempt}/3 in ${delay}ms`);
        await sleep(delay);
        continue;
      }
    }
  }

  if (state.deepgramKey) {
    try {
      const res = await fetch("https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true", {
        method: "POST",
        headers: { "Authorization": `Token ${state.deepgramKey}` },
        body: blob
      });
      const j = await res.json().catch(() => ({}));
      const t = j?.results?.channels?.[0]?.alternatives?.[0]?.transcript;
      if (t) {
        appendText(t + "\n");
        return { ok: true, drop: true };
      }
      return { ok: false, drop: true };
    } catch {/* ignore */}
  }

  return { ok: false, drop: false };
}

async function flushOfflineQueue() {
  const items = await getChunks(50);
  if (items.length === 0) return;
  appendText(`\n[replaying ${items.length} queued chunk(s)]\n`);

  const toDelete = [];
  for (const it of items) {
    const { ok, drop } = await sendChunk(it.blob, it.label || null);
    if (ok || drop) toDelete.push(it.id);
  }
    if (toDelete.length) {
    await deleteChunks(toDelete);           // <-- actually remove from IndexedDB
    queueCount = Math.max(0, queueCount - toDelete.length);
    updateConnBadge();
  }
  // If anything remains, schedule another pass soon
  if (queueCount > 0) {
    scheduleFlushQueue(1500);
  } else {
    setConn("connected");
  }
   if (items.length === 50) {
    scheduleFlushQueue(1500);
  }
}

async function copyTranscript() {
  await navigator.clipboard.writeText(ui.text.textContent);
}

function exportFile(kind) {
  const content = ui.text.textContent;
  const data = (kind === "json")
    ? JSON.stringify({ transcript: content, createdAt: new Date().toISOString() }, null, 2)
    : content;
  const blob = new Blob([data], { type: kind === "json" ? "application/json" : "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `transcript.${kind}`;
  a.click();
  URL.revokeObjectURL(url);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function safeParse(j) { try { return JSON.parse(j); } catch { return null; } }
function sendMessagePromise(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
}

init();