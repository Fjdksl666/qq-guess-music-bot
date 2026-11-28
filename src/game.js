import { probeDuration, makeClip, removeQuiet, measureVolume, isAudible } from "./audio.js";
import { readLrc, pickStartFromLrc } from "./lrc.js";
import { isCorrect, parseChoice, normalize, shuffle } from "./judge.js";

const LETTERS = ["A", "B", "C", "D", "E", "F"];

// 群聊里防止把闲话当答案：带问号感叹号、纯口水话、太长的，一律不判
const CHATTY = /[?？。!！~～…，,]/;const SMALLTALK = /^(哈+|笑死|草|卧槽|6+|牛+|行|好+|在吗|你好|早上好|晚安|谢谢|什么|怎么|为什么|真假|真的|不会吧|绝了|啊+|哦+|嗯+|？)$/;
const COMPLAINT = /(音质|音量|声音|听不清|没声音|太吵|太炸|太闷|好听|难听|歌词|切点|断|卡|糊)/;
const CONTINUE_RE = /^(继续|再来|再来一局|再来一首|下一题|下一个|接着|继续出题|next|go)$/;

function looksLikeAnswer(text, mode) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (mode === "choice" && /^[A-Fa-f1-6]$/.test(t)) return true;
  if (CHATTY.test(t) || SMALLTALK.test(t) || COMPLAINT.test(t)) return false;
  const n = t.replace(/\s+/g, "").length;
  return n >= 1 && n <= 14;
}


const HELP = [
  "怎么玩：",
  "@我 说「猜歌」开局，我会问你选曲库、选模式、选截几秒。",
  "也可以一句话打完：「猜歌 最伟大的喵喵 填空 5」",
  "一题结束我自动出下一题，玩够了发「结束」，想提前跳过发「跳过」。",
  "「跳过」看答案直接换一首。",
].join("\n");

export class GameHost {
  constructor({ config, libraries, log = console }) {
    this.cfg = config;
    this.libs = libraries;
    this.log = log;
    this.sessions = new Map();
  }

  lib(key) {
    return this.libs.find((l) => l.key === key);
  }

  /** 所有发消息排队发，两人同时抢答时不并发打 QQ 接口（并发会报「处理异常」） */
  queue(fn, what) {
    const run = async () => {
      for (let i = 0; i < 3; i += 1) {
        try {
          return await fn();
        } catch (err) {
          const m = err?.message || String(err);
          this.log.warn?.(`${what} 失败（第 ${i + 1} 次）：${m}`);
          if (i === 2) throw err;
          await new Promise((r) => setTimeout(r, 700 * (i + 1)));
        }
      }
      return undefined;
    };
    this.pending = (this.pending || Promise.resolve()).then(run, run);
    return this.pending;
  }

  send(target, text) {
    this.log?.info?.(`发出 ${target.targetId?.slice(-6) || ""}：${String(text).replace(/\n/g, " / ").slice(0, 160)}`);
    return this.queue(() => this.ctx.sendText(target, text), "发文字");
  }

  async sendVoice(target, file) {
    return this.queue(() => this.ctx.sendVoice(target, file), "发语音");
  }

  /** 一题结束就自动出下一题，不用打「继续」 */
  scheduleNext(target, session) {
    clearTimeout(session.nextTimer);
    const key = target.targetId;
    const delay = Number(this.cfg.自动下一题毫秒 ?? 0);
    const run = () => {
      if (this.sessions.get(key) !== session) return;
      if (session.phase !== "waiting") return;
      this.nextRound(target, session).catch((err) =>
        this.log.error?.("自动下一题失败：", err?.message || String(err))
      );
    };
    if (delay <= 0) return run();
    session.nextTimer = setTimeout(run, delay);
  }

  /** @param {{sendText:Function, sendVoice:Function}} ctx */
  bind(ctx) {
    this.ctx = ctx;
  }

  session(groupId) {
    return this.sessions.get(groupId) || null;
  }

