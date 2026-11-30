// Offline test of the "several videos / YouTube playlist" part of
// video_worker.js, with stand-ins for ffmpeg and yt-dlp: what is asked of
// YouTube, how each video is prepared, what is left out and why, the size
// limit, reuse of videos from an earlier run, and the backup video.
// Run with: npm test (takes ~10s)
const assert = require("assert");
const { fork } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "playlist-test-"));
const FFLOG = path.join(dir, "ffmpeg.jsonl");
const YTLOG = path.join(dir, "ytdlp.jsonl");
const LIST = path.join(dir, "list.json");
const WORK = path.join(dir, "work");
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const reset = () => { fs.rmSync(FFLOG, { force: true }); fs.rmSync(YTLOG, { force: true }); };
const after = (args, flag) => args[args.indexOf(flag) + 1];
const looks = () => lines(FFLOG).filter((a) => a[0] === "-hide_banner");
const encodes = () => lines(FFLOG).filter((a) => a.includes("libx264"));
const listings = () => lines(YTLOG).filter((a) => a.includes("--dump-single-json"));
const downloads = () => lines(YTLOG).filter((a) => a.includes("-o"));
const playlist = (...entries) => fs.writeFileSync(LIST, JSON.stringify({ _type: "playlist", id: "PLtest", title: "Night drive", entries }));
const entry = (id, title, duration = 200, more = {}) => ({ _type: "url", ie_key: "Youtube", id, url: `https://www.youtube.com/watch?v=${id}`, title, duration, ...more });

const BACKUP = path.join(dir, "backup.mp4");
fs.writeFileSync(BACKUP, "the backup video");
const LINK = "https://youtube.com/playlist?list=PLtest&amp;si=TrackingCode123";
const JOB = { sources: [LINK], backup: BACKUP, height: 720, fps: 30, bitrate: 2500, maxMb: 300, maxVideos: 50, workDir: WORK };
const names = (r) => r.prepared.pieces.map((p) => path.basename(p));

async function prepare(job, env = {}) {
  const proc = fork(path.join(__dirname, "..", "video_worker.js"), [], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      PATH: process.env.PATH,
      VIDEO_FFMPEG: path.join(__dirname, "fakes", "ffmpeg"),
      VIDEO_YTDLP: path.join(__dirname, "fakes", "yt-dlp"),
      FAKE_FFMPEG_LOG: FFLOG,
      FAKE_YTDLP_LOG: YTLOG,
      FAKE_YTDLP_LIST: LIST,
      ...env,
    },
  });
  const got = [];
  let out = "";
  proc.stdout.on("data", (c) => { out += c; });
  proc.stderr.on("data", (c) => { out += c; });
  proc.on("message", (m) => got.push(m));
  proc.send({ type: "prepare", ...job });
  const code = await new Promise((resolve) => proc.on("exit", resolve));
  const of = (type) => got.filter((m) => m.type === type);
  if (out.trim()) throw new Error(`the worker wrote to its output:\n${out}`);
  return { code, prepared: of("prepared")[0], error: of("error")[0], logs: of("log").map((m) => m.text), alerts: of("log").filter((m) => m.alert).map((m) => m.text) };
}

