// Runs in its own process (started by video.js) so that nothing in here — the
// video encoder, the media connection, a crash in a native add-on — can take
// the main app, and with it the account's online status, down.
//
// Two jobs, chosen by the first message from the parent:
//   "prepare" — turn the source video into a small looping-friendly file, once.
//   "start"   — connect to Discord's media servers and stream that file on a loop.
//
// It never sees the account token. Gateway messages go through the parent.
const { spawn } = require("child_process");
const crypto = require("crypto");
const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");

const FFMPEG = process.env.VIDEO_FFMPEG || "ffmpeg";
const LIB = process.env.VIDEO_LIB || "@dank074/discord-video-stream";
const num = (value, fallback) => (Number.isFinite(+value) && +value > 0 ? +value : fallback);
const VOICE_TIMEOUT = num(process.env.VIDEO_VOICE_TIMEOUT, 30000);
const STREAM_TIMEOUT = num(process.env.VIDEO_STREAM_TIMEOUT, 30000);
const ALIVE_EVERY = num(process.env.VIDEO_ALIVE_EVERY, 20000);

const clip = (text, max = 300) => {
  const s = String(text).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};
const errText = (err) => clip(err && err.message ? err.message : err);

function send(message) {
  return new Promise((resolve) => {
    if (!process.connected) return resolve();
    try {
      process.send(message, () => resolve());
    } catch {
      resolve();
    }
  });
}
const say = (text) => send({ type: "log", text: clip(text) });

let ending = false;
let stage = "starting";
// Reports why this run failed and ends the process. "fatal" means trying again
// cannot help (for example: ffmpeg is not installed).
async function fail(text, fatal = false) {
  if (ending) return;
  ending = true;
  await send({ type: "error", text: clip(text), fatal, stage });
  cleanup();
  setTimeout(() => process.exit(1), 200);
}

// ---------------------------------------------------------------------------
// Prepare: source video → one file that can be streamed without re-encoding
// ---------------------------------------------------------------------------
function cacheName(job) {
  const key = [job.source, job.height, job.fps, job.bitrate, "v1"].join("|");
  return `video-${crypto.createHash("sha1").update(key).digest("hex").slice(0, 16)}.mkv`;
}

function run(command, args, onLine) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    } catch (err) {
      return resolve({ code: -1, missing: err.code === "ENOENT", tail: errText(err) });
    }
    const tail = [];
    let rest = "";
    child.stderr.on("data", (chunk) => {
      const lines = (rest + chunk).split(/\r?\n|\r/);
      rest = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        tail.push(line.trim());
        if (tail.length > 6) tail.shift();
        if (onLine) onLine(line.trim());
      }
    });
    child.on("error", (err) => resolve({ code: -1, missing: err.code === "ENOENT", tail: errText(err) }));
    child.on("close", (code, signal) =>
      resolve({
        code,
        tail: signal ? `ffmpeg was stopped by the system (${signal}) — the server may be short of memory` : tail.join(" | "),
      })
    );
  });
}