  async handle(target, msg) {
    if (!this.ctx) throw new Error("GameHost 没绑定发送通道");
    const groupId = target.targetId;
    const content = String(msg.content || "").trim();
    if (!content) return;

    const session = this.session(groupId);
    const text = content
      .replace(/<@!?[^>]+>/g, "")
      .replace(/^(\s*@[^\s@]+)+\s*/, "")
      .trim();
    const mentioned = msg.mentionedMe === true;
    const playing = session && session.phase === "playing" && session.current;

    // 这几个命令不管有没有 @ 都回，免得木以为没反应
    if (!mentioned && session) {
      if (/^(结束|收工|不玩了|结束本局|结束这局)$/.test(text)) {
        return this.finish(target, session);
      }
      if (session.current) {
        if (/^(答案|公布答案|说答案|看答案|答案是啥)$/.test(text)) {
          return this.revealAndNext(target, session, "公布答案");
        }
        if (/^(跳过|换一首|不会)$/.test(text)) {
          return this.revealAndNext(target, session, "换一首咯");
        }
      }
    }

    if (!mentioned) {
      // 没 @ 我的消息也要能接：答题、选曲库/模式/秒数、以及「继续」
      if (playing && !this.windowClosed(session) && looksLikeAnswer(text, session.mode)) {
        return this.tryAnswer(target, session, msg, text);
      }
      if (!session) return;
      if (session.phase === "waiting") {
        if (CONTINUE_RE.test(text)) return this.nextRound(target, session);
        // 刚才两人同时抢答时，后到的这条别闷着
        if (session.lastResult && looksLikeAnswer(text, session.mode)) {
          return this.send(target, "这题已经结束了，下一题马上来。");
        }
        return;
      }
      if (session.phase === "chooseLib") return this.answerLibrary(target, session, text);
      if (session.phase === "chooseMode") return this.answerMode(target, session, text);
      if (session.phase === "chooseSec") return this.answerSeconds(target, session, text);
      return;
    }

    if (/^(帮助|玩法|怎么玩|\?|？)$/.test(text)) {
      return this.send(target, HELP);
    }

    if (/^(结束|收工|不玩了|结束本局|结束这局)$/.test(text)) {
      return this.finish(target, session);
    }

    if (/^(答案|公布答案|说答案|看答案|答案是啥|答案是啥？)$/.test(text)) {
      if (!session || !session.current) {
        return this.send(target, "现在没在猜，没有答案。");
      }
      return this.revealAndNext(target, session, "公布答案");
    }

    if (/^(跳过|换一首|不会)$/.test(text)) {
      if (!session || !session.current) {
        return this.send(target, "现在还没开局，先说「猜歌」。");
      }
      return this.revealAndNext(target, session, "换一首咯");
    }

    const startMatch = text.match(/^(猜歌|开始猜歌|来一局)[\s,，]*(.*)$/);
    if (startMatch) {
      return this.openGame(target, startMatch[2] || "", session);
    }

    if (!session || session.phase === "idle") return;

    if (session.phase === "chooseLib") return this.answerLibrary(target, session, text);
    if (session.phase === "chooseMode") return this.answerMode(target, session, text);
    if (session.phase === "chooseSec") return this.answerSeconds(target, session, text);
    if (session.phase === "waiting") {
      if (CONTINUE_RE.test(text)) {
        return this.nextRound(target, session);
      }
      return; // 大家在聊天，不插嘴
    }
    if (session.phase === "playing") {
      if (!looksLikeAnswer(text, session.mode)) return;
      return this.tryAnswer(target, session, msg, text);
    }
  }

  /** 答题窗口过了就当闲聊，机器人不插话 */
  windowClosed(session) {
    const cur = session && session.current;
    return !cur || !cur.deadline || Date.now() > cur.deadline;
  }

  // ---------- 开局 ----------

  async openGame(target, rest, session) {
    if (!this.libs.length) {
      return this.send(target, "一个曲库都没扫到，先看看 config.json 里的曲库根目录对不对。");
    }
    if (session && session.phase === "playing") {
      return this.send(target, "这局还在打，想重开先发「结束」。");
    }
    const parts = rest.split(/[\s,，]+/).filter(Boolean);
    const fresh = {
      groupId: target.targetId,
      phase: "chooseLib",
      libraryKey: null,
      mode: null,
      seconds: null,
      used: new Set(),
      round: 0,
      current: null,
      busy: false,
      scores: new Map(),
      timer: null,
    };
    this.sessions.set(target.targetId, fresh);

    for (const p of parts) {
      if (/^(填空|选择|选择题)$/.test(p) && !fresh.mode) {
        fresh.mode = /^选择/.test(p) ? "choice" : "fill";
        continue;
      }
      if (/^\d+(\.\d+)?s?秒?$/.test(p) && !fresh.seconds) {
        const n = Number(p.replace(/[^\d.]/g, ""));
        fresh.seconds = this.clampSeconds(n);
        continue;
      }
      if (!fresh.libraryKey) {
        const lib = this.matchLibrary(p);
        if (lib) fresh.libraryKey = lib.key;
      }
    }

    if (fresh.libraryKey && fresh.mode && fresh.seconds) return this.beginPlaying(target, fresh);
    if (fresh.libraryKey) {
      fresh.phase = "chooseMode";
      return this.send(target, `曲库：${fresh.libraryKey}\n选模式：\n1 填空（自己打歌名）\n2 选择（ABCD 四选一）`);
    }
    return this.askLibrary(target, fresh);
  }

