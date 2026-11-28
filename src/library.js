import fs from "node:fs";
import path from "node:path";

const AUDIO_EXT = new Set([".mp3", ".flac", ".wav", ".m4a", ".ogg"]);

/** 文件名里这些尾巴会影响判题，去掉 */
function cleanName(s) {
  return s
    .replace(/^[【［\[][^】］\]]{1,14}[】］\]]\s*/g, "")
    .replace(/\[(mqms\d*|iteye|www\.[^\]]*)\]/gi, "")
    .replace(/\((?:1|2|3|\d{4})\)\s*$/g, "")
    .replace(/_+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 歌名外面套的《》"" 去掉，纯留歌名 */
function stripQuotes(s) {
  return s
    .replace(/^[【［\[][^】］\]]{1,14}[】］\]]\s*/u, "")
    .replace(/^《(.+)》$/u, "$1")
    .replace(/^[“"「『](.+)[”"」』]$/u, "$1")
    .trim();
}

/** 把文件名切成左右两半，没有破折号就返回 null */
function splitName(fileName) {
  let base = cleanName(path.basename(fileName, path.extname(fileName))).trim();
  base = base.replace(/^[-－—–]+\s*/, ""); // 有的文件是 "- 歌名"，没有歌手
  const m = base.match(/^(.{1,60}?)\s*[-－—–]\s*(.+)$/);
  if (!m) return { base, left: "", right: "" };
  return { base, left: m[1].trim(), right: stripQuotes(m[2].trim()) };
}

/**
 * 单看 "A - B" 分不出哪个是歌手：有的歌单是"歌手 - 歌名"，有的是"歌名 - 歌手"。
 * 靠整张歌单里谁反复出现来判断：反复出现的那个八成是歌手。
 */
const normKey = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

function decideSide(left, right, counts) {
  if (!left || !right) return { artist: "", title: right || left };
  const lc = counts.get(normKey(left)) || 0;
  const rc = counts.get(normKey(right)) || 0;
  if (rc > lc) return { artist: right, title: left }; // 右边是歌手
  return { artist: left, title: right }; // 左边是歌手（默认）
}

/** 给单个文件名用（没有整张歌单参考，按"歌手 - 歌名"猜） */
export function parseFileName(fileName) {
  const { base, left, right } = splitName(fileName);
  const d = decideSide(left, right, new Map());
  return d.artist ? d : { artist: "", title: stripQuotes(base) };
}

/**
 * 扫曲库根目录下的一级子文件夹，每个子文件夹算一个曲库。
 * @returns {Array<{key:string, dir:string, songs:Array<{title:string,artist:string,file:string,lrc:string|null}>}>}
 */
export function scanLibraries(rootDir, only = []) {
  const result = [];
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`扫不到曲库目录：${rootDir}（${err.message}）`);
  }
  for (const d of entries) {
    if (!d.isDirectory()) continue;
    if (only.length && !only.includes(d.name)) continue;
    const dir = path.join(rootDir, d.name);
    let files;
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const fileSet = new Map();
    for (const f of files) {
      if (!f.isFile()) continue;
      fileSet.set(f.name, path.join(dir, f.name));
    }

    // 第一遍：数每个半边出现几次，用来判断谁是歌手
    const counts = new Map();
    const items = [];
    for (const [name, full] of fileSet) {
      const ext = path.extname(name).toLowerCase();
      if (!AUDIO_EXT.has(ext)) continue;
      const stem = path.basename(name, path.extname(name));
      const lrcFile = fileSet.get(stem + ".lrc") || fileSet.get(stem + ".LRC") || null;
      const { base, left, right } = splitName(name);
      if (left) counts.set(normKey(left), (counts.get(normKey(left)) || 0) + 1);
      if (right) counts.set(normKey(right), (counts.get(normKey(right)) || 0) + 1);
      items.push({ name, full, lrcFile, base, left, right });
    }

    // 第二遍：定歌手和歌名
    const songs = [];
    for (const it of items) {
      const { artist, title } = it.left
        ? decideSide(it.left, it.right, counts)
        : { artist: "", title: stripQuotes(it.base) };
      if (!title) continue;
      songs.push({ title, artist, file: it.full, lrc: it.lrcFile });
    }
    if (!songs.length) continue;
    songs.sort((a, b) => a.title.localeCompare(b.title, "zh"));
    result.push({ key: d.name, dir, songs });
  }
  result.sort((a, b) => b.songs.length - a.songs.length);
  return result;
}