async function prepare(job) {
  stage = "preparing";
  fs.mkdirSync(job.cacheDir, { recursive: true });
  const file = path.join(job.cacheDir, cacheName(job));
  // Older versions of the file (other video, other settings) are not needed.
  for (const name of fs.readdirSync(job.cacheDir)) {
    if (/^video-[0-9a-f]{16}\.mkv(\.part)?$/.test(name) && name !== path.basename(file)) {
      try { fs.unlinkSync(path.join(job.cacheDir, name)); } catch { /* ignore */ }
    }
  }
  if (fs.existsSync(file) && fs.statSync(file).size > 0) {
    await send({ type: "prepared", file, size: fs.statSync(file).size, cached: true });
    return;
  }

  const probe = await run(FFMPEG, ["-version"]);
  if (probe.code !== 0) {
    return fail(
      probe.missing
        ? "ffmpeg is not installed on this server, so the video cannot be prepared"
        : `ffmpeg does not run on this server (${probe.tail})`,
      true
    );
  }

  const isUrl = /^https?:\/\//i.test(job.source);
  if (!isUrl && !fs.existsSync(job.source)) return fail(`The video file was not found: ${job.source}`, true);
  await say(`Preparing the video (${job.height}p, ${job.fps} fps). This is done once and can take a few minutes…`);
  const part = `${file}.part`;
  const started = Date.now();
  const progress = setInterval(() => {
    let size = 0;
    try { size = fs.statSync(part).size; } catch { /* not there yet */ }
    say(`Still preparing the video… ${(size / 1048576).toFixed(0)} MB written after ${Math.round((Date.now() - started) / 1000)}s`);
  }, 30000);
  const rate = Math.round(job.bitrate);
  const result = await run(FFMPEG, [
    "-y", "-loglevel", "error", "-nostats",
    ...(isUrl ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "10"] : []),
    "-i", job.source,
    "-map", "0:v:0", "-map", "0:a:0?",
    // Never scale up; keep the shape; even width.
    "-vf", `scale=-2:'min(${Math.round(job.height)},ih)'`,
    "-r", String(job.fps),
    // Two threads: slower, but it keeps memory use modest on a small server.
    "-c:v", "libx264", "-preset", "veryfast", "-threads", "2", "-pix_fmt", "yuv420p",
    "-b:v", `${rate}k`, "-maxrate", `${Math.round(rate * 1.5)}k`, "-bufsize", `${rate}k`,
    // What Discord needs to play a stream without re-encoding it live:
    // no B-frames and a keyframe every second.
    "-bf", "0", "-force_key_frames", "expr:gte(t,n_forced*1)",
    "-c:a", "libopus", "-ac", "2", "-ar", "48000", "-b:a", "128k",
    "-f", "matroska", part,
  ]);
  clearInterval(progress);
  let size = 0;
  try { size = fs.statSync(part).size; } catch { /* ignore */ }
  if (result.code !== 0 || !size) {
    try { fs.unlinkSync(part); } catch { /* ignore */ }
    return fail(`The video could not be prepared (${result.tail || `ffmpeg exit ${result.code}`})`);
  }
  fs.renameSync(part, file);
  await send({ type: "prepared", file, size, seconds: Math.round((Date.now() - started) / 1000) });
}

// ---------------------------------------------------------------------------
// Start: connect and stream
// ---------------------------------------------------------------------------
let streamer = null;
let abort = null;
const timers = [];

function cleanup() {
  for (const t of timers) clearInterval(t);
  try { if (abort) abort.abort(new Error("stopped")); } catch { /* ignore */ }
  try { if (streamer && streamer.voiceConnection && streamer.voiceConnection.streamConnection) streamer.stopStream(); } catch { /* ignore */ }
  try { if (streamer && streamer.voiceConnection) streamer.voiceConnection.stop(); } catch { /* ignore */ }
}

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Every socket the library opens notes the code Discord closes it with.
const closeCodes = new WeakMap();
function noteCloseCodes() {
  const Real = globalThis.WebSocket;
  globalThis.WebSocket = class extends Real {
    constructor(...args) {
      super(...args);
      this.addEventListener("close", (e) => closeCodes.set(this, `${e.code}${e.reason ? ` ${e.reason}` : ""}`));
    }
  };
}

// The library closes a broken media connection without telling anyone; look
// for that, and pass on the close code.
function watchConnections() {
  timers.push(setInterval(() => {
    const voice = streamer && streamer.voiceConnection;
    const list = voice ? [["voice", voice], ["stream", voice.streamConnection]] : [];
    for (const [name, conn] of list) {
      if (!conn || !conn._closed || ending) continue;
      const code = conn.ws ? closeCodes.get(conn.ws) : null;
      fail(`Discord closed the ${name} media connection${code ? ` (code ${code})` : ""}`);
    }
  }, 100));
}

