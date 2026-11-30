// Stand-in for @dank074/discord-video-stream in tests. Same shape as the parts
// video_worker.js uses; behaviour chosen by FAKE_LIB_MODE.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

const mode = process.env.FAKE_LIB_MODE || "ok";
const tell = (text) => process.send({ type: "log", text: `FAKE ${text}` });

export class Streamer {
  constructor(client) {
    this.client = client;
    this.voiceConnection = undefined;
    this.raw = new EventEmitter();
    client.on("raw", (packet) => this.raw.emit(packet.t, packet.d));
  }
  joinVoice(guildId, channelId) {
    return new Promise((resolve) => {
      const conn = { guildId, channelId, _closed: false, ws: null, streamConnection: undefined, stopped: false };
      conn.stop = () => { conn.stopped = true; tell("voice.stop"); };
      this.voiceConnection = conn;
      const got = {};
      const check = () => {
        if (got.session && got.server && mode !== "novoice") {
          tell(`joined ${JSON.stringify(got)}`);
          resolve({});
        }
      };
      this.raw.on("VOICE_STATE_UPDATE", (d) => { if (d.user_id === this.client.user.id) { got.session = d.session_id; check(); } });
      this.raw.on("VOICE_SERVER_UPDATE", (d) => { if (d.guild_id === guildId) { got.server = `${d.endpoint}/${d.token}`; check(); } });
      this.client.ws.broadcast({ op: 4, d: { guild_id: guildId, channel_id: channelId, self_mute: false, self_deaf: true, self_video: false } });
    });
  }
  createStream() {
    return new Promise((resolve) => {
      const { guildId, channelId } = this.voiceConnection;
      const key = `guild:${guildId}:${channelId}:${this.client.user.id}`;
      const stream = { _closed: false, ws: null, streamKey: null };
      this.voiceConnection.streamConnection = stream;
      const got = {};
      const check = () => { if (got.create && got.server) resolve({}); };
      this.raw.on("STREAM_CREATE", (d) => { if (d.stream_key === key) { stream.streamKey = key; got.create = true; check(); } });
      this.raw.on("STREAM_SERVER_UPDATE", (d) => { if (d.stream_key === key) { got.server = true; check(); } });
      this.client.ws.broadcast({ op: 18, d: { type: "guild", guild_id: guildId, channel_id: channelId, preferred_region: null } });
      this.client.ws.broadcast({ op: 22, d: { stream_key: key, paused: false } });
    });
  }
  stopStream() {
    const { guildId, channelId } = this.voiceConnection;
    this.client.ws.broadcast({ op: 19, d: { stream_key: `guild:${guildId}:${channelId}:${this.client.user.id}` } });
    this.voiceConnection.streamConnection = undefined;
  }
}

export function prepareStream(input, options, signal) {
  tell(`prepareStream ${JSON.stringify({ input, options })}`);
  const command = new EventEmitter();
  const promise = new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("canceled")), { once: true });
    if (mode === "ffmpegdies") setTimeout(() => reject(new Error("ffmpeg exited with code 1")), 150);
  });
  promise.catch(() => {});
  return { command, output: new PassThrough(), promise, controller: {} };
}

export async function playStream(output, streamer, options, signal) {
  tell(`playStream ${JSON.stringify(options)}`);
  await streamer.createStream();
  if (mode === "closevoice") setTimeout(() => { streamer.voiceConnection._closed = true; }, 150);
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    if (mode === "ends") setTimeout(resolve, 150);
  });
}

export const Utils = {};
export const Encoders = {};