(async () => {
  // --- a YouTube playlist ------------------------------------------------------
  const c1 = path.join(dir, "c1");
  playlist(
    entry("aaaaaaaaaa1", "First song"),
    entry("bbbbbbbbbb2", "[Private video]", null),
    entry("cccccccccc3", "Gone since"),
    entry("dddddddddd4", "Second song"),
    entry("eeeeeeeeee5", "A three hour mix", 3 * 3600),
    entry("ffffffffff6", "On air", null, { live_status: "is_live" })
  );
  let r = await prepare({ ...JOB, cacheDir: c1 }, { FAKE_YTDLP_BAD: "cccccccccc3" });
  assert.strictEqual(r.code, 0, JSON.stringify(r));
  assert.strictEqual(lines(YTLOG)[0][0], "-U", "yt-dlp is brought up to date first");
  const asked = listings()[0];
  assert.strictEqual(asked[asked.length - 1], "https://youtube.com/playlist?list=PLtest", "the link is tidied: '&amp;' read as '&', tracking code dropped");
  assert(asked.includes("--flat-playlist") && after(asked, "--playlist-end") === "51");
  assert.strictEqual(after(asked, "--js-runtimes"), `node:${process.execPath}`, "yt-dlp may use Node for YouTube's puzzles");
  assert.deepStrictEqual(downloads().map((a) => a[a.length - 1].split("v=")[1]), ["aaaaaaaaaa1", "cccccccccc3", "dddddddddd4"], "only what can be played is downloaded, in order");
  assert.deepStrictEqual([after(downloads()[0], "-S"), after(downloads()[0], "--max-filesize")], ["res:720", "200M"], "no bigger than needed");
  assert(downloads()[0].includes("--no-playlist") && after(downloads()[0], "--ffmpeg-location").endsWith("ffmpeg"));

  assert.strictEqual(encodes().length, 2, "one piece per usable video");
  const enc = encodes()[0];
  assert.strictEqual(path.basename(after(enc, "-i")), "get-1.mkv", "the finished download is used, not a leftover part");
  assert.strictEqual(
    after(enc, "-vf"),
    "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p",
    "every piece gets the same 16:9 frame; the rest is black"
  );
  assert.deepStrictEqual([after(enc, "-crf"), after(enc, "-maxrate"), after(enc, "-bf"), after(enc, "-c:a"), after(enc, "-ar")], ["23", "2500k", "0", "libopus", "48000"]);
  assert(enc.includes("-force_key_frames") && !enc.includes("anullsrc") && !enc.includes("-shortest"));
  assert.strictEqual(after(enc, "-fs"), String(300 * 1048576), "a piece cannot outgrow the size limit");
  assert.strictEqual(after(encodes()[1], "-fs"), String(300 * 1048576 - 2048), "…nor the room that is left");
  assert(enc[enc.length - 1].endsWith(".mkv.part"), "written under another name until it is complete");
  assert(!lines(FFLOG).some((a) => a.includes("concat")), "the videos are not joined into one file");

  assert(r.prepared && !r.prepared.cached && r.prepared.count === 2 && r.prepared.total === 6 && r.prepared.size === 4096, JSON.stringify(r.prepared));
  assert.strictEqual(r.prepared.pieces.length, 2);
  assert.strictEqual(r.prepared.file, r.prepared.pieces[0]);
  for (const p of r.prepared.pieces) assert(/^p-[0-9a-f]{16}\.mkv$/.test(path.basename(p)) && fs.statSync(p).size === 2048, p);
  const folder = path.dirname(r.prepared.pieces[0]);
  assert(/^video-[0-9a-f]{16}\.d$/.test(path.basename(folder)) && path.dirname(folder) === c1);
  assert.deepStrictEqual(fs.readdirSync(c1), [path.basename(folder)], "nothing else is left in the cache folder");
  assert.deepStrictEqual(fs.readdirSync(folder).sort(), ["list.json", ...names(r)].sort(), "no half-made files are left");
  assert(!fs.existsSync(WORK), "downloads are removed");
  const said = r.logs.join("\n");
  assert(said.includes('YouTube playlist "Night drive": 6 videos'));
  assert(said.includes('Video 1 of 6 is ready: "First song"') && said.includes('Video 4 of 6 is ready: "Second song"'));
  assert(said.includes('Video 2 of 6 left out ("[Private video]"): it is private or deleted'));
  assert(said.includes('Video 3 of 6 left out ("Gone since"): YouTube says it is not available'));
  assert(said.includes('Video 5 of 6 left out ("A three hour mix"): it is longer than 30 minutes'));
  assert(said.includes('Video 6 of 6 left out ("On air"): it is a live broadcast'));
  assert.deepStrictEqual(r.alerts, []);
  const [first, second] = names(r);

  // Next time → the videos that are there are reused; only the one that failed is asked for again.
  reset();
  r = await prepare({ ...JOB, cacheDir: c1 }, { FAKE_YTDLP_BAD: "cccccccccc3" });
  assert(r.prepared.cached && r.prepared.count === 2 && r.prepared.total === 6, JSON.stringify(r.prepared));
  assert.deepStrictEqual(names(r), [first, second]);
  assert.strictEqual(listings().length, 1, "the playlist is looked up to see whether it changed");
  assert.deepStrictEqual(downloads().map((a) => a[a.length - 1].split("v=")[1]), ["cccccccccc3"]);
  assert.strictEqual(encodes().length, 0);

  // YouTube cannot be reached → what is there is played.
  reset();
  r = await prepare({ ...JOB, cacheDir: c1 }, { FAKE_YTDLP_LIST_ERROR: "[youtube] x: Sign in to confirm you’re not a bot. Use --cookies" });
  assert(r.prepared.cached && r.prepared.count === 2, "kept from before");
  assert.deepStrictEqual(names(r), [first, second]);
  assert(r.logs.some((l) => l.includes("playing the ones kept from before")) && r.alerts.length === 0);
  assert.strictEqual(encodes().length, 0);

  // The playlist changed → only the new video is fetched; the removed one is deleted.
  reset();
  playlist(entry("gggggggggg7", "New song"), entry("aaaaaaaaaa1", "First song"));
  r = await prepare({ ...JOB, cacheDir: c1 });
  assert(!r.prepared.cached && r.prepared.count === 2 && r.prepared.total === 2, JSON.stringify(r.prepared));
  assert.deepStrictEqual(downloads().map((a) => a[a.length - 1].split("v=")[1]), ["gggggggggg7"]);
  assert.strictEqual(encodes().length, 1);
  assert(names(r)[1] === first && names(r)[0] !== second, "in the playlist's new order");
  assert(!fs.existsSync(path.join(folder, second)), "a video taken off the playlist is deleted");
  assert(r.logs.includes("Preparing 1 more video (720p, 30 fps). This can take a while…"), r.logs.join("\n"));

  // YouTube refuses a new video → the ones already here still play.
  reset();
  playlist(entry("gggggggggg7", "New song"), entry("iiiiiiiiii9", "Newest"), entry("aaaaaaaaaa1", "First song"));
  r = await prepare({ ...JOB, cacheDir: c1 }, { FAKE_YTDLP_BAD: "iiiiiiiiii9", FAKE_YTDLP_BAD_TEXT: "Sign in to confirm you’re not a bot." });
  assert(r.prepared.count === 2 && r.prepared.total === 3 && r.prepared.cached && r.alerts.length === 0, JSON.stringify(r));
  assert.strictEqual(names(r)[1], first);

  // --- when YouTube says no ------------------------------------------------------
  // The playlist cannot be read at all → the backup video, and an alert.
  reset();
  r = await prepare({ ...JOB, cacheDir: path.join(dir, "c2") }, { FAKE_YTDLP_LIST_ERROR: "[youtube:tab] PLtest: The playlist does not exist." });
  assert.strictEqual(r.code, 0);
  assert(r.prepared.backup && !r.prepared.count, "the backup video is prepared instead");
  assert.strictEqual(after(encodes()[0], "-i"), BACKUP);
  assert.strictEqual(after(encodes()[0], "-vf"), "scale=-2:'min(720,ih)'", "a single video keeps its own shape");
  assert.strictEqual(r.alerts.length, 1);
  assert(r.alerts[0].includes("YouTube says this playlist does not exist") && r.alerts[0].includes("Playing the backup video instead"), r.alerts[0]);

  // Every download is refused → stop asking after the first, then the backup.
  reset();
  playlist(entry("aaaaaaaaaa1", "First song"), entry("dddddddddd4", "Second song"), entry("gggggggggg7", "New song"));
  r = await prepare({ ...JOB, cacheDir: path.join(dir, "c3") }, {
    FAKE_YTDLP_BAD: "aaaaaaaaaa1,dddddddddd4,gggggggggg7",
    FAKE_YTDLP_BAD_TEXT: "Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication.",
  });
  assert.strictEqual(downloads().length, 2, "YouTube is not asked again and again");
  assert(!downloads()[0].includes("--extractor-args") && after(downloads()[1], "--extractor-args").startsWith("youtube:player_client="), "one more try, as other YouTube apps");
  assert(r.prepared.backup && !r.prepared.pieces && r.alerts[0].includes("YouTube asks this server to sign in"), JSON.stringify(r));
  assert(!r.logs.join("\n").includes("--cookies"), "yt-dlp's own advice is not passed on");

  // When the other apps are let in, they are used for the rest.
  reset();
  r = await prepare({ ...JOB, cacheDir: path.join(dir, "c3b") }, {
    FAKE_YTDLP_BAD: "aaaaaaaaaa1,dddddddddd4,gggggggggg7",
    FAKE_YTDLP_BAD_TEXT: "Sign in to confirm you’re not a bot.",
    FAKE_YTDLP_OK_WITH: "--extractor-args",
  });
  assert(r.prepared.count === 3 && r.alerts.length === 0, JSON.stringify(r));
  assert.deepStrictEqual(downloads().map((a) => a.includes("--extractor-args")), [false, true, true, true]);

  // …and without a backup that is an error the main app can retry later.
  r = await prepare({ ...JOB, backup: null, cacheDir: path.join(dir, "c4") }, { FAKE_YTDLP_LIST_ERROR: "HTTP Error 429: Too Many Requests" });
  assert.strictEqual(r.code, 1);
  assert(r.error.text.includes("No video could be prepared: YouTube: YouTube says this server asked too often") && r.error.fatal === false, r.error.text);

  // yt-dlp is not installed → the backup, with the reason.
  r = await prepare({ ...JOB, cacheDir: path.join(dir, "c5") }, { VIDEO_YTDLP: path.join(dir, "no-such-yt-dlp") });
  assert(r.prepared.backup && r.alerts[0].includes("yt-dlp (the YouTube downloader) is not installed"), JSON.stringify(r.alerts));

  // An older yt-dlp that does not know the Node option still works.
  reset();
  r = await prepare({ ...JOB, cacheDir: path.join(dir, "c6") }, { FAKE_YTDLP_OLD: "1" });
  assert(r.prepared.count === 3, JSON.stringify(r));
  assert(!downloads().pop().includes("--js-runtimes"));

  // A link to one video (a Short, say) is a list of one.
  reset();
  fs.writeFileSync(LIST, JSON.stringify({ id: "hhhhhhhhhh8", title: "A short", duration: 31, is_live: false }));
  r = await prepare({ ...JOB, sources: ["https://youtube.com/shorts/hhhhhhhhhh8?si=abc"], cacheDir: path.join(dir, "c7") });
  assert.strictEqual(listings()[0].pop(), "https://youtube.com/shorts/hhhhhhhhhh8");
  assert.strictEqual(downloads()[0].pop(), "https://www.youtube.com/watch?v=hhhhhhhhhh8");
  assert(r.prepared.count === 1 && r.prepared.total === 1 && r.prepared.pieces.length === 1 && r.prepared.file === r.prepared.pieces[0]);
  assert(encodes()[0].join(" ").includes("pad=1280:720"), "a tall video gets black bars at the sides");

  // --- a list of own files -------------------------------------------------------
  reset();
  const files = ["one.mp4", "mute.mp4", "broken.mp4", "four.mp4"].map((n) => path.join(dir, n));
  for (const f of files) fs.writeFileSync(f, "not really a video");
  r = await prepare(
    { ...JOB, sources: [files[0], files[1], files[2], path.join(dir, "missing.mp4"), "https://example.test/five.mp4"], cacheDir: path.join(dir, "c8") },
    { FAKE_FFMPEG_SILENT: "mute", FAKE_FFMPEG_FAIL_ON: "broken" }
  );
  assert.strictEqual(lines(YTLOG).length, 0, "yt-dlp is not needed for own files");
  assert(r.prepared.count === 3 && r.prepared.total === 4, JSON.stringify(r));
  assert.deepStrictEqual(encodes().map((a) => path.basename(after(a, "-i"))), ["one.mp4", "mute.mp4", "five.mp4"]);
  const mute = encodes()[1];
  assert(mute.includes("anullsrc=r=48000:cl=stereo") && mute.includes("-shortest") && mute.includes("1:a:0"), "a video without sound gets silence");
  assert(encodes()[2].includes("-reconnect") && !encodes()[0].includes("-reconnect"), "links are read with reconnects");
  assert(r.logs.some((l) => l.includes('Video 3 of 4 left out ("broken.mp4"): ') && l.includes("Invalid data found")));
  assert(fs.existsSync(files[0]), "own files are not deleted");

  // A playlist longer than the limit: the first ones are used, and that is said.
  reset();
  playlist(entry("aaaaaaaaaa1", "First song"), entry("dddddddddd4", "Second song"), entry("gggggggggg7", "New song"));
  r = await prepare({ ...JOB, maxVideos: 2, cacheDir: path.join(dir, "c11") });
  assert.strictEqual(after(listings()[0], "--playlist-end"), "3");
  assert(r.prepared.count === 2 && r.prepared.total === 2 && downloads().length === 2, JSON.stringify(r.prepared));
  assert(r.logs.includes('YouTube playlist "Night drive": more than 2 videos') && r.logs.includes("Only the first 2 videos are used (VIDEO_MAX_VIDEOS)"), r.logs.join("\n"));

  // --- the size limit ------------------------------------------------------------
  reset();
  r = await prepare({ ...JOB, sources: files, maxMb: 20, cacheDir: path.join(dir, "c9") }, { FAKE_FFMPEG_SIZE: String(9 * 1048576) });
  assert(r.prepared.count === 2 && r.prepared.total === 4 && r.prepared.size === 18 * 1048576, JSON.stringify(r.prepared));
  assert.deepStrictEqual(encodes().map((a) => after(a, "-fs")), [String(20 * 1048576), String(11 * 1048576)]);
  assert(r.logs.some((l) => l.includes("The size limit (20 MB) is reached: videos 3 to 4 are left out")), r.logs.join("\n"));
  // One long video is cut where the room ends.
  reset();
  r = await prepare({ ...JOB, sources: [files[0], files[3]], maxMb: 20, cacheDir: path.join(dir, "c10") }, { FAKE_FFMPEG_SIZE: String(15 * 1048576) });
  assert(r.prepared.count === 2 && r.prepared.size === 20 * 1048576);
  assert(r.logs.some((l) => l.includes('Video 2 of 2 is ready: "four.mp4" (5 MB, cut short: the size limit is reached)')), r.logs.join("\n"));
  // With more room later, the video that was cut is made again in full.
  reset();
  r = await prepare({ ...JOB, sources: [files[0], files[3]], maxMb: 40, cacheDir: path.join(dir, "c10") }, { FAKE_FFMPEG_SIZE: String(15 * 1048576) });
  assert(r.prepared.count === 2 && r.prepared.size === 30 * 1048576 && !r.prepared.cached, JSON.stringify(r.prepared));
  assert.deepStrictEqual(encodes().map((a) => path.basename(after(a, "-i"))), ["four.mp4"]);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log("PLAYLIST WORKER TEST PASSED");
})().catch((err) => {
  console.log("PLAYLIST WORKER TEST FAILED:", err.stack);
  process.exit(1);
});