  askLibrary(target, session) {
    session.phase = "chooseLib";
    const lines = ["选个曲库，回数字或者名字："];
    this.libs.forEach((l, i) => {
      const withLrc = l.songs.filter((s) => s.lrc).length;
      lines.push(`${i + 1} ${l.key}（${l.songs.length} 首，${withLrc} 首有歌词）`);
    });
    return this.send(target, lines.join("\n"));
  }

  matchLibrary(text) {
    const t = String(text || "").trim();
    if (!t) return null;
    const byIndex = this.libs[Number(t) - 1];
    if (Number.isInteger(Number(t)) && Number(t) >= 1 && byIndex) return byIndex;
    return (
      this.libs.find((l) => l.key === t) ||
      this.libs.find((l) => l.key.includes(t)) ||
      this.libs.find((l) => t.includes(l.key)) ||
      null
    );
  }

  answerLibrary(target, session, text) {
    const lib = this.matchLibrary(text);
    if (!lib) return this.askLibrary(target, session);
    session.libraryKey = lib.key;
    session.phase = "chooseMode";
    return this.send(
      target,
      `曲库：${lib.key}\n选模式：\n1 填空（自己打歌名）\n2 选择（ABCD 四选一）`
    );
  }

  answerMode(target, session, text) {
    const t = text.trim();
    let mode = null;
    if (/^(1|填空|填空模式|fill)$/i.test(t)) mode = "fill";
    if (/^(2|选择|选择题|choice)$/i.test(t)) mode = "choice";
    if (!mode) return this.send(target, "回 1 填空，或者 2 选择。");
    session.mode = mode;
    session.phase = "chooseSec";
    return this.send(
      target,
      `模式：${mode === "choice" ? "选择题" : "填空题"}\n截几秒？回个数字（2 到 ${this.cfg.最长时长}），或者回「随机」`
    );
  }

  async answerSeconds(target, session, text) {
    const t = text.trim();
    let seconds;
    if (/随机|随便|都行/.test(t)) {
      seconds = 3 + Math.floor(Math.random() * (this.cfg.默认时长 + 3));
    } else {
      const m = t.match(/\d+(\.\d+)?/);
      if (!m) {
        return this.send(target, `回个数字，或者回「随机」。`);
      }
      seconds = this.clampSeconds(Number(m[0]));
    }
    session.seconds = seconds;
    return this.beginPlaying(target, session);
  }

  clampSeconds(n) {
    const max = this.cfg.最长时长 || 30;
    const min = this.cfg.最短时长 || 2;
    if (!Number.isFinite(n)) return this.cfg.默认时长;
    return Math.min(max, Math.max(min, Math.round(n * 10) / 10));
  }

  async beginPlaying(target, session) {
    session.phase = "playing";
    session.lastResult = 0;
    session.round = 0;
    session.used = new Set();
    session.scores = new Map();
    const lib = this.lib(session.libraryKey);
    await this.send(
      target,
      `开打！曲库：${lib.key}｜${session.mode === "choice" ? "选择题" : "填空题"}｜每题 ${session.seconds} 秒\n指令：答案｜跳过｜结束｜帮助`
    );
    return this.nextRound(target, session);
  }

  // ---------- 出题 ----------

