const queues = new Map();
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { QQBot } from "@tencent-connect/qqbot-nodejs";

import { scanLibraries } from "./library.js";
import { GameHost } from "./game.js";
import { probeDuration, makeClip, removeQuiet } from "./audio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

// ---------- 日志 ----------
const logDir = path.join(root, "logs");
fs.mkdirSync(logDir, { recursive: true });
const today = new Date().toISOString().slice(0, 10);
const logStream = fs.createWriteStream(path.join(logDir, `bot-${today}.log`), { flags: "a" });

function logLine(level, ...args) {
  const line = `[${new Date().toLocaleString("zh-CN", { hour12: false })}] [${level}] ${args
    .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
    .join(" ")}`;
  console.log(line);
  logStream.write(line + "\n");
}
const log = {
  info: (...a) => logLine("INFO", ...a),
  warn: (...a) => logLine("WARN", ...a),
  error: (...a) => logLine("ERROR", ...a),
  debug: () => {},
};

// ---------- 单实例锁：防止两个进程同时在线导致每条消息回两遍 ----------
const lockPath = path.join(root, "logs", "bot.lock");
try {
  const old = Number(fs.readFileSync(lockPath, "utf8").trim());
  if (old && old !== process.pid) {
    try {
      process.kill(old, 0);
      console.log(`已经有一个猜歌机器人在跑了（PID ${old}），这个进程退出。`);
      process.exit(0);
    } catch {
      /* 旧进程不在了，继续 */
    }
  }
} catch {
  /* 没有锁文件，正常启动 */
}
fs.writeFileSync(lockPath, String(process.pid));

// ---------- 配置 ----------
const cfgPath = path.join(root, "config.json");
const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
if (!cfg.appId || !cfg.appSecret) {
  log.error("config.json 里缺 appId 或 appSecret");
  process.exit(1);
}
cfg.appSecret = process.env.QQBOT_SECRET || cfg.appSecret;

log.info(`曲库根目录：${cfg.曲库根目录}`);
const libraries = await scanLibraries(cfg.曲库根目录, cfg.只扫这些曲库 || [], {
  cachePath: path.join(root, "cache", "tags.json"),
  log,
});
for (const l of libraries) {
  log.info(`曲库 ${l.key}：${l.songs.length} 首，有歌词 ${l.songs.filter((s) => s.lrc).length} 首`);
}
if (!libraries.length) log.warn("一个曲库都没扫到，检查 config.json 的「曲库根目录」");

// ---------- Bot ----------
const bot = new QQBot({
  appId: cfg.appId,
  appSecret: cfg.appSecret,
  markdownSupport: false,
  logger: log,
});

const game = new GameHost({ config: cfg, libraries, log });
game.bind({
  sendText: (target, text) => bot.sendText(target, text),
  sendVoice: (target, localPath) => bot.sendVoice(target, { localPath }),
});

const seen = new Set();
function alreadyHandled(id) {
  if (!id) return false;
  if (seen.has(id)) return true;
  seen.add(id);
  if (seen.size > 2000) seen.clear();
  return false;
}

bot.on("ready", () => log.info("已连上 QQ，机器人上线"));
bot.on("resumed", () => log.info("断线重连成功"));
bot.on("disconnected", (e) => log.warn("断开了：", e?.code || "", e?.message || ""));

