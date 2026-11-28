import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const run = promisify(execFile);

const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

const durationCache = new Map();
const gainCache = new Map();

/**
 * 读文件里的 ReplayGain 标签（dB），没有就返回 null。
 * 只读标签，不改文件。
 */
export async function readReplayGain(file) {
  if (gainCache.has(file)) return gainCache.get(file);
  let gain = null;
  try {
    const { stdout } = await run(
      FFPROBE,
      ["-v", "quiet", "-show_format", "-print_format", "json", file],
      { windowsHide: true, maxBuffer: 1024 * 1024 * 8 }
    );
    const tags = JSON.parse(stdout || "{}")?.format?.tags || {};
    const pick = (k) =>
      Object.keys(tags).find((n) => n.toLowerCase() === k) ?? null;
    const gk = pick("replaygain_track_gain") || pick("replaygain_album_gain");
    if (gk) {
      const m = String(tags[gk]).match(/-?\d+(?:\.\d+)?/);
      if (m) gain = Number(m[0]);
    }
  } catch {
    gain = null;
  }
  gainCache.set(file, gain);
  return gain;
}

/** 读时长（秒）。只读原文件，不写任何东西。 */
export async function probeDuration(file) {
  if (durationCache.has(file)) return durationCache.get(file);
  let dur = 0;
  try {
    const { stdout } = await run(
      FFPROBE,
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
      { windowsHide: true }
    );
    dur = Number(String(stdout).trim()) || 0;
  } catch {
    dur = 0;
  }
  durationCache.set(file, dur);
  return dur;
}

/**
 * 切一段出来。原文件只作为 -i 输入，输出写到临时目录。
 * @returns {Promise<string>} 临时文件路径
 */
export async function makeClip({ file, startSec, durSec, tmpDir }) {
  if (!tmpDir) tmpDir = path.join(os.tmpdir(), "qq-guess-music");
  fs.mkdirSync(tmpDir, { recursive: true });
  const out = path.join(tmpDir, `clip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`);
  const start = Math.max(0, Number(startSec) || 0).toFixed(3);
  const dur = Math.max(1, Number(durSec) || 5).toFixed(3);
  const rg = await readReplayGain(file);
  // 有 ReplayGain 标签就按标签统一响度（不会顶到削波），没有就固定压 6 dB
  const gainDb = rg === null ? -6 : Math.max(-24, Math.min(6, rg + 3)); // +3 dB 补一点手机外放的响度
  const filter = `volume=${gainDb.toFixed(2)}dB,alimiter=limit=0.85:level=disabled`;
  const args = [
    "-hide_banner",
    "-loglevel", "error",
    "-nostdin",
    "-y",
    "-ss", String(start),
    "-t", String(dur),
    "-i", file,
    "-vn",
    "-af", filter,
    "-ac", "1",
    "-ar", "44100",
    "-b:a", "128k",
    out,
  ];
  await run(FFMPEG, args, { windowsHide: true, maxBuffer: 1024 * 1024 * 8 });
  const st = fs.statSync(out);
  if (!st.size) throw new Error("切出来的文件是空的");
  return out;
}

export function removeQuiet(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* 忽略 */
  }
}

const volCache = new Map();

/**
 * 量一段的平均/峰值音量（dB）。用来避开静音、间奏、淡出这种"切了等于没切"的位置。
 * @returns {Promise<{mean:number, max:number}>} 读不到时返回 {mean:-99, max:-99}
 */
export async function measureVolume(file, startSec, durSec) {
  const key = `${file}|${Math.round(Number(startSec) * 10)}|${Math.round(Number(durSec) * 10)}`;
  if (volCache.has(key)) return volCache.get(key);
  const args = [
    "-hide_banner",
    "-nostdin",
    "-v", "info",
    "-ss", String(Math.max(0, Number(startSec) || 0)),
    "-t", String(Math.max(1, Number(durSec) || 5)),
    "-i", file,
    "-vn",
    "-af", "volumedetect",
    "-f", "null",
    "-",
  ];
  let out = "";
  try {
    const r = await run(FFMPEG, args, { windowsHide: true, maxBuffer: 1024 * 1024 * 8 });
    out = String(r.stderr || "") + String(r.stdout || "");
  } catch (err) {
    out = String(err?.stderr || "") + String(err?.stdout || "");
  }
  const pick = (name) => {
    const m = out.match(new RegExp(`${name}:\\s*(-?[\\d.]+) dB`));
    return m ? Number(m[1]) : -99;
  };
  const res = { mean: pick("mean_volume"), max: pick("max_volume") };
  volCache.set(key, res);
  if (volCache.size > 3000) volCache.clear();
  return res;
}

/** 这段到底有没有人声/声音：峰值太低或平均太低都算空 */
export function isAudible({ mean, max }) {
  return max > -35 && mean > -55;
}
