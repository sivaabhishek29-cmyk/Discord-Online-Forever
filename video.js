// Keeps a real video stream ("Go Live") running in the voice channel.
//
// The work is done by video_worker.js in a separate process. This file decides
// when that process should run, restarts it with growing pauses when it fails,
// and gives up after repeated failures so the rest of the app is never at risk.
const { fork } = require("child_process");
const path = require("path");

const BACKOFF = [15000, 30000, 60000, 120000, 300000, 600000];

function gap(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  const h = Math.floor(s / 3600);
  return h < 48 ? `${h}h ${Math.round((s % 3600) / 60)}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

// opts:
//   wanted()        → true while the video should be shown
//   job             → { sources, backup, shuffle, cacheDir, height, fps, bitrate, maxMb, maxVideos }
//   sendOp(op, d)   → pass a gateway message from the worker on to Discord
//   refreshVoice()  → leave and rejoin the channel to get fresh media-server details
//   onGiveUp(text)  → called once when it stops trying
//   log(text), alert(text)
function createVideo(opts) {
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  const alert = opts.alert || (() => {});
  const workerPath = opts.workerPath || path.join(__dirname, "video_worker.js");
  const backoff = opts.backoff || BACKOFF;
  const maxFailures = opts.maxFailures || backoff.length;
  const settledAfter = opts.settledAfter || 300000; // a run this long counts as working
  const startTimeout = opts.startTimeout || 90000;
  const prepareTimeout = opts.prepareTimeout || 600000; // preparing, without any sign of progress
  const aliveTimeout = opts.aliveTimeout || 90000;
  const freshFor = opts.freshFor === undefined ? 20000 : opts.freshFor;
  const refreshWait = opts.refreshWait || 15000;
  const tickEvery = opts.tickEvery || 5000;

  let file = null; // the prepared video, once it exists
  let pieces = null; // several prepared videos: their files, in playlist order
  let what = "the video"; // for the status line: what is playing
  let note = null; // why something else than asked for is playing
  let ctx = null; // where the account is in voice right now (null = not in voice)
  let child = null;
  let job = null; // "prepare" | "stream"
  let runKey = null;
  let workedKey = null; // connection details that have carried a media connection
  let phase = "idle"; // idle | preparing | connecting | playing | waiting | off
  let stopping = false;
  let reached = null; // how far the current run got: null | "voice" | "playing"
  let startedAt = 0;
  let playingSince = 0;
  let lastAlive = 0;
  let failures = 0;
  let nextTryAt = 0;
  let lastError = null;
  let gaveUp = null;
  let needFresh = false;
  let refreshAskedAt = 0;
  let refreshes = 0; // rejoins asked for since the media connection last worked
  let noServerSince = 0;
  let killTimer = null;
  let announced = false;

  // The worker gets no secrets: not the account token, not the alerts link.
  function workerEnv() {
    const env = {};
    for (const [name, value] of Object.entries({ ...process.env, ...(opts.env || {}) })) {
      if (!/token|webhook|secret|password/i.test(name)) env[name] = value;
    }
    // The streaming library logs through "debug-level": warnings only, unless asked.
    delete env.DEBUG;
    env.DEBUG_LEVEL = process.env.VIDEO_DEBUG ? "DEBUG" : "WARN";
    if (process.env.VIDEO_DEBUG) env.DEBUG = "*";
    return env;
  }

  const keyOf = (c) => (c && c.endpoint ? [c.guildId, c.channelId, c.sessionId, c.endpoint, c.token].join("|") : null);

  function spawnWorker(kind, firstMessage) {
    stopping = false;
    reached = null;
    lastError = null;
    startedAt = now();
    lastAlive = now();
    job = kind;
    let proc;
    try {
      proc = (opts.fork || fork)(workerPath, [], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: workerEnv(),
      });
    } catch (err) {
      job = null;
      failed(`could not start the video process: ${err.message}`, true);
      return;
    }
    child = proc;
    const relay = (stream) => {
      if (!stream) return;
      let rest = "";
      let lines = 0;
      stream.on("data", (chunk) => {
        const parts = (rest + chunk).split(/\r?\n/);
        rest = parts.pop();
        for (const line of parts) {
          if (line.trim() && lines++ < 40) log(`🎬 [worker] ${line.trim().slice(0, 300)}`);
        }
      });
    };
    relay(proc.stdout);
    relay(proc.stderr);
    proc.on("message", (m) => child === proc && onMessage(m));
    proc.on("error", (err) => {
      if (child === proc) lastError = { text: `video process error: ${err.message}`, fatal: false };
    });
    proc.on("exit", (code, signal) => child === proc && onExit(code, signal));
    try {
      proc.send(firstMessage);
    } catch (err) {
      lastError = { text: `could not talk to the video process: ${err.message}`, fatal: false };
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }

  function onMessage(m) {
    if (!m || typeof m !== "object") return;
    if (m.type === "log") {
      log(`🎬 ${m.text}`);
      if (m.alert) {
        note = m.text.replace(/^⚠️\s*/, "");
        alert(`🎬 ${m.text}`);
      }
    } else if (m.type === "op") {
      if (job === "stream" && !stopping) opts.sendOp(m.op, m.d);
      // While stopping, only "end the stream" is still passed on.
      else if (job === "stream" && m.op === 19) opts.sendOp(m.op, m.d);
    } else if (m.type === "prepared") {
      file = m.file;
      pieces = Array.isArray(m.pieces) && m.pieces.length > 1 ? m.pieces : null;
      if (!m.backup) note = null;
      what = m.backup
        ? "the backup video"
        : pieces
          ? `${pieces.length} videos${opts.job.shuffle ? ", shuffled" : ", in order"}`
          : m.count ? "1 video" : "the video";
      const size = `${(m.size / 1048576).toFixed(0)} MB`;
      const label = m.count ? `${m.count} video${m.count === 1 ? "" : "s"}` : m.backup ? "Backup video" : "Video";
      const left = m.count && m.total > m.count ? ` — ${m.total - m.count} left out, see above` : "";
      log(
        m.cached
          ? `🎬 ${m.count ? `${label} ${m.count === 1 ? "is" : "are"}` : `${label} file is`} ready (${size}, kept from before)${left}`
          : `🎬 ${label} prepared in ${gap((m.seconds || 0) * 1000)} (${size})${left}`
      );
    } else if (m.type === "state" && m.state === "voice") {
      reached = "voice";
      needFresh = false;
      refreshes = 0;
      workedKey = runKey;
    } else if (m.type === "state" && m.state === "playing") {
      reached = "playing";
      phase = "playing";
      playingSince = now();
      lastAlive = now();
      log(`🎬 Video is playing in the voice channel (${pieces ? what : what === "the backup video" ? "the backup video, on a loop" : "on a loop"})`);
      if (!announced) {
        announced = true;
        alert("🎬 The video stream is live in the voice channel.");
      }
    } else if (m.type === "alive") lastAlive = now();
    else if (m.type === "error") lastError = { text: m.text, fatal: !!m.fatal, stage: m.stage };
  }

  function onExit(code, signal) {
    const kind = job;
    const wasStopping = stopping;
    const ranFor = playingSince ? now() - playingSince : 0;
    child = null;
    job = null;
    runKey = null;
    stopping = false;
    playingSince = 0;
    if (killTimer) clearTimeout(killTimer);
    killTimer = null;

    if (kind === "prepare" && file && !lastError) {
      phase = "idle";
      failures = 0;
    } else if (wasStopping) {
      phase = "idle";
    } else {
      if (ranFor >= settledAfter) failures = 0;
      const text = lastError ? lastError.text : `the video process ended (${signal || `exit ${code}`})`;
      if (kind === "stream" && reached === null) needFresh = true; // the media-server details may be stale
      failed(text, !!(lastError && lastError.fatal));
    }
    setImmediate(tick);
  }

  function failed(text, fatal) {
    failures++;
    lastError = { text, fatal };
    if (fatal || failures >= maxFailures) {
      giveUp(text);
      return;
    }
    const wait = backoff[Math.min(failures - 1, backoff.length - 1)];
    nextTryAt = now() + wait;
    phase = "waiting";
    log(`⚠️ Video: ${text}. Trying again in ${gap(wait)} (try ${failures + 1} of ${maxFailures}).`);
  }

  function giveUp(text) {
    if (gaveUp) return;
    gaveUp = text;
    phase = "off";
    const message = `Video stream switched off: ${text}.`;
    log(`❌ ${message} The account stays in voice as before.`);
    alert(`❌ ${message} The account stays in voice as before.`);
    if (opts.onGiveUp) opts.onGiveUp(text);
  }

  function stopChild(reason) {
    if (!child || stopping) return;
    stopping = true;
    if (job === "stream" && reason) log(`🎬 Stopping the video (${reason})`);
    const proc = child;
    try { proc.send({ type: "stop" }); } catch { /* ignore */ }
    killTimer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
    }, opts.killAfter || 3000);
    if (killTimer.unref) killTimer.unref();
  }

  function tick() {
    if (!opts.wanted()) {
      if (child && job === "stream") stopChild("switched off");
      if (!child) phase = "idle";
      return;
    }
    if (gaveUp) return;

    // A run that hangs is ended and counted as a failure.
    if (child && !stopping) {
      const limit = job === "prepare" ? prepareTimeout : reached === "playing" ? aliveTimeout : startTimeout;
      const since = job === "prepare" || reached === "playing" ? lastAlive : startedAt;
      if (now() - since > limit) {
        lastError = {
          text: job === "prepare" ? "preparing the video made no progress for a long time" : reached === "playing" ? "the video process stopped responding" : "the stream did not start in time",
          fatal: false,
        };
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        return;
      }
      if (reached === "playing" && failures && now() - playingSince >= settledAfter) failures = 0;
    }

    if (!file) {
      if (child || now() < nextTryAt) return;
      phase = "preparing";
      spawnWorker("prepare", { type: "prepare", ...opts.job });
      return;
    }

    const key = keyOf(ctx);
    if (child) {
      if (job === "stream" && !stopping && key !== runKey) stopChild(ctx ? "the voice connection changed" : "no longer in the voice channel");
      return;
    }
    if (!ctx) {
      phase = "idle";
      noServerSince = 0;
      return;
    }
    if (!key) {
      // In the channel, but Discord has not said which media server to use.
      if (!noServerSince) noServerSince = now();
      if (now() - noServerSince > refreshWait * 2 && now() - refreshAskedAt > 600000) askFresh("Discord did not send the media-server details");
      return;
    }
    noServerSince = 0;
    if (now() < nextTryAt) return;
    // Discord only accepts the media-server details for a short while after the
    // join (seen live: refused when 53s old). Details that are old and have
    // never carried a connection are replaced first, by leaving and rejoining.
    // That is visible to everyone in the channel, so at most twice in a row.
    if ((needFresh || key !== workedKey) && refreshes < 2 && now() - (ctx.serverAt || 0) > freshFor) {
      needFresh = false;
      refreshes++;
      askFresh("the media-server details are old");
      return;
    }
    needFresh = false;
    // Just asked for fresh details: wait for them (but not forever).
    if (refreshAskedAt && (ctx.serverAt || 0) < refreshAskedAt && now() - refreshAskedAt < refreshWait) return;

    phase = "connecting";
    runKey = key;
    log(`🎬 Starting the video stream${failures ? ` (try ${failures + 1})` : ""}…`);
    spawnWorker("stream", {
      type: "start",
      file,
      pieces,
      shuffle: !!opts.job.shuffle,
      userId: ctx.userId,
      guildId: ctx.guildId,
      channelId: ctx.channelId,
      sessionId: ctx.sessionId,
      endpoint: ctx.endpoint,
      token: ctx.token,
    });
  }

  function askFresh(why) {
    refreshAskedAt = now();
    log(`🎬 Rejoining the voice channel for a fresh media connection (${why})`);
    try {
      opts.refreshVoice();
    } catch (err) {
      log(`⚠️ Video: could not rejoin (${err.message})`);
    }
  }

  const timer = setInterval(tick, tickEvery);
  if (timer.unref) timer.unref();

  return {
    // Call whenever the account's place in voice may have changed.
    // c: { userId, guildId, channelId, sessionId, endpoint, token, serverAt } or null.
    sync(c) {
      ctx = c || null;
      tick();
    },
    // Stream-related gateway messages from Discord go to the worker.
    onGateway(t, d) {
      if (!child || job !== "stream" || stopping) return;
      try { child.send({ type: "gateway", t, d }); } catch { /* ignore */ }
    },
    // Discord refused the stream outright (e.g. no permission): stop trying.
    refuse(text) {
      if (!opts.wanted() || gaveUp) return;
      if (child && job === "stream") stopChild(null);
      giveUp(text);
    },
    // True while the video is in charge of the LIVE badge.
    owns() {
      return opts.wanted() && !gaveUp;
    },
    playing: () => phase === "playing" && !!child,
    // Start over (after "!video on").
    reset() {
      gaveUp = null;
      failures = 0;
      nextTryAt = 0;
      lastError = null;
      needFresh = false;
      refreshes = 0;
      announced = false;
      if (!child) phase = "idle";
      tick();
    },
    // Look the videos up again (a changed playlist) and prepare what is new.
    // The stream pauses while that is done.
    reload() {
      file = null;
      pieces = null;
      gaveUp = null;
      failures = 0;
      nextTryAt = 0;
      lastError = null;
      if (child && job === "stream") stopChild("fetching the videos again");
      if (!child) phase = "idle";
      tick();
    },
    stop(reason) {
      stopChild(reason || "shutting down");
    },
    shutdown() {
      clearInterval(timer);
      if (child) {
        try { child.send({ type: "stop" }); } catch { /* ignore */ }
        const proc = child;
        const t = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* ignore */ } }, 1000);
        if (t.unref) t.unref();
      }
    },
    status() {
      if (!opts.wanted()) return "off";
      if (gaveUp) return `switched off after errors (${gaveUp})`;
      if (phase === "playing" && child) {
        const extra = [what === "the video" ? null : what, note].filter(Boolean).join(" — ");
        return `playing for ${gap(now() - playingSince)}${extra ? ` (${extra})` : ""}`;
      }
      if (phase === "preparing") return `preparing the video file (${gap(now() - startedAt)} so far)`;
      if (phase === "connecting") return "connecting to Discord";
      if (phase === "waiting") return `waiting ${gap(nextTryAt - now())} before trying again (${lastError ? lastError.text : "error"})`;
      if (!file) return "waiting to prepare the video file";
      if (!ctx) return "ready — waiting for the account to be in the voice channel";
      if (!keyOf(ctx)) return "ready — waiting for Discord's media-server details";
      return "starting";
    },
    _state: () => ({ phase, failures, file, gaveUp, job, needFresh }),
  };
}

module.exports = { createVideo, BACKOFF };
