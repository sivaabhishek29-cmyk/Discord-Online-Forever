// Runs in its own process (started by video.js) so that nothing in here — the
// video encoder, the media connection, a crash in a native add-on — can take
// the main app, and with it the account's online status, down.
//
// Two jobs, chosen by the first message from the parent:
//   "prepare" — turn the source video (or a list of them, or a YouTube
//               playlist) into one small looping-friendly file, once.
//   "start"   — connect to Discord's media servers and stream that file on a loop.
//
// It never sees the account token. Gateway messages go through the parent.
const { spawn } = require("child_process");
const crypto = require("crypto");
const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const FFMPEG = process.env.VIDEO_FFMPEG || "ffmpeg";
const YTDLP = process.env.VIDEO_YTDLP || "yt-dlp";
const LIB = process.env.VIDEO_LIB || "@dank074/discord-video-stream";
const num = (value, fallback) => (Number.isFinite(+value) && +value > 0 ? +value : fallback);
const VOICE_TIMEOUT = num(process.env.VIDEO_VOICE_TIMEOUT, 30000);
const STREAM_TIMEOUT = num(process.env.VIDEO_STREAM_TIMEOUT, 30000);
const ALIVE_EVERY = num(process.env.VIDEO_ALIVE_EVERY, 20000);
const MAX_DOWNLOAD_MB = 200; // one YouTube video, as downloaded
const MAX_VIDEO_MINUTES = 30; // longer YouTube videos are left out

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
// Prepare: the source video(s) → one file that can be streamed without re-encoding
// ---------------------------------------------------------------------------
const mb = (bytes) => (bytes / 1048576).toFixed(0);
const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
const remove = (file) => { try { fs.rmSync(file, { recursive: true, force: true }); } catch { /* ignore */ } };
const span = (seconds) => (seconds >= 60 ? `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s` : `${Math.round(seconds)}s`);

function cacheName(job, sources) {
  const key = sources.length === 1 && !youtubeLink(sources[0])
    ? [sources[0], job.height, job.fps, job.bitrate, "v1"]
    : [...sources, job.height, job.fps, job.bitrate, job.maxMb, job.maxVideos, "p1"];
  return `video-${crypto.createHash("sha1").update(key.join("|")).digest("hex").slice(0, 16)}`;
}

const kids = new Set(); // programs started from here; ended when this process ends

// Runs a program. Resolves (never rejects) with its exit code, the last lines
// it wrote, and its "ERROR:" lines.
function run(command, args, opts = {}) {
  const name = opts.name || "ffmpeg";
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", opts.stdout ? "pipe" : "ignore", "pipe"] });
    } catch (err) {
      return resolve({ code: -1, missing: err.code === "ENOENT", tail: errText(err), errors: [], out: "" });
    }
    kids.add(child);
    const tail = [];
    const errors = [];
    let out = "";
    let rest = "";
    let timedOut = false;
    const timer = opts.timeout
      ? setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch { /* ignore */ } }, opts.timeout)
      : null;
    if (opts.stdout) child.stdout.on("data", (chunk) => { if (out.length < 32 * 1048576) out += chunk; });
    child.stderr.on("data", (chunk) => {
      const lines = (rest + chunk).split(/\r?\n|\r/);
      rest = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        tail.push(line.trim());
        if (tail.length > 6) tail.shift();
        if (/^ERROR:/.test(line.trim()) && errors.length < 5) errors.push(line.trim());
        if (opts.onLine) opts.onLine(line.trim());
      }
    });
    const done = (result) => {
      if (timer) clearTimeout(timer);
      kids.delete(child);
      resolve({ errors, out, ...result });
    };
    child.on("error", (err) => done({ code: -1, missing: err.code === "ENOENT", tail: errText(err) }));
    child.on("close", (code, signal) =>
      done({
        code: timedOut ? -1 : code,
        tail: timedOut
          ? `${name} took too long and was stopped`
          : signal
            ? `${name} was stopped by the system (${signal}) — the server may be short of memory`
            : tail.join(" | "),
      })
    );
  });
}

