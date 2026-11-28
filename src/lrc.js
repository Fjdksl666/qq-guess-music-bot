import fs from "node:fs";

/** 元数据行，比如 [ti:xxx] 或者 作词/作曲 这类，不给切点用 */
const CREDIT_RE = /^(作词|作曲|编曲|制作人|混音|母带|出品|发行|监制|录音|吉他|贝斯|鼓|和声|统筹|策划|企划|OP|SP|词|曲|演唱|原唱|翻唱|钢琴|弦乐|合声)\s*[:：]/;

/**
 * 解析 LRC 文本，返回 [{ time, text }]
 */
export function parseLrc(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  const tagRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let lastIndex = 0;
    const stamps = [];
    let m;
    tagRe.lastIndex = 0;
    while ((m = tagRe.exec(line)) !== null) {
      const min = Number(m[1]);
      const sec = Number(m[2]);
      const frac = m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0;
      stamps.push(min * 60 + sec + frac);
      lastIndex = tagRe.lastIndex;
    }
    if (!stamps.length) continue;
    const body = line.slice(lastIndex).trim();
    for (const t of stamps) out.push({ time: t, text: body });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

export function readLrc(file) {
  try {
    const buf = fs.readFileSync(file);
    const text = decodeText(buf);
    return parseLrc(text);
  } catch {
    return [];
  }
}

function decodeText(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString("utf8");
  }
  const utf8 = buf.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gb18030").decode(buf);
  } catch {
    return utf8;
  }
}

/**
 * 从 LRC 里挑出"正在唱"的时间点，用来当切片起点。
 * @param {Array<{time:number,text:string}>} lines
 * @param {number} durationSec 整首歌长度
 * @param {number} clipSec 要切的长度
 */
export function pickSingableStarts(lines, durationSec, clipSec) {
  const usable = lines.filter(
    (l) => l.text && !CREDIT_RE.test(l.text) && l.time + clipSec <= durationSec - 1
  );
  return usable;
}

/**
 * 从歌词挑一个起点，随机加一点点偏移，避免每次都卡在换气第一拍
 */
export function pickStartFromLrc(lines, durationSec, clipSec, rand = Math.random) {
  const usable = pickSingableStarts(lines, durationSec, clipSec);
  if (!usable.length) return null;
  const line = usable[Math.floor(rand() * usable.length)];
  const jitter = rand() * 1.5;
  const maxStart = Math.max(0, durationSec - clipSec - 0.5);
  return Math.min(line.time + jitter, maxStart);
}
