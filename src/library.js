import fs from "node:fs";
import path from "node:path";
import { parseFile } from "music-metadata";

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
  base = base.replace(/^[-－—–]+\s*/, "");
  const m = base.match(/^(.{1,60}?)\s*[-－—–]\s*(.+)$/);
  if (!m) return { base, left: "", right: "" };
  return { base, left: m[1].trim(), right: stripQuotes(m[2].trim()) };
}

const normKey = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * 标签读不到时退回猜：整张歌单里反复出现的那个八成是歌手。
 */
function decideSide(left, right, counts) {
  if (!left || !right) return { artist: "", title: right || left };
  const lc = counts.get(normKey(left)) || 0;
  const rc = counts.get(normKey(right)) || 0;
  if (rc > lc) return { artist: right, title: left };
  return { artist: left, title: right };
}

/** 给单个文件名用（没有整张歌单参考，按"歌手 - 歌名"猜） */
export function parseFileName(fileName) {
  const { base, left, right } = splitName(fileName);
  const d = decideSide(left, right, new Map());
  return d.artist ? d : { artist: "", title: stripQuotes(base) };
}

function firstStr(v) {
  if (Array.isArray(v)) return v.find((x) => typeof x === "string" && x.trim()) || "";
  return typeof v === "string" ? v : "";
}

/** 读音频标签（标题、歌手），失败返回 null */
async function readTags(file) {
  try {
    const md = await parseFile(file, { duration: false, skipCovers: true });
    const c = md.common || {};
    const title = firstStr(c.title).trim();
    const rawArtist = c.artist ?? c.albumartist;
    const artist = (Array.isArray(rawArtist) ? rawArtist.filter(Boolean).join("、") : firstStr(rawArtist) || "").trim();
    if (!title) return null;
    return { title: stripQuotes(title), artist };
  } catch {
    return null;
  }
}

function loadCache(cachePath) {
  try {
    return JSON.parse(fs.readFileSync(cachePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return {};
  }
}

function saveCache(cachePath, cache) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache), "utf8");
  } catch {
    /* 缓存写不了无所谓 */
  }
}

/**
 * 扫曲库根目录下的一级子文件夹，每个子文件夹算一个曲库。
 * 优先读文件标签里的标题/歌手，读不到再退回按文件名猜。
 * @returns {Promise<Array<{key:string, dir:string, songs:Array<{title:string,artist:string,file:string,lrc:string|null}>}>>}
 */
export async function scanLibraries(rootDir, only = [], opts = {}) {
  const cachePath = opts.cachePath || path.join(process.cwd(), "cache", "tags.json");
  const log = opts.log || console;
  const cache = loadCache(cachePath);
  const nextCache = {};
  const result = [];
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`扫不到曲库目录：${rootDir}（${err.message}）`);
  }
  const useTags = opts.useTags !== false;
  let tagHits = 0;
  let tagMiss = 0;
  let cached = 0;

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

    // 文件名兜底用：数每个半边出现几次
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

    const songs = [];
    for (const it of items) {
      const fallback = it.left
        ? decideSide(it.left, it.right, counts)
        : { artist: "", title: stripQuotes(it.base) };

      let tags = null;
      if (useTags) {
        let st = null;
        try {
          st = fs.statSync(it.full);
        } catch {
          /* 忽略了 */
        }
        const key = st ? `${it.full}|${st.size}|${Math.round(st.mtimeMs)}` : it.full;
        if (cache[key]) {
          tags = cache[key];
          cached += 1;
        } else if (st) {
          tags = await readTags(it.full);
          if (tags) tagHits += 1;
          else tagMiss += 1;
        }
        if (tags) nextCache[key] = tags;
      }

      const title = (tags?.title || fallback.title || "").trim();
      const artist = (tags?.artist || fallback.artist || "").trim();
      if (!title) continue;
      songs.push({ title, artist, file: it.full, lrc: it.lrcFile, fromTag: !!tags?.title });
    }
    if (!songs.length) continue;
    songs.sort((a, b) => a.title.localeCompare(b.title, "zh"));
    result.push({ key: d.name, dir, songs });
  }

  if (useTags) saveCache(cachePath, nextCache);
  if (useTags && (tagHits || tagMiss)) {
    log.info?.(`标签：读到 ${tagHits} 首，没标签 ${tagMiss} 首，缓存 ${cached} 首`);
  }
  result.sort((a, b) => b.songs.length - a.songs.length);
  return result;
}