async function ffmpegWorks() {
  const probe = await run(FFMPEG, ["-version"]);
  if (probe.code === 0) return true;
  await fail(
    probe.missing
      ? "ffmpeg is not installed on this server, so the video cannot be prepared"
      : `ffmpeg does not run on this server (${probe.tail})`,
    true
  );
  return false;
}

// Files this worker made earlier for other videos or other settings are not needed.
function dropOtherCaches(dir, keep) {
  for (const name of fs.readdirSync(dir)) {
    if (/^video-[0-9a-f]{16}\.(mkv|mkv\.part|json)$/.test(name) && !name.startsWith(`${keep}.`)) remove(path.join(dir, name));
  }
}

const NETWORK = ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "10"];
const isUrl = (source) => /^https?:\/\//i.test(source);

// One video (a file, or a direct link) → the file to stream. Keeps its shape.
async function prepareOne(job, source, note) {
  fs.mkdirSync(job.cacheDir, { recursive: true });
  const base = cacheName(job, [source]);
  const file = path.join(job.cacheDir, `${base}.mkv`);
  dropOtherCaches(job.cacheDir, base);
  if (sizeOf(file) > 0) {
    await send({ type: "prepared", file, size: sizeOf(file), cached: true, ...note });
    return;
  }
  if (!(await ffmpegWorks())) return;
  if (!isUrl(source) && !fs.existsSync(source)) return fail(`The video file was not found: ${source}`, true);
  await say(`Preparing the video (${job.height}p, ${job.fps} fps). This is done once and can take a few minutes…`);
  const part = `${file}.part`;
  const started = Date.now();
  let last = -1;
  const progress = setInterval(() => {
    const size = sizeOf(part);
    if (size !== last) send({ type: "alive" });
    last = size;
    say(`Still preparing the video… ${mb(size)} MB written after ${Math.round((Date.now() - started) / 1000)}s`);
  }, 30000);
  const rate = Math.round(job.bitrate);
  const result = await run(FFMPEG, [
    "-y", "-loglevel", "error", "-nostats",
    ...(isUrl(source) ? NETWORK : []),
    "-i", source,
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
  const size = sizeOf(part);
  if (result.code !== 0 || !size) {
    remove(part);
    return fail(`The video could not be prepared (${result.tail || `ffmpeg exit ${result.code}`})`);
  }
  fs.renameSync(part, file);
  await send({ type: "prepared", file, size, seconds: Math.round((Date.now() - started) / 1000), ...note });
}

// --- YouTube (through yt-dlp) ---------------------------------------------------
// Returns the tidy link when the source is a YouTube page, else null.
function youtubeLink(source) {
  let url;
  try { url = new URL(source); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  if (!["youtube.com", "youtu.be", "youtube-nocookie.com"].includes(host)) return null;
  for (const extra of ["si", "pp", "feature"]) url.searchParams.delete(extra);
  return url.toString();
}

let jsFlag = true;
async function ytdlp(args, opts = {}) {
  // YouTube needs a JavaScript engine to hand out videos; Node (this program) will do.
  const js = jsFlag ? ["--js-runtimes", `node:${process.execPath}`] : [];
  const result = await run(YTDLP, ["--ignore-config", "--color", "never", ...js, ...args], { name: "yt-dlp", ...opts });
  if (jsFlag && result.code !== 0 && /no such option: --js-runtimes/.test(result.tail)) {
    jsFlag = false; // an old yt-dlp
    return ytdlp(args, opts);
  }
  return result;
}

// What yt-dlp said, in plain words. "blocked" = YouTube refuses this server as a whole.
function youtubeProblem(result) {
  if (result.missing) return { text: "yt-dlp (the YouTube downloader) is not installed on this server", blocked: true };
  const said = (result.errors.join(" | ") || result.tail || "").replace(/ERROR:\s*/g, "");
  if (/not a bot|Sign in to confirm you/i.test(said)) {
    return { text: "YouTube asks this server to sign in — it does that to many hosting servers", blocked: true };
  }
  if (/HTTP Error 429|Too Many Requests/i.test(said)) return { text: "YouTube says this server asked too often", blocked: true };
  if (/playlist does not exist/i.test(said)) {
    return { text: "YouTube says this playlist does not exist — copy the link again, and check the playlist is Public or Unlisted" };
  }
  if (/confirm your age|age.restricted/i.test(said)) return { text: "it is age-restricted" };
  if (/private/i.test(said)) return { text: "it is private" };
  if (/unavailable|not available|removed|terminated/i.test(said)) return { text: "YouTube says it is not available" };
  if (/took too long/.test(said)) return { text: "YouTube did not answer in time" };
  return { text: clip(said, 160) || `yt-dlp ended with code ${result.code}` };
}

// A YouTube link → { title, items }. A playlist gives many items, a video one.
async function listYoutube(link, limit) {
  const result = await ytdlp(
    ["--flat-playlist", "--dump-single-json", "--no-warnings", "--playlist-end", String(limit), link],
    { stdout: true, timeout: 120000 }
  );
  if (result.code !== 0) return { problem: youtubeProblem(result), items: [] };
  let info;
  try { info = JSON.parse(result.out); } catch { return { problem: { text: "yt-dlp gave an answer that could not be read" }, items: [] }; }
  const entries = Array.isArray(info.entries) ? info.entries : [info];
  const items = [];
  for (const e of entries) {
    if (!e || !/^[\w-]{6,20}$/.test(e.id || "")) continue;
    items.push({
      kind: "youtube",
      key: `yt:${e.id}`,
      link: `https://www.youtube.com/watch?v=${e.id}`,
      title: clip(e.title || e.id, 60),
      seconds: Number.isFinite(e.duration) ? e.duration : null,
      skip: /^\[(Private|Deleted) video\]$/i.test(e.title || "")
        ? "it is private or deleted"
        : e.is_live || e.live_status === "is_live" || e.live_status === "is_upcoming"
          ? "it is a live broadcast"
          : null,
    });
  }
  return { title: Array.isArray(info.entries) ? clip(info.title || "", 60) : null, items };
}

// Downloads one YouTube video into dir. Returns { file } or { problem }.
async function download(item, dir, name, job) {
  const result = await ytdlp(
    [
      "--no-playlist", "--no-warnings", "--no-progress",
      "-S", `res:${Math.round(job.height)}`, // no bigger than the stream needs
      "--merge-output-format", "mkv",
      "--max-filesize", `${MAX_DOWNLOAD_MB}M`,
      "--retries", "3", "--socket-timeout", "30",
      ...(FFMPEG.includes(path.sep) ? ["--ffmpeg-location", FFMPEG] : []),
      "-o", path.join(dir, `${name}.%(ext)s`),
      item.link,
    ],
    { timeout: 1200000 }
  );
  const made = fs.readdirSync(dir).filter((f) => f.startsWith(`${name}.`) && !/\.(part|ytdl|temp)$|\.f\d+\./.test(f));
  const file = made.length ? path.join(dir, made[0]) : null;
  if (result.code !== 0 || !file || !sizeOf(file)) {
    for (const f of fs.readdirSync(dir)) if (f.startsWith(`${name}.`)) remove(path.join(dir, f));
    return { problem: result.code === 0 ? { text: `it is bigger than ${MAX_DOWNLOAD_MB} MB` } : youtubeProblem(result) };
  }
  return { file };
}

// What is in a video file: is there a picture, is there sound.
async function look(source) {
  const found = { video: false, audio: false };
  const result = await run(FFMPEG, ["-hide_banner", ...(isUrl(source) ? NETWORK : []), "-i", source], {
    timeout: 120000,
    onLine: (line) => {
      const m = /Stream #\d+:\d+.*?: (Video|Audio): /.exec(line);
      if (m && m[1] === "Audio") found.audio = true;
      if (m && m[1] === "Video" && !/attached pic/.test(line)) found.video = true;
    },
  });
  return { ...found, tail: result.tail };
}

// One video → a piece with the same picture size, frame rate and sound format
// as every other piece, so that they can be joined without re-encoding. The
// picture is fitted into a 16:9 frame; what does not fill it gets black bars.
async function makePiece(source, piece, job, room) {
  const seen = await look(source);
  if (!seen.video) return { problem: seen.tail && !/At least one output/.test(seen.tail) ? clip(seen.tail, 160) : "it has no picture" };
  const h = Math.round(job.height / 2) * 2;
  const w = Math.round((h * 16) / 18) * 2;
  const rate = Math.round(job.bitrate);
  const result = await run(FFMPEG, [
    "-y", "-loglevel", "error", "-nostats",
    ...(isUrl(source) ? NETWORK : []),
    "-i", source,
    // A video without sound gets silence, so that all pieces are alike.
    ...(seen.audio ? [] : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]),
    "-map", "0:V:0", "-map", seen.audio ? "0:a:0" : "1:a:0",
    ...(seen.audio ? [] : ["-shortest"]),
    "-vf", `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${job.fps},format=yuv420p`,
    "-c:v", "libx264", "-preset", "veryfast", "-threads", "2",
    // Quality-based, with a ceiling: calm pictures take far less room than the ceiling.
    "-crf", "23", "-maxrate", `${rate}k`, "-bufsize", `${rate * 2}k`,
    "-bf", "0", "-force_key_frames", "expr:gte(t,n_forced*1)",
    "-af", "aresample=async=1:first_pts=0",
    "-c:a", "libopus", "-ac", "2", "-ar", "48000", "-b:a", "128k",
    "-fs", String(Math.max(1048576, Math.floor(room))), // stop when the room is used up
    "-f", "matroska", piece,
  ]);
  const size = sizeOf(piece);
  if (result.code !== 0 || !size) {
    remove(piece);
    return { problem: clip(result.tail || `ffmpeg exit ${result.code}`, 160) };
  }
  return { size };
}

function freeSpace(dir) {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return Infinity;
  }
}

// Several videos, or anything from YouTube → one joined file, played in order.
async function preparePlaylist(job, sources) {
  fs.mkdirSync(job.cacheDir, { recursive: true });
  const base = cacheName(job, sources);
  const file = path.join(job.cacheDir, `${base}.mkv`);
  const noteFile = path.join(job.cacheDir, `${base}.json`);
  const work = job.workDir || path.join(os.tmpdir(), "dof-video-work");
  dropOtherCaches(job.cacheDir, base);
  remove(`${file}.part`);
  let kept = null; // what the file from an earlier run holds
  try { if (sizeOf(file) > 0) kept = JSON.parse(fs.readFileSync(noteFile, "utf8")); } catch { /* no usable file */ }
  const useKept = (why) => send({ type: "prepared", file, size: sizeOf(file), cached: true, count: kept.count, total: kept.total, why });

  if (!(await ffmpegWorks())) return;
  const maxVideos = Math.max(1, Math.round(job.maxVideos || 50));

  // 1. What is to be played, in order.
  const items = [];
  const problems = [];
  let updated = false;
  for (const source of sources) {
    const link = youtubeLink(source);
    if (!link) {
      if (!isUrl(source) && !fs.existsSync(source)) problems.push(`The video file was not found: ${source}`);
      else items.push({ kind: "direct", key: source, source, title: clip(path.basename(source.split("?")[0]) || source, 60) });
      continue;
    }
    if (!updated) {
      updated = true;
      await run(YTDLP, ["-U"], { name: "yt-dlp", timeout: 90000 }); // YouTube changes often; an old yt-dlp stops working
    }
    const listed = await listYoutube(link, maxVideos + 1); // one more, to notice a longer list
    if (listed.problem) {
      problems.push(`YouTube: ${listed.problem.text}`);
      await say(`⚠️ Could not read ${clip(link, 80)} — ${listed.problem.text}`);
      continue;
    }
    if (listed.title !== null) {
      const n = listed.items.length;
      await say(`YouTube playlist "${listed.title}": ${n > maxVideos ? `more than ${maxVideos}` : n} video${n === 1 ? "" : "s"}`);
    }
    items.push(...listed.items);
  }
  if (items.length > maxVideos) {
    await say(`Only the first ${maxVideos} videos are used (VIDEO_MAX_VIDEOS)`);
    items.length = maxVideos;
  }
  const wanted = items.map((i) => i.key);
  if (kept && items.length && JSON.stringify(kept.wanted) === JSON.stringify(wanted)) return useKept();
  if (!items.length) {
    if (kept) {
      await say("The videos could not be looked up now; playing the ones kept from before.");
      return useKept();
    }
    return useBackup(job, problems[0] || "no video was found");
  }

  // 2. Room. The pieces and the joined file exist side by side for a moment.
  let room = Math.max(20, job.maxMb || 300) * 1048576;
  remove(work);
  fs.mkdirSync(work, { recursive: true });
  const sameDisk = (() => { try { return fs.statSync(work).dev === fs.statSync(job.cacheDir).dev; } catch { return true; } })();
  const free = Math.min(
    sameDisk ? (freeSpace(work) + sizeOf(file)) * 0.45 : freeSpace(work) * 0.6,
    (freeSpace(job.cacheDir) + sizeOf(file)) * 0.9
  );
  if (free < room) {
    room = free;
    await say(`⚠️ Little free disk space: the videos are limited to ${mb(room)} MB together`);
  }

  // 3. One piece per video.
  await say(`Preparing ${items.length} video${items.length === 1 ? "" : "s"} (${job.height}p, ${job.fps} fps). This can take a while…`);
  const started = Date.now();
  let now = "";
  let lastBytes = -1;
  let ticks = 0;
  const dirBytes = () => { try { return fs.readdirSync(work).reduce((sum, f) => sum + sizeOf(path.join(work, f)), 0) + sizeOf(`${file}.part`); } catch { return 0; } };
  const progress = setInterval(() => {
    const bytes = dirBytes();
    if (bytes !== lastBytes) send({ type: "alive" }); // something is still moving
    lastBytes = bytes;
    if (++ticks % 2 === 0) say(`Still preparing… ${now} (${Math.round((Date.now() - started) / 1000)}s so far)`);
  }, 30000);
  const pieces = [];
  let used = 0;
  let refusals = 0;
  let stoppedAt = null;
  try {
    for (let n = 0; n < items.length; n++) {
      const item = items[n];
      const label = `Video ${n + 1} of ${items.length}`;
      if (room - used < 3 * 1048576) { stoppedAt = n; break; }
      if (item.skip) { await say(`⚠️ ${label} left out ("${item.title}"): ${item.skip}`); continue; }
      if (item.seconds && item.seconds > MAX_VIDEO_MINUTES * 60) {
        await say(`⚠️ ${label} left out ("${item.title}"): it is longer than ${MAX_VIDEO_MINUTES} minutes`);
        continue;
      }
      now = `${label.toLowerCase()}: "${item.title}"`;
      let source = item.source;
      if (item.kind === "youtube") {
        const got = await download(item, work, `get-${n + 1}`, job);
        if (ending) return;
        if (got.problem) {
          problems.push(`YouTube: ${got.problem.text}`);
          await say(`⚠️ ${label} left out ("${item.title}"): ${got.problem.text}`);
          refusals = got.problem.blocked ? refusals + 1 : 0;
          if (refusals >= 3 || (got.problem.blocked && !pieces.length)) {
            await say("⚠️ YouTube is refusing this server; not asking for the other videos.");
            break;
          }
          continue;
        }
        refusals = 0;
        source = got.file;
      }
      const piece = path.join(work, `piece-${String(n + 1).padStart(3, "0")}.mkv`);
      const made = await makePiece(source, piece, job, room - used);
      if (item.kind === "youtube") remove(source);
      if (ending) return;
      if (made.problem) {
        problems.push(made.problem);
        await say(`⚠️ ${label} left out ("${item.title}"): ${made.problem}`);
        continue;
      }
      const cut = made.size > room - used - 524288; // ffmpeg stopped at the size limit
      pieces.push(piece);
      used += made.size;
      await send({ type: "alive" });
      await say(`${label} is ready: "${item.title}" (${mb(made.size)} MB${cut ? ", cut short: the size limit is reached" : ""})`);
    }
    if (stoppedAt !== null) {
      await say(`⚠️ The size limit (${mb(room)} MB) is reached: videos ${stoppedAt + 1} to ${items.length} are left out. A bigger VIDEO_MAX_MB allows more, if the server has the disk space.`);
    }

    if (!pieces.length) {
      clearInterval(progress);
      remove(work);
      if (kept) {
        await say("None of the videos could be fetched now; playing the ones kept from before.");
        return useKept();
      }
      return useBackup(job, problems[0] || "none of the videos could be used");
    }

    // 4. Join the pieces (no re-encoding).
    now = "joining the videos";
    remove(file);
    remove(noteFile);
    const part = `${file}.part`;
    if (pieces.length === 1 && sameDisk) {
      fs.renameSync(pieces[0], part);
    } else {
      const list = path.join(work, "list.txt");
      fs.writeFileSync(list, pieces.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n"));
      const joined = await run(FFMPEG, [
        "-y", "-loglevel", "error", "-nostats", "-f", "concat", "-safe", "0", "-i", list,
        "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "matroska", part,
      ]);
      if (joined.code !== 0 || !sizeOf(part)) {
        remove(part);
        return fail(`The videos could not be joined (${joined.tail || `ffmpeg exit ${joined.code}`})`);
      }
    }
    fs.renameSync(part, file);
    const size = sizeOf(file);
    try { fs.writeFileSync(noteFile, JSON.stringify({ wanted, count: pieces.length, total: items.length })); } catch { /* only costs a rebuild next time */ }
    await send({ type: "prepared", file, size, seconds: Math.round((Date.now() - started) / 1000), count: pieces.length, total: items.length });
  } finally {
    clearInterval(progress);
    remove(work);
  }
}

// Nothing from the list could be used: play the backup video, so the stream is not empty.
async function useBackup(job, why) {
  if (!job.backup) return fail(`No video could be prepared: ${why}`);
  await send({ type: "log", alert: true, text: `⚠️ The videos could not be used (${clip(why, 200)}). Playing the backup video instead.` });
  return prepareOne(job, job.backup, { backup: true });
}

async function prepare(job) {
  stage = "preparing";
  const sources = (job.sources || [job.source]).map((s) => String(s || "").replace(/&amp;/g, "&").trim()).filter(Boolean);
  if (!sources.length) return fail("No video is set", true);
  if (sources.length === 1 && !youtubeLink(sources[0])) return prepareOne(job, sources[0]);
  return preparePlaylist(job, sources);
}

// ---------------------------------------------------------------------------
// Start: connect and stream
// ---------------------------------------------------------------------------
let streamer = null;
let abort = null;
const timers = [];

function cleanup() {
  for (const t of timers) clearInterval(t);
  for (const kid of kids) { try { kid.kill("SIGKILL"); } catch { /* ignore */ } }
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
