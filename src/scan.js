import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanLibraries } from "./library.js";
import { readLrc, pickSingableStarts } from "./lrc.js";
import { probeDuration, makeClip, removeQuiet } from "./audio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const cfg = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8"));

const libs = await scanLibraries(cfg.曲库根目录, cfg.只扫这些曲库 || [], {
  cachePath: path.join(root, "cache", "tags.json"),
  log: console,
});
console.log(`扫到 ${libs.length} 个曲库：`);
for (const l of libs) {
  const withLrc = l.songs.filter((s) => s.lrc);
  console.log(`  ${l.key}  ${l.songs.length} 首（${withLrc.length} 首有歌词）`);
  for (const s of l.songs.slice(0, 3)) {
    console.log(`     - ${s.artist || "?"} / ${s.title}  ${s.lrc ? "[有LRC]" : ""}`);
  }
}

const first = libs.find((l) => l.songs.some((s) => s.lrc));
if (first) {
  const song = first.songs.find((s) => s.lrc);
  const dur = await probeDuration(song.file);
  const lines = readLrc(song.lrc);
  const usable = pickSingableStarts(lines, dur, cfg.默认时长);
  console.log(`\n样例：${song.title}`);
  console.log(`  时长 ${dur.toFixed(1)} 秒，歌词 ${lines.length} 行，可切点 ${usable.length} 个`);
  if (usable.length) {
    const start = usable[Math.floor(usable.length / 2)].time;
    const clip = await makeClip({
      file: song.file,
      startSec: start,
      durSec: cfg.默认时长,
      tmpDir: path.join(root, "test-out"),
    });
    const size = fs.statSync(clip).size;
    console.log(`  试切成功：${path.basename(clip)}（${(size / 1024).toFixed(0)} KB，从 ${start.toFixed(1)} 秒起）`);
    console.log(`  文件在 ${clip}`);
    if (!process.env.KEEP_CLIP) removeQuiet(clip);
  } else {
    console.log("  这个 LRC 里没找到能用的切点（可能格式特殊）");
  }
}
