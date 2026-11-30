// Offline test (real Eris, fake socket, stand-in video process): a YouTube
// playlist in VIDEO_URL — what the video process is asked to prepare, what the
// log and the alerts channel say, and "!video reload".
// Run with: npm test (takes ~5s)
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const h = require("./harness.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "playlist-app-test-"));
const PLAN = path.join(dir, "plan.json");
const LOG = path.join(dir, "log.jsonl");
const plan = (p) => fs.writeFileSync(PLAN, JSON.stringify(p));
const WARNING = "⚠️ The videos could not be used (YouTube: YouTube asks this server to sign in). Playing the backup video instead.";
plan({ prepared: { backup: true }, prepareLog: { text: WARNING, alert: true } });
fs.writeFileSync(LOG, "");
const seen = () => fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const of = (kind) => seen().filter((e) => e.got === kind);

h.start({
  VIDEO: "on",
  // As pasted from a chat: "&amp;" for "&", and a second link after a space.
  VIDEO_URL: " https://youtube.com/playlist?list=PLtest&amp;si=Tracking123  https://example.test/extra.mp4 ",
  VIDEO_MAX_MB: "120",
  VIDEO_WORKER: path.join(__dirname, "fakes", "video_worker.js"),
  VIDEO_BACKOFF: "80,80,80,80",
  VIDEO_TICK: "25",
  FAKE_VIDEO_PLAN: PLAN,
  FAKE_VIDEO_LOG: LOG,
  ALERT_WEBHOOK_URL: "https://discord.com/api/webhooks/1/secret-part",
  LIVE_RETRY: "100000",
});
const alerts = [];
global.fetch = async (url, options) => {
  alerts.push(JSON.parse(options.body).content);
  return { ok: true, status: 204, headers: { get: () => null }, text: async () => "" };
};
const replies = [];
require("eris").Client.prototype.createMessage = async (channelId, content) => { replies.push(content); return { id: "1" }; };
let nextId = 9000;
const say = (content) =>
  h.dispatch("MESSAGE_CREATE", {
    id: String(++nextId), channel_id: "444444444444444444", content, type: 0, timestamp: new Date().toISOString(),
    author: { id: h.ME, username: "me", discriminator: "0" },
    mentions: [], mention_roles: [], attachments: [], embeds: [],
  });
const KEY = `guild:${h.GUILD}:${h.VC}:${h.ME}`;
const logged = (text) => h.logs.some((l) => l.includes(text));
const count = (text) => h.logs.filter((l) => l.includes(text)).length;
const up = async (token, starts) => {
  h.dispatch("VOICE_SERVER_UPDATE", { guild_id: h.GUILD, endpoint: "media.test:443", token });
  await h.until(() => of("start").length === starts, `stream start ${starts}`);
  h.dispatch("STREAM_CREATE", { stream_key: KEY, rtc_server_id: "999", viewer_ids: [], region: "x", paused: false });
  h.dispatch("STREAM_SERVER_UPDATE", { stream_key: KEY, endpoint: "stream.test:443", token: "stream-token" });
  await h.until(() => count("🎬 Video is playing") === starts, `playing ${starts}`);
};

h.finish("PLAYLIST TEST", async () => {
  await h.until(() => of("prepare").length === 1, "asked to prepare");
  assert(logged("🎬 Video stream: on (720p, 30 fps) from YouTube: https://youtube.com/playlist?list=PLtest&si=Tracking123 and 1 more"), h.logs.join("\n"));
  const job = of("prepare")[0].job;
  assert.deepStrictEqual(job.sources, ["https://youtube.com/playlist?list=PLtest&si=Tracking123", "https://example.test/extra.mp4"]);
  assert(/^https:\/\/github\.com\/.+\.mp4$/.test(job.backup), "the built-in video is the backup");
  assert.deepStrictEqual([job.maxMb, job.maxVideos, job.height], [120, 50, 720]);

  // YouTube said no → said in the log and in the alerts channel; the backup plays.
  await h.until(() => logged(`🎬 ${WARNING}`) && logged("🎬 Backup video prepared in 2s (3 MB)"), "backup noted");
  await h.until(() => alerts.some((a) => a.endsWith(`🎬 ${WARNING}`)), "alert posted");
  await h.until(() => h.socket() && h.sentOp(2).length === 1, "login");
  h.ready();
  await h.until(() => h.sentOp(4).length === 1, "join");
  h.voiceState(h.VC);
  await up("voice-token-1", 1);
  assert(logged("🎬 Video is playing in the voice channel (the backup video, on a loop)"));
  assert.deepStrictEqual([of("start")[0].job.pieces, of("start")[0].job.shuffle], [null, true]);
  say("!video");
  await h.until(
    () => replies.some((r) => /^Video stream: playing for \d+s \(the backup video — The videos could not be used \(YouTube: YouTube asks this server to sign in\)\. Playing the backup video instead\.\)\. Source: the YouTube link in VIDEO_URL and 1 more\.$/.test(r)),
    "!video says what plays, why, and where it comes from"
  );

  // "!video reload": the stream stops, the list is prepared again, the stream comes back.
  const PIECES = [1, 2, 3, 4, 5, 6, 7].map((n) => `/tmp/fake-piece-${n}.mkv`);
  plan({ prepared: { count: 7, total: 9, file: PIECES[0], pieces: PIECES } });
  say("!video reload");
  await h.until(() => replies.some((r) => r.startsWith("Looking the videos up again.")), "reload reply");
  await h.until(() => of("stop").length === 1 && logged("🎬 Stopping the video (fetching the videos again)"), "stream stopped for the reload");
  await h.until(() => of("prepare").length === 2, "prepared again");
  await h.until(() => logged("🎬 7 videos prepared in 2s (3 MB) — 2 left out, see above"), "playlist summary");
  await h.until(() => of("start").length === 2, "stream started again without a new join");
  assert.strictEqual(h.sentOp(4).filter((p) => p.d.channel_id === null).length, 0, "the account never left the channel");
  await up("voice-token-1", 2);
  assert.deepStrictEqual([of("start")[1].job.pieces, of("start")[1].job.shuffle], [PIECES, true], "the stream is given all the videos, to be shuffled");
  assert(logged("🎬 Video is playing in the voice channel (7 videos, shuffled)"));
  say("!video");
  await h.until(() => replies.some((r) => /^Video stream: playing for \d+s \(7 videos, shuffled\)\. Source: /.test(r)), "!video names the playlist");
  assert.strictEqual(count("⚠️ Video:"), 0, "a reload is not counted as a failure");

  // A file kept from before.
  plan({ prepared: { count: 7, total: 9, cached: true, file: PIECES[0], pieces: PIECES } });
  say("!video reload");
  await h.until(() => logged("🎬 7 videos are ready (3 MB, kept from before)"), "kept file noted");
  await h.until(() => of("start").length === 3, "and played");

  // Reloading while the video is off does nothing.
  say("!video off");
  await h.until(() => replies.includes("Video stream off."), "off");
  const prepares = of("prepare").length;
  say("!video reload");
  await h.until(() => replies.includes("The video stream is off. Send !video on first."), "reload refused while off");
  await h.sleep(200);
  assert.strictEqual(of("prepare").length, prepares);
  assert(!h.logs.some((l) => /voice-token|stream-token|secret-part/.test(l)), "no media tokens or links in the log");
});