async function start(job) {
  if (typeof WebSocket === "undefined") {
    return fail(`Video needs Node.js 22 or newer on the server (this is ${process.version})`, true);
  }
  noteCloseCodes();
  let lib;
  try {
    lib = await import(LIB);
  } catch (err) {
    return fail(`The video software could not be loaded on this server: ${errText(err)}`, true);
  }

  // The library expects a logged-in client. It only needs these three things;
  // gateway messages are relayed by the parent process.
  const client = new EventEmitter();
  client.user = { id: job.userId };
  client.token = null;
  client.ws = { broadcast: (packet) => { send({ type: "op", op: packet.op, d: packet.d }); } };
  gatewayIn = (t, d) => {
    if (t === "STREAM_DELETE") {
      const key = streamer && streamer.voiceConnection && streamer.voiceConnection.streamConnection
        ? streamer.voiceConnection.streamConnection.streamKey
        : null;
      if (!key || !d || d.stream_key === key) fail(`Discord ended the stream (${(d && d.reason) || "no reason given"})`);
      return;
    }
    client.emit("raw", { t, d });
  };

  streamer = new lib.Streamer(client);
  abort = new AbortController();
  stage = "voice";
  const joined = streamer.joinVoice(job.guildId, job.channelId);
  watchConnections();
  // The account is already in the channel; hand the library what Discord sent
  // the main app when it joined.
  client.emit("raw", {
    t: "VOICE_STATE_UPDATE",
    d: { user_id: job.userId, guild_id: job.guildId, channel_id: job.channelId, session_id: job.sessionId },
  });
  client.emit("raw", { t: "VOICE_SERVER_UPDATE", d: { guild_id: job.guildId, endpoint: job.endpoint, token: job.token } });
  try {
    await within(joined, VOICE_TIMEOUT, `Discord's voice server did not answer within ${Math.round(VOICE_TIMEOUT / 1000)}s`);
  } catch (err) {
    return fail(errText(err));
  }
  if (ending) return;
  await send({ type: "state", state: "voice" });

  stage = "stream";
  let streamUp = false;
  const createStream = streamer.createStream.bind(streamer);
  streamer.createStream = async () => {
    const conn = await createStream();
    streamUp = true;
    return conn;
  };

  const prepared = lib.prepareStream(
    job.file,
    {
      // The file was made for this: it is sent as it is, which costs almost no CPU.
      noTranscoding: true,
      includeAudio: false, // audio is added by the flags below, without the library's volume control
      customInputOptions: ["-stream_loop", "-1"], // play it again, forever
      customFfmpegFlags: ["-bsf:v", "h264_mp4toannexb", "-map", "0:a:0?", "-c:a", "copy"],
      logLevel: "warning",
    },
    abort.signal
  );
  let ffmpegLines = 0;
  if (prepared.command && prepared.command.on) {
    prepared.command.on("stderr", (line) => { if (ffmpegLines++ < 10) say(`ffmpeg: ${line}`); });
  }
  Promise.resolve(prepared.promise).then(
    () => fail("ffmpeg stopped sending the video"),
    (err) => fail(`ffmpeg stopped: ${errText(err)}`)
  );

  const playing = lib.playStream(prepared.output, streamer, { type: "go-live" }, abort.signal);
  const startedAt = Date.now();
  const waitUp = setInterval(() => {
    if (ending) return clearInterval(waitUp);
    if (streamUp) {
      clearInterval(waitUp);
      stage = "playing";
      send({ type: "state", state: "playing" });
      const since = Date.now();
      timers.push(setInterval(() => send({ type: "alive", seconds: Math.round((Date.now() - since) / 1000) }), ALIVE_EVERY));
    } else if (Date.now() - startedAt > STREAM_TIMEOUT) {
      clearInterval(waitUp);
      fail(`Discord did not open the stream within ${Math.round(STREAM_TIMEOUT / 1000)}s`);
    }
  }, 100);
  timers.push(waitUp);

  try {
    await playing;
    fail("The video stopped by itself");
  } catch (err) {
    fail(`The stream stopped: ${errText(err)}`);
  }
}

// ---------------------------------------------------------------------------
let gatewayIn = () => {};
let busy = false;

process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "gateway") return gatewayIn(message.t, message.d);
  if (message.type === "stop") {
    if (ending) return;
    ending = true;
    cleanup();
    // Leave a moment for the "stream ended" message to reach the parent.
    return setTimeout(() => process.exit(0), 300);
  }
  if (busy) return;
  if (message.type === "prepare") {
    busy = true;
    prepare(message).then(
      () => { if (!ending) setTimeout(() => process.exit(0), 100); },
      (err) => fail(`Preparing the video failed: ${errText(err)}`)
    );
  } else if (message.type === "start") {
    busy = true;
    start(message).catch((err) => fail(errText(err)));
  }
});

// The parent is gone: nothing left to stream for.
process.on("disconnect", () => {
  ending = true;
  cleanup();
  setTimeout(() => process.exit(0), 200);
});
process.on("uncaughtException", (err) => fail(`Unexpected error: ${errText(err)}`));
// The library leaves some promises unhandled when a run is cancelled; note them, carry on.
process.on("unhandledRejection", (err) => { if (!ending) say(`(ignored) ${errText(err)}`); });

send({ type: "hello", node: process.version });
