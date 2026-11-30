// Offline test (real Eris, fake socket, stand-in video process): when the video
// process is started and stopped, what it is given, which of its gateway
// messages are passed on, retries, the rejoin for fresh media details, giving
// up, and the chat commands. Run with: npm test (takes ~10s)
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const h = require("./harness.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "video-test-"));
const PLAN = path.join(dir, "plan.json");
const LOG = path.join(dir, "log.jsonl");
const plan = (p) => fs.writeFileSync(PLAN, JSON.stringify(p));
plan({});
fs.writeFileSync(LOG, "");
const seen = () => fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const starts = () => seen().filter((e) => e.got === "start");

h.start({
  VIDEO: "on",
  VIDEO_URL: "https://example.test/clip.mp4",
  VIDEO_WORKER: path.join(__dirname, "fakes", "video_worker.js"),
  VIDEO_BACKOFF: "80,80,80,80,80,80,80,80", // eight tries before giving up
  VIDEO_FRESH_FOR: "150", // media details older than this count as old
  VIDEO_TICK: "25",
  VIDEO_REFRESH_WAIT: "400",
  FAKE_VIDEO_PLAN: PLAN,
  FAKE_VIDEO_LOG: LOG,
  ALERT_WEBHOOK_URL: "https://discord.com/api/webhooks/1/secret-part",
  REJOIN_DELAY: "40",
  WATCHDOG_INTERVAL: "60",
  LIVE_RETRY: "100000",
});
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
const leaves = () => h.sentOp(4).filter((p) => p.d.channel_id === null).length;
const joins = () => h.sentOp(4).filter((p) => p.d.channel_id === h.VC).length;
const server = (token) => h.dispatch("VOICE_SERVER_UPDATE", { guild_id: h.GUILD, endpoint: "media.test:443", token });
const streamUp = () => {
  h.dispatch("STREAM_CREATE", { stream_key: KEY, rtc_server_id: "999", viewer_ids: [], region: "x", paused: false });
  h.dispatch("STREAM_SERVER_UPDATE", { stream_key: KEY, endpoint: "stream.test:443", token: "stream-token" });
};

h.finish("VIDEO TEST", async () => {
  // The file is prepared straight away, before the account is even online.
  await h.until(() => logged("🎬 Video prepared in 2s (3 MB)"), "video prepared at start");
  const prep = seen().find((e) => e.got === "prepare");
  assert.deepStrictEqual(prep.job.sources, ["https://example.test/clip.mp4"]);
  assert(/^https:\/\/github\.com\/.+\.mp4$/.test(prep.job.backup), "the built-in video is the backup");
  assert.deepStrictEqual([prep.job.height, prep.job.fps, prep.job.bitrate], [720, 30, 2500]);
  assert.deepStrictEqual(prep.secrets, [], "the video process is not given the token or the alerts link");

  await h.until(() => h.socket() && h.sentOp(2).length === 1, "login");
  h.ready();
  await h.until(() => joins() === 1, "join");
  h.voiceState(h.VC);
  await h.sleep(200);
  assert.strictEqual(starts().length, 0, "no stream before Discord names the media server");
  assert.strictEqual(h.sentOp(18).length, 0, "the plain LIVE badge is not asked for while the video is in charge");

  // Media-server details arrive → the stream process starts with them.
  server("voice-token-1");
  await h.until(() => starts().length === 1, "stream process started");
  const job = starts()[0].job;
  assert.deepStrictEqual(
    { userId: job.userId, guildId: job.guildId, channelId: job.channelId, sessionId: job.sessionId, endpoint: job.endpoint, token: job.token, file: job.file },
    { userId: h.ME, guildId: h.GUILD, channelId: h.VC, sessionId: "gateway-session", endpoint: "media.test:443", token: "voice-token-1", file: "/tmp/fake-video.mkv" }
  );
  assert.deepStrictEqual(starts()[0].secrets, []);
  // Its stream messages are passed on; its "join voice" message is not.
  await h.until(() => h.sentOp(18).length === 1 && h.sentOp(22).length === 1, "stream messages passed on");
  assert.deepStrictEqual(h.sentOp(18)[0].d, { type: "guild", guild_id: h.GUILD, channel_id: h.VC, preferred_region: null });
  assert.strictEqual(h.sentOp(4).length, 1, "the worker cannot change the voice state");
  streamUp();
  await h.until(() => logged("🎬 Video is playing in the voice channel"), "playing");
  assert.deepStrictEqual(seen().filter((e) => e.got === "gateway").map((e) => e.t), ["STREAM_CREATE", "STREAM_SERVER_UPDATE"]);
  h.voiceState(h.VC, "gateway-session", { self_stream: true });
  say("!video");
  await h.until(() => replies.some((r) => /^Video stream: playing for \d+s\. Source: the video in VIDEO_URL\.$/.test(r)), "!video reply");
  await h.sleep(300);
  assert.strictEqual(starts().length, 1, "left alone while it plays");
  assert.strictEqual(h.sentOp(18).length, 1);

  // Kicked → the stream is stopped; after the rejoin it starts with the new details.
  h.voiceState(null);
  await h.until(() => seen().some((e) => e.got === "stop"), "stopped on kick");
  await h.until(() => joins() === 2, "rejoin");
  h.voiceState(h.VC);
  await h.sleep(150);
  assert.strictEqual(starts().length, 1, "the old media details are not reused after a rejoin");
  server("voice-token-2");
  await h.until(() => starts().length === 2 && starts()[1].job.token === "voice-token-2", "restarted with new details");
  streamUp();
  await h.until(() => count("🎬 Video is playing") === 2, "playing again");

  // Discord ends the stream → a new try after a pause, without leaving the channel.
  h.dispatch("STREAM_DELETE", { stream_key: KEY, reason: "stream_ended" });
  await h.until(() => logged("⚠️ Video: Discord ended the stream (stream_ended). Trying again in"), "failure reported");
  await h.until(() => starts().length === 3, "tried again");
  assert.strictEqual(leaves(), 0, "no rejoin needed when the media connection had worked");
  streamUp();
  await h.until(() => count("🎬 Video is playing") === 3, "playing a third time");

  // The media connection itself fails → rejoin for fresh details (at most twice), then give up.
  plan({ start: "novoice" });
  h.dispatch("STREAM_DELETE", { stream_key: KEY, reason: "stream_ended" });
  let token = 3;
  // Play Discord's part each time the app leaves on purpose.
  let handledLeaves = 0;
  const end = Date.now() + 8000;
  while (!logged("❌ Video stream switched off") && Date.now() < end) {
    if (leaves() > handledLeaves) {
      handledLeaves = leaves();
      const before = joins();
      h.voiceState(null);
      await h.until(() => joins() === before + 1, "rejoin after a refresh");
      h.voiceState(h.VC);
      server(`voice-token-${token++}`);
    }
    await h.sleep(10);
  }
  assert(logged("❌ Video stream switched off: Discord's voice server did not answer within 30s."), "gave up with the reason");
  assert.strictEqual(leaves(), 2, "rejoined for fresh details twice, no more");
  assert.strictEqual(count("Rejoining the voice channel for a fresh media connection"), 2);
  assert.strictEqual(count("⚠️ No longer in"), 1, "only the real kick is reported as one");
  // …and the plain badge takes over.
  await h.until(() => logged("🔴 Asked Discord for the LIVE badge") && h.sentOp(18).length >= 4, "falls back to the badge");
  const startsAfterGiveUp = starts().length;
  await h.sleep(400);
  assert.strictEqual(starts().length, startsAfterGiveUp, "no more tries after giving up");
  say("!video");
  await h.until(() => replies.some((r) => r.startsWith("Video stream: switched off after errors (")), "status after giving up");

  // "!video on" starts over.
  plan({});
  say("!video on");
  await h.until(() => starts().length === startsAfterGiveUp + 1, "started again on request");
  streamUp();
  await h.until(() => count("🎬 Video is playing") === 4, "playing after !video on");

  // Refused for lack of permission → off at once, with the reason, no retries.
  h.dispatch("STREAM_DELETE", { stream_key: KEY, reason: "unauthorized" });
  await h.until(() => logged('❌ Video stream switched off: Discord refused the stream (unauthorized) — the account most likely lacks the "Video" permission'), "refusal explained");
  await h.sleep(400);
  assert.strictEqual(starts().length, startsAfterGiveUp + 1);

  // "!video off" is remembered and stops a running stream.
  say("!video on");
  await h.until(() => starts().length === startsAfterGiveUp + 2, "on again");
  streamUp();
  await h.until(() => count("🎬 Video is playing") === 5, "playing before !video off");
  const stops = seen().filter((e) => e.got === "stop").length;
  say("!video off");
  await h.until(() => replies.includes("Video stream off.") && seen().filter((e) => e.got === "stop").length === stops + 1, "stopped by !video off");
  say("!video");
  await h.until(() => replies.includes("Video stream: off. Source: the video in VIDEO_URL."), "status off");
  await h.sleep(300);
  assert.strictEqual(starts().length, startsAfterGiveUp + 2, "stays off");

  // Details that are already old and were never used (the video file took a
  // while to prepare, say): rejoin first, instead of a try that must fail.
  let before = joins();
  h.voiceState(null);
  await h.until(() => joins() === before + 1, "rejoin while the video is off");
  h.voiceState(h.VC);
  server("voice-token-unused");
  await h.sleep(300);
  const [leftBefore, failuresBefore, startsBefore] = [leaves(), count("⚠️ Video:"), starts().length];
  say("!video on");
  await h.until(() => leaves() === leftBefore + 1, "leaves for fresh details before the first try");
  assert.strictEqual(starts().length, startsBefore, "no try with the old details");
  before = joins();
  h.voiceState(null);
  await h.until(() => joins() === before + 1, "comes straight back");
  h.voiceState(h.VC);
  server("voice-token-fresh");
  await h.until(() => starts().length === startsBefore + 1, "starts with the fresh details");
  assert.strictEqual(starts().pop().job.token, "voice-token-fresh");
  assert.strictEqual(count("⚠️ Video:"), failuresBefore, "without a failed try first");
  assert(!h.logs.some((l) => /voice-token|stream-token|secret-part/.test(l)), "no media tokens or links in the log");
});
