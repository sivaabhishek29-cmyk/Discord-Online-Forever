// Stand-in for video_worker.js in tests: follows the same message protocol,
// with behaviour chosen by the file named in FAKE_VIDEO_PLAN, and writes what
// it was told to FAKE_VIDEO_LOG (one JSON object per line).
const fs = require("fs");
const plan = () => {
  try { return JSON.parse(fs.readFileSync(process.env.FAKE_VIDEO_PLAN, "utf8")); } catch { return {}; }
};
const note = (entry) => fs.appendFileSync(process.env.FAKE_VIDEO_LOG, `${JSON.stringify(entry)}\n`);
const send = (m) => new Promise((r) => process.send(m, r));
const secrets = Object.entries(process.env).filter(([k, v]) => /token|webhook/i.test(k) || /^A{26}\./.test(v)).map(([k]) => k);

let got = {};
process.on("message", async (m) => {
  if (m.type === "prepare") {
    note({ got: "prepare", job: m, secrets });
    if (plan().prepare === "fail") {
      await send({ type: "error", text: "The video could not be prepared (boom)", fatal: false, stage: "preparing" });
      return process.exit(1);
    }
    if (plan().prepareLog) await send({ type: "log", ...plan().prepareLog });
    await send({ type: "prepared", file: "/tmp/fake-video.mkv", size: 3 * 1048576, seconds: 2, ...(plan().prepared || {}) });
    return process.exit(0);
  }
  if (m.type === "start") {
    note({ got: "start", job: m, secrets });
    const mode = plan().start || "ok";
    await send({ type: "op", op: 4, d: { guild_id: m.guildId, channel_id: m.channelId, self_mute: false, self_deaf: true, self_video: false } });
    if (mode === "fatal") {
      await send({ type: "error", text: "The video software could not be loaded on this server: nope", fatal: true, stage: "starting" });
      return process.exit(1);
    }
    if (mode === "novoice") {
      await send({ type: "error", text: "Discord's voice server did not answer within 30s", fatal: false, stage: "voice" });
      return process.exit(1);
    }
    await send({ type: "state", state: "voice" });
    const key = `guild:${m.guildId}:${m.channelId}:${m.userId}`;
    await send({ type: "op", op: 18, d: { type: "guild", guild_id: m.guildId, channel_id: m.channelId, preferred_region: null } });
    await send({ type: "op", op: 22, d: { stream_key: key, paused: false } });
    return;
  }
  if (m.type === "gateway") {
    note({ got: "gateway", t: m.t, d: m.d });
    if (m.t === "STREAM_DELETE") {
      await send({ type: "error", text: `Discord ended the stream (${m.d.reason})`, fatal: false, stage: "playing" });
      await send({ type: "op", op: 19, d: { stream_key: m.d.stream_key } });
      return process.exit(1);
    }
    got[m.t] = true;
    if (got.STREAM_CREATE && got.STREAM_SERVER_UPDATE && !got.playing) {
      got.playing = true;
      await send({ type: "state", state: "playing" });
      setInterval(() => send({ type: "alive", seconds: 1 }), 50);
    }
    return;
  }
  if (m.type === "stop") {
    note({ got: "stop" });
    if (got.playing) await send({ type: "op", op: 19, d: { stream_key: "from-stop" } });
    process.exit(0);
  }
});
process.on("disconnect", () => process.exit(0));