bot.on("message", async (ctx, msg) => {
  try {
    if (msg.senderIsBot) return;
    if (alreadyHandled(msg.messageId)) return;
    const text = String(msg.content || "");
    const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
    const mentionedMe =
      msg.rawEventType === "GROUP_AT_MESSAGE_CREATE" ||
      mentions.some((m) => m && m.is_you === true) ||
      new RegExp(`<@!?${cfg.appId}>`).test(text) ||
      /<@!?[^>]+>/.test(text);
    msg.mentionedMe = mentionedMe;

    // 去掉 "@机器人" / "<@!xxx>" 前缀，剩下纯内容
    const cleanText = text
      .replace(/<@!?[^>]+>/g, "")
      .replace(/^(\s*@[^\s@]+)+\s*/, "")
      .trim();
    msg.content = cleanText;
    log.info(`${msg.kind} ${msg.senderName || msg.senderId}${mentionedMe ? "[@我]" : ""}：${cleanText.slice(0, 120)}`);

    // 试音：验证群里能不能收到语音
    if (/^(试音|测试语音|声音测试|测试)$/.test(cleanText)) {
      const all = libraries.flatMap((l) => l.songs);
      if (!all.length) return void bot.sendText(msg.replyTarget, "没有歌可以试。");
      const song = all[Math.floor(Math.random() * all.length)];
      await bot.sendText(msg.replyTarget, `试音：《${song.title}》，5 秒`);
      const dur = await probeDuration(song.file);
      const start = Math.random() * Math.max(0, dur - 6);
      const clip = await makeClip({ file: song.file, startSec: start, durSec: 5, tmpDir: cfg.临时目录 });
      try {
        await bot.sendVoice(msg.replyTarget, { localPath: clip });
        log.info("试音语音发送成功");
      } catch (err) {
        log.error("试音语音发送失败：", err?.message || String(err));
        await bot.sendText(msg.replyTarget, `语音没发出去：${err?.message || err}`);
      } finally {
        removeQuiet(clip);
      }
      return;
    }

    // 每一局开始前重扫一次曲库：新加的歌立刻能抽到，改过的歌会重读标签（其余走缓存，很快）
    if (/^猜歌/.test(cleanText)) {
      try {
        const t0 = Date.now();
        const fresh = await scanLibraries(cfg.曲库根目录, cfg.只扫这些曲库 || [], {
          cachePath: path.join(root, "cache", "tags.json"),
          log,
        });
        if (fresh.length) {
          libraries.length = 0;
          libraries.push(...fresh);
          game.libs = libraries;
          log.info(`开局前重扫曲库：${fresh.length} 个曲库，共 ${fresh.reduce((n, l) => n + l.songs.length, 0)} 首，用时 ${Date.now() - t0} ms`);
        }
      } catch (err) {
        log.warn("重扫曲库失败，先用旧的：", err?.message || String(err));
      }
    }

    // 同一个群的消息排队处理：两人同时抢答时不会各自判一遍、并发打 QQ 接口
    const gid = msg.replyTarget?.targetId || "default";
    const prev = queues.get(gid) || Promise.resolve();
    const job = prev
      .catch(() => {})
      .then(() => game.handle(msg.replyTarget, msg))
      .catch((err) => log.error("处理消息出错：", err?.message || String(err)));
    queues.set(gid, job);
    await job;
  } catch (err) {
    log.error("处理消息出错：", err?.stack || err?.message || String(err));
    try {
      await bot.sendText(msg.replyTarget, `出错了：${err?.message || err}`);
    } catch {
      /* 忽略 */
    }
  }
});

process.on("unhandledRejection", (err) => log.error("未捕获的 Promise 异常：", err?.stack || String(err)));
process.on("uncaughtException", (err) => log.error("未捕获异常：", err?.stack || String(err)));

log.info("正在连接 QQ ...");

// 开机自启时网可能还没起来，连不上就等一会儿重试，不退出
let retry = 0;
function connect() {
  bot.start().catch((err) => {
    retry += 1;
    log.error(`连不上（第 ${retry} 次）：`, err?.message || String(err));
    const wait = Math.min(60000, 5000 * retry);
    log.info(`${Math.round(wait / 1000)} 秒后重连`);
    setTimeout(connect, wait);
  });
}
connect();

process.on("exit", () => {
  try { fs.unlinkSync(lockPath); } catch { /* 忽略 */ }
});

process.on("SIGINT", () => {
  log.info("收到退出信号，关掉机器人");
  try { fs.unlinkSync(lockPath); } catch { /* 忽略 */ }
  bot.stop();
  setTimeout(() => process.exit(0), 300);
});
