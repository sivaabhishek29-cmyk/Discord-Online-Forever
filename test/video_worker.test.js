// Offline test of video_worker.js itself, with stand-ins for ffmpeg and for the
// streaming library: preparing the file, the start-up order, what it reports
// when things go wrong, and stopping. Run with: npm test (takes ~5s)
const assert = require("assert");
const { fork } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-test-"));
const FFLOG = path.join(dir, "ffmpeg.jsonl");
const CACHE = path.join(dir, "cache");
const SOURCE = path.join(dir, "clip.mp4");
fs.writeFileSync(SOURCE, "not really a video");
const ffArgs = () => (fs.existsSync(FFLOG) ? fs.readFileSync(FFLOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function worker(env = {}) {
  const proc = fork(path.join(__dirname, "..", "video_worker.js"), [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      PATH: process.env.PATH,
      VIDEO_FFMPEG: path.join(__dirname, "fakes", "ffmpeg"),
      VIDEO_LIB: path.join(__dirname, "fakes", "video_lib.mjs"),
      FAKE_FFMPEG_LOG: FFLOG,
      VIDEO_VOICE_TIMEOUT: "300",
      VIDEO_STREAM_TIMEOUT: "300",
      VIDEO_ALIVE_EVERY: "50",
      ...env,
    },
  });
  const got = [];
  let out = "";
  proc.stdout.on("data", (c) => { out += c; });
  proc.stderr.on("data", (c) => { out += c; });
  proc.on("message", (m) => got.push(m));
  const exited = new Promise((resolve) => proc.on("exit", (code) => resolve(code)));
  const until = async (check, what, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out waiting for: ${what}\n${JSON.stringify(got, null, 1)}\n${out}`);
  };
  return { proc, got, exited, until, of: (type) => got.filter((m) => m.type === type), output: () => out };
}

const JOB = { source: SOURCE, cacheDir: CACHE, height: 720, fps: 30, bitrate: 2500 };
const START = { type: "start", file: "/tmp/prepared.mkv", userId: "1", guildId: "2", channelId: "3", sessionId: "sess", endpoint: "media.test:443", token: "voice-token" };
const KEY = "guild:2:3:1";

async function prepare(job, env) {
  const w = worker(env);
  w.proc.send({ type: "prepare", ...job });
  const code = await w.exited;
  return { code, prepared: w.of("prepared")[0], error: w.of("error")[0], logs: w.of("log").map((m) => m.text) };
}

async function failing(env, drive, expected, fatal = false) {
  const w = worker(env);
  w.proc.send(START);
  if (drive) await drive(w);
  const code = await w.exited;
  const error = w.of("error")[0];
  assert(error, `an error is reported (${expected})\n${w.output()}`);
  assert(error.text.includes(expected), `${error.text} ⊇ ${expected}`);
  assert.strictEqual(error.fatal, fatal, `fatal flag for: ${expected}`);
  assert.strictEqual(code, 1);
  return w;
}

(async () => {
  // --- preparing the file ----------------------------------------------------
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(path.join(CACHE, "video-0123456789abcdef.mkv"), "an older video");
  fs.writeFileSync(path.join(CACHE, "keep-me.txt"), "not ours");

  let r = await prepare(JOB);
  assert.strictEqual(r.code, 0);
  assert(r.prepared && !r.prepared.cached && r.prepared.size === 2048, "prepared on the first run");
  assert(/^video-[0-9a-f]{16}\.mkv$/.test(path.basename(r.prepared.file)) && fs.existsSync(r.prepared.file));
  assert(!fs.existsSync(`${r.prepared.file}.part`), "the unfinished file is renamed, not left behind");
  assert(!fs.existsSync(path.join(CACHE, "video-0123456789abcdef.mkv")), "an older prepared video is removed");
  assert(fs.existsSync(path.join(CACHE, "keep-me.txt")), "other files are left alone");
  assert(r.logs.some((l) => l.startsWith("Preparing the video (720p, 30 fps)")));
  const args = ffArgs()[0];
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.strictEqual(after("-i"), SOURCE);
  assert.strictEqual(after("-vf"), "scale=-2:'min(720,ih)'", "never scaled up");
  assert.deepStrictEqual([after("-r"), after("-b:v"), after("-bf"), after("-c:v"), after("-c:a")], ["30", "2500k", "0", "libx264", "libopus"]);
  assert(args.includes("-force_key_frames"), "a keyframe every second");
  assert(!args.includes("-reconnect"), "no network options for a file");
  const first = r.prepared.file;

  r = await prepare(JOB);
  assert(r.prepared.cached && r.prepared.file === first && ffArgs().length === 1, "second run reuses the file");

  r = await prepare({ ...JOB, height: 480 });
  assert(!r.prepared.cached && r.prepared.file !== first && !fs.existsSync(first), "other settings → a new file, old one removed");

  r = await prepare({ ...JOB, source: "https://example.test/v.mp4", cacheDir: path.join(dir, "c2") });
  assert(ffArgs().pop().includes("-reconnect"), "a link is read with reconnects");

  r = await prepare({ ...JOB, cacheDir: path.join(dir, "c3") }, { FAKE_FFMPEG_FAIL: "1" });
  assert.strictEqual(r.code, 1);
  assert(r.error.text.includes("Invalid data found") && r.error.fatal === false, "ffmpeg's own words are passed on");
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, "c3")), [], "nothing is left behind after a failure");

  r = await prepare({ ...JOB, cacheDir: path.join(dir, "c4") }, { VIDEO_FFMPEG: path.join(dir, "no-such-ffmpeg") });
  assert(r.error.fatal && r.error.text.includes("ffmpeg is not installed"), "missing ffmpeg is final");

  r = await prepare({ ...JOB, source: path.join(dir, "missing.mp4"), cacheDir: path.join(dir, "c5") });
  assert(r.error.fatal && r.error.text.includes("was not found"), "a missing file is final");

  // --- streaming ---------------------------------------------------------------
  const w = worker();
  w.proc.send(START);
  await w.until(() => w.of("state").some((m) => m.state === "voice"), "voice connection reported");
  const joined = w.of("log").find((m) => m.text.startsWith("FAKE joined"));
  assert(joined.text.includes('"session":"sess"') && joined.text.includes('"server":"media.test:443/voice-token"'), "the library gets the session and media server it was given");
  await w.until(() => w.of("op").length === 3, "gateway messages relayed");
  assert.deepStrictEqual(w.of("op").map((m) => m.op), [4, 18, 22]);
  const prep = JSON.parse(w.of("log").find((m) => m.text.startsWith("FAKE prepareStream")).text.replace("FAKE prepareStream ", ""));
  assert.strictEqual(prep.input, "/tmp/prepared.mkv");
  assert.strictEqual(prep.options.noTranscoding, true, "the prepared file is sent as it is");
  assert.deepStrictEqual(prep.options.customInputOptions, ["-stream_loop", "-1"], "on a loop");
  assert(prep.options.customFfmpegFlags.join(" ").includes("-bsf:v h264_mp4toannexb") && prep.options.customFfmpegFlags.join(" ").includes("-c:a copy"));
  assert(!w.of("state").some((m) => m.state === "playing"), "not 'playing' before Discord opens the stream");
  w.proc.send({ type: "gateway", t: "STREAM_CREATE", d: { stream_key: KEY, rtc_server_id: "9" } });
  w.proc.send({ type: "gateway", t: "STREAM_SERVER_UPDATE", d: { stream_key: KEY, endpoint: "s.test:443", token: "st" } });
  await w.until(() => w.of("state").some((m) => m.state === "playing"), "playing reported");
  await w.until(() => w.of("alive").length >= 2, "keeps saying it is alive");
  w.proc.send({ type: "stop" });
  assert.strictEqual(await w.exited, 0, "a requested stop is a clean exit");
  assert.deepStrictEqual(w.of("op").map((m) => m.op), [4, 18, 22, 19], "the stream is ended on the way out");
  assert(w.of("log").some((m) => m.text === "FAKE voice.stop"), "the media connection is closed");
  assert.strictEqual(w.of("error").length, 0);

  const up = async (x) => {
    await x.until(() => x.of("op").length === 3, "stream asked for");
    x.proc.send({ type: "gateway", t: "STREAM_CREATE", d: { stream_key: KEY, rtc_server_id: "9" } });
    x.proc.send({ type: "gateway", t: "STREAM_SERVER_UPDATE", d: { stream_key: KEY, endpoint: "s.test:443", token: "st" } });
    await x.until(() => x.of("state").some((m) => m.state === "playing"), "playing");
  };

  // --- what it reports when things go wrong -------------------------------------
  let f = await failing({ FAKE_LIB_MODE: "novoice" }, null, "Discord's voice server did not answer within 0s");
  assert.strictEqual(f.of("error")[0].stage, "voice");
  f = await failing({}, null, "Discord did not open the stream within 0s");
  assert.strictEqual(f.of("error")[0].stage, "stream");
  assert(f.of("op").some((m) => m.op === 19), "a half-open stream is ended");
  await failing({}, async (x) => { await up(x); x.proc.send({ type: "gateway", t: "STREAM_DELETE", d: { stream_key: KEY, reason: "stream_full" } }); }, "Discord ended the stream (stream_full)");
  f = await failing({ FAKE_LIB_MODE: "closevoice" }, up, "Discord closed the voice media connection");
  assert.strictEqual(f.of("error")[0].stage, "playing");
  await failing({ FAKE_LIB_MODE: "ffmpegdies" }, null, "ffmpeg stopped: ffmpeg exited with code 1");
  await failing({ FAKE_LIB_MODE: "ends" }, up, "The video stopped by itself");
  await failing({ VIDEO_LIB: path.join(dir, "missing-lib.mjs") }, null, "The video software could not be loaded on this server", true);

  // The parent goes away → the worker does not linger.
  const orphan = worker();
  orphan.proc.send(START);
  await up(orphan);
  orphan.proc.disconnect();
  assert.strictEqual(await orphan.exited, 0, "ends when the main app is gone");

  console.log("VIDEO WORKER TEST PASSED");
})().catch((err) => {
  console.log("VIDEO WORKER TEST FAILED:", err.message);
  process.exit(1);
});