  async nextRound(target, session) {
    if (session.busy) return this.send(target, "上一题还在准备，等一下。");
    session.busy = true;
    session.phase = "playing";
    session.lastResult = 0;
    clearTimeout(session.timer);
    try {
      const lib = this.lib(session.libraryKey);
      const pool = lib.songs.filter((s) => !session.used.has(s.file));
      if (!pool.length) {
        session.phase = "idle";
        session.busy = false;
        await this.send(target, "这个曲库抽完了，全部出过一遍。说「猜歌」可以再开一局。");
        return this.finish(target, session, "曲库抽完");
      }
      const song =
        session.mode === "choice"
          ? pool[Math.floor(Math.random() * pool.length)]
          : this.pickWithLyrics(pool, session.seconds) ||
            pool[Math.floor(Math.random() * pool.length)];
      session.used.add(song.file);

      const duration = await probeDuration(song.file);
      if (!duration) throw new Error(`读时长失败：${song.file}`);

      // 挑切点：最多试 8 个位置，避开静音、间奏、淡出
      let start = null;
      let fallback = null;
      let fallbackMax = -Infinity;
      const lrcLines = song.lrc ? readLrc(song.lrc) : null;
      for (let i = 0; i < 8; i++) {
        let cand = null;
        if (lrcLines) cand = pickStartFromLrc(lrcLines, duration, session.seconds);
        if (cand === null) {
          const maxStart = Math.max(0, duration - session.seconds - 0.5);
          cand = Math.random() * maxStart;
        }
        const vol = await measureVolume(song.file, cand, session.seconds);
        if (isAudible(vol)) {
          start = cand;
          break;
        }
        if (vol.max > fallbackMax) {
          fallbackMax = vol.max;
          fallback = cand;
        }
      }
      if (start === null) start = fallback === null ? 0 : fallback;

      const clipPath = await makeClip({
        file: song.file,
        startSec: start,
        durSec: session.seconds,
        tmpDir: this.cfg.临时目录,
      });

      session.round += 1;
      const current = {
        song,
        startSec: start,
        durSec: session.seconds,
        tries: 0,
        wrongUsers: new Set(),
        hinted: new Set(),
        options: null,
        answerIndex: -1,
        deadline: Date.now() + (this.cfg.答题窗口秒数 || 120) * 1000,
        delta: new Map(),
      };

      let prompt = `第 ${session.round} 题｜${session.seconds} 秒`;
      if (session.mode === "choice") {
        current.options = this.buildOptions(song, lib);
        current.answerIndex = current.options.findIndex((o) => o.file === song.file);
        prompt += "\n" + current.options.map((o, i) => `${LETTERS[i]} ${o.title}`).join("\n");
        prompt += "\n回字母或者歌名都行。";
      } else {
        prompt += "\n直接打歌名。";
      }
      prompt += "\n指令：答案｜跳过｜结束｜帮助";
      session.current = current;

      await this.sendVoice(target, clipPath).catch((err) => {
        this.log.error?.("[发语音失败]", err?.message || err);
        return this.send(target, `（语音没发出去：${err?.message || err}）`);
      });
      removeQuiet(clipPath);

      await this.send(target, prompt);
      this.armTimeout(target, session);
    } catch (err) {
      this.log.error?.("[出题失败]", err?.stack || err?.message || err);
      await this.send(target, `出题出错了：${err?.message || err}`);
      session.busy = false;
      return;
    }
    session.busy = false;
  }

  /** 只有填空模式会优先挑有歌词的歌，保证一开口就是唱的 */
  pickWithLyrics(pool, seconds) {
    const withLrc = pool.filter((s) => s.lrc);
    if (!withLrc.length) return null;
    return withLrc[Math.floor(Math.random() * withLrc.length)];
  }

  buildOptions(song, lib) {
    const others = lib.songs.filter((s) => s.file !== song.file);
    const picked = [];
    const usedNames = new Set([normalize(song.title)]);
    for (const s of shuffle(others)) {
      const n = normalize(s.title);
      if (!n || usedNames.has(n)) continue;
      usedNames.add(n);
      picked.push(s);
      if (picked.length === 3) break;
    }
    return shuffle([song, ...picked]);
  }

