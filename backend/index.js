import { spawn } from "child_process";
import "dotenv/config";
import express from "express";
import { WebSocketServer } from "ws";
import { SpeechClient } from "@google-cloud/speech";
import ffmpeg from "fluent-ffmpeg";
import { PassThrough } from "stream";
import ffmpegStatic from "ffmpeg-static";
ffmpeg.setFfmpegPath(ffmpegStatic);  

const PORT = process.env.PORT || 8080;
const app = express();

// health endpoint
app.get("/health", (req, res) => res.json({ ok: true }));

// Chunked endpoint 
app.post("/stt/chunk", express.raw({ type: "*/*", limit: "100mb" }), async (req, res) => {
  try {
    if (!req.body || !Buffer.isBuffer(req.body) || req.body.length === 0) {
      console.warn("chunk rejected: empty body");
      return res.status(400).json({ error: "empty-audio" });
    }
    if (!looksLikeWebM(req.body)) {
      console.warn("chunk rejected: missing WebM header");
      return res.status(400).json({ error: "bad-webm" });
    }

    const text = await transcribeOneShot(req.body);
    return res.json({ text: text || "" });
  } catch (e) {
    console.error("chunk-failed:", e?.message || e);
    return res.status(500).json({ error: "chunk-failed" });
  }
});
const server = app.listen(PORT, () => {
  console.log(`HTTP listening on ${PORT}`);
});

// WS streaming
const wss = new WebSocketServer({ server, path: "/stt/stream" });

wss.on("connection", async (socket) => {
  console.log("WS: client connected");

  const client = new SpeechClient();

  // passing config in method call
  const request = {
    config: {
      encoding: "LINEAR16",
      sampleRateHertz: 16000,
      languageCode: "en-US",
      enableAutomaticPunctuation: true
    },
    interimResults: true
  };

  const recognizeStream = client
    .streamingRecognize(request) // sends the first config message
    .on("error", (err) => {
      console.error("google streaming error", err.message);
      safeClose(socket);
    })
    .on("data", (data) => {
      const result = data.results?.[0];
      const alt = result?.alternatives?.[0];
      if (!alt) return;
      const payload = JSON.stringify({
        type: result.isFinal ? "final" : "partial",
        text: alt.transcript || ""
      });
      try { socket.send(payload); } catch {}
    });

  // --- KEEPALIVE against "Audio Timeout Error" 
  const SAMPLE_RATE = 16000;         // must match request.config.sampleRateHertz
  const BYTES_PER_SAMPLE = 2;        // 16-bit PCM
  const SILENCE_MS = 100;            // 100ms of silence
  const SILENCE_CHUNK = Buffer.alloc(SAMPLE_RATE * BYTES_PER_SAMPLE * (SILENCE_MS / 1000)); 
  let lastPCMAt = Date.now();
  const keepAlive = setInterval(() => {
    if (Date.now() - lastPCMAt > 4500) {       
      try { recognizeStream.write(SILENCE_CHUNK); } catch {}
      lastPCMAt = Date.now();
    }
  }, 1000);

  // ffmpeg: webm/opus -> raw 16-bit PCM (s16le), 16kHz mono
  const opusIn = new PassThrough({ highWaterMark: 1 << 20 });
  const pcmOut = new PassThrough({ highWaterMark: 1 << 20 });

  ffmpeg(opusIn)
    .inputOptions("-f", "webm")
    .audioCodec("pcm_s16le")
    .audioFrequency(16000)
    .audioChannels(1)
    .format("s16le") // raw PCM
    .on("start", (cmd) => console.log("ffmpeg start:", cmd))
    .on("error", (err) => {
    const msg = (err && err.message) || String(err);
    if (/Output stream closed/i.test(msg) || /broken pipe/i.test(msg)) {
        // This happens when the client/WS disconnects first; not fatal.
        console.warn("ffmpeg stream ended (downstream closed)");
        return;
    }
    console.error("ffmpeg error:", msg);
    safeClose(socket);
    })
    .pipe(pcmOut, { end: false });

  // write raw PCM buffers into recognizeStream
  pcmOut.on("data", (chunk) => {
    lastPCMAt = Date.now(); // mark activity for keepalive
    const ok = recognizeStream.write(chunk);
    if (!ok) {
      try { pcmOut.pause(); } catch {}
      recognizeStream.once("drain", () => {
        try { pcmOut.resume(); } catch {}
      });
    }
  });

  socket.on("message", (data) => {
    // feed webm/opus chunks into ffmpeg stdin
    opusIn.write(Buffer.from(data));
  });

  socket.on("close", () => {
    try { clearInterval(keepAlive); } catch {}
    try { recognizeStream.end(); } catch {}
    try { opusIn.end(); } catch {}
    try { pcmOut.end(); } catch {}
    console.log("WS: client disconnected");
  });
});

function safeClose(socket) {
  try { socket.close(); } catch {}
}

async function transcribeOneShot(webmBuffer) {
  if (!webmBuffer || webmBuffer.length === 0) {
    throw new Error("empty-input");
  }
  const wavBuffer = await convertToWav(webmBuffer);
  if (!wavBuffer || wavBuffer.length === 0) {
    throw new Error("transcode-empty");
  }

  const client = new SpeechClient();
  const [resp] = await client.recognize({
    audio: { content: wavBuffer.toString("base64") },
    config: {
      encoding: "LINEAR16",
      sampleRateHertz: 16000,
      languageCode: "en-US",
      enableAutomaticPunctuation: true
    }
  });

  const t = resp.results?.map(r => r.alternatives?.[0]?.transcript || "").join("\n") || "";
  return t.trim();
}

function looksLikeWebM(buf) {
  return Buffer.isBuffer(buf) && buf.length > 4 &&
         buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3;
}


function convertToWav(webmBuffer) {
  return new Promise((resolve, reject) => {
    if (!webmBuffer || !Buffer.isBuffer(webmBuffer) || webmBuffer.length === 0) {
      return reject(new Error("empty-input"));
    }

    const args = [
      "-hide_banner", "-loglevel", "error",
      "-f", "webm", "-i", "pipe:0",
      "-vn",
      "-ac", "1", "-ar", "16000", "-acodec", "pcm_s16le",
      "-f", "wav", "pipe:1"
    ];

    const ff = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });

    const out = [];
    const err = [];

    ff.stdout.on("data", d => out.push(d));
    ff.stderr.on("data", d => err.push(d));

    ff.on("close", code => {
      if (code === 0) {
        resolve(Buffer.concat(out));
      } else {
        reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(err).toString()}`));
      }
    });
    ff.stdin.on("error", () => {});
    ff.stdin.end(webmBuffer);
  });
}