  armTimeout(target, session) {
    const ms = (this.cfg.一题超时秒数 || 300) * 1000;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (session.phase === "playing" && session.current) {
        this.revealAndNext(target, session, "没人答，时间到").catch(() => {});
      }
    }, ms);
  }

  // ---------- 判题 ----------

  async tryAnswer(target, session, msg, text) {
    const cur = session.current;
    if (!cur) return;
    const uid = msg.senderId;
    if (cur.wrongUsers.has(uid)) {
      // 这题他已经错过一次：不重复扣分，但别一声不响让人以为卡住
      if (!cur.hinted.has(uid)) {
        cur.hinted.add(uid);
        return this.send(target, "这题你已经猜过一次了，等下一题。");
      }
      return;
    }
    if (session.busy) return;

    let ok = false;
    if (session.mode === "choice") {
      const idx = parseChoice(text, cur.options.length);
      if (idx >= 0) {
        ok = idx === cur.answerIndex;
      } else {
        const hit = cur.options.findIndex(
          (o) => normalize(o.title) === normalize(text)
        );
        if (hit >= 0 && hit !== cur.answerIndex) {
          // 打的是选项里的另一首，不算错，只提醒
          return this.send(target, `「${cur.options[hit].title}」是选项里的另一首，不是这题的答案，再看看。`);
        }
        ok = isCorrect(text, cur.song, this.cfg.相似度);
      }
    } else {
      ok = isCorrect(text, cur.song, this.cfg.相似度);
    }

    if (ok) return this.win(target, session, msg, text);
    this.log?.info?.(`判错 mode=${session.mode} 猜=${text} 答案=${cur.song.title} / 歌手=${cur.song.artist || "?"}`);

    cur.wrongUsers.add(uid);
    cur.tries += 1;
    const st = this.stat(session, msg);
    st.score -= 1;
    st.wrong += 1;
    cur.delta.set(uid, (cur.delta.get(uid) || 0) - 1);
    const left = (this.cfg.错几次公布答案 || 3) - cur.tries;
    if (left <= 0) {
      return this.revealAndNext(target, session, "三次没中");
    }
    return this.send(target, `不对 -1（这题还能错 ${left} 次）`);
  }

  /** 有人答过题才会建档上榜 */
  stat(session, msg) {
    let st = session.scores.get(msg.senderId);
    if (!st) {
      st = { name: msg.senderName || String(msg.senderId).slice(0, 6), score: 0, right: 0, wrong: 0 };
      session.scores.set(msg.senderId, st);
    }
    if (msg.senderName) st.name = msg.senderName;
    return st;
  }

  /** 本轮谁加了谁扣了 */
  roundReport(session, cur) {
    const parts = [];
    for (const [uid, d] of cur.delta) {
      const st = session.scores.get(uid);
      const name = st ? st.name : String(uid).slice(0, 6);
      parts.push(`${name} ${d > 0 ? "+" : ""}${d}`);
    }
    const head = parts.length ? `本轮：${parts.join("｜")}` : "本轮：没人答";
    const board = this.boardLines(session);
    return board.length ? `${head}\n${board}` : head;
  }

  /** 累计榜，只有答过题的人 */
  boardLines(session) {
    const list = [...session.scores.values()].sort((a, b) => b.score - a.score);
    if (!list.length) return [];
    return ["榜：", ...list.map((s, i) => `${i + 1}. ${s.name} ${s.score} 分（${s.right} 对 ${s.wrong} 错）`)];
  }

  async win(target, session, msg, text) {
    const cur = session.current;
    const name = msg.senderName || String(msg.senderId).slice(0, 6);
    const st = this.stat(session, msg);
    st.score += 2;
    st.right += 1;
    cur.delta.set(msg.senderId, (cur.delta.get(msg.senderId) || 0) + 2);
    session.phase = "playing";
    session.lastResult = 0;
    clearTimeout(session.timer);
    await this.send(
      target,
      `✅ ${name} 猜对了！《${cur.song.title}》\n${this.roundReport(session, cur)}`
    );
    session.current = null;
    session.phase = "waiting";
    session.lastResult = Date.now();
    this.scheduleNext(target, session);
    return;
  }

  async revealAndNext(target, session, reason) {
    const cur = session.current;
    if (!cur) return;
    clearTimeout(session.timer);
    session.current = null;
    await this.send(
      target,
      `${reason}。答案是《${cur.song.title}》\n${this.roundReport(session, cur)}`
    );
    session.phase = "waiting";
    session.lastResult = Date.now();
    this.scheduleNext(target, session);
    return;
  }

  async finish(target, session, reason) {
    if (!session || (!session.current && session.phase === "idle")) {
      return this.send(target, "这一局已经收了，说「猜歌」再来一局。");
    }
    clearTimeout(session.timer);
    clearTimeout(session.nextTimer);
    const cur = session.current;
    const rounds = session.round || 0;
    session.current = null;
    session.phase = "idle";
    session.busy = true;
    const lines = [];
    if (cur) {
      lines.push(`最后一题答案是《${cur.song.title}》`);
    }
    lines.push(`这局出了 ${rounds} 题，收工。`);
    const board = this.boardLines(session);
    if (board.length) lines.push(...board);
    else lines.push("这局没人答过题。");
    lines.push("说「猜歌」再开一局。");
    if (reason) lines.push(`（${reason}）`);
    this.sessions.delete(target.targetId);
    return this.send(target, lines.join("\n"));
  }
}
