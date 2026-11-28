/**
 * 判题：纯字符串比对，不调用任何 AI。
 */

export function normalize(s) {
  // 只留字母（含中文）和数字，去掉空格和标点。
  // 注意不能写成 \W：JS 里 \W 会把中文当非单词字符全删掉。
  return String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** 两个名字的相似度 0~1 */
export function ratio(a, b) {
  const x = normalize(a);
  const y = normalize(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const m = x.length;
  const n = y.length;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(
        dp[j] + 1,
        dp[j - 1] + 1,
        prev + (x[i - 1] === y[j - 1] ? 0 : 1)
      );
      prev = tmp;
    }
  }
  const dist = dp[n];
  return 1 - dist / Math.max(m, n);
}

/**
 * 猜的歌名是否算对。
 * 认：歌名本身、"歌手 - 歌名"、或者包含关系（长度够长时）。
 */
export function isCorrect(guess, song, threshold = 0.8) {
  const g = String(guess || "").trim();
  if (!g) return false;
  const candidates = [song.title];
  if (song.artist) candidates.push(`${song.artist} - ${song.title}`, `${song.artist}-${song.title}`);
  const gn = normalize(g);
  if (!gn) return false;
  for (const c of candidates) {
    const cn = normalize(c);
    if (!cn) continue;
    if (gn === cn) return true;
    if (cn.length >= 3 && gn.includes(cn)) return true;
    if (gn.length >= 3 && cn.includes(gn) && gn.length / cn.length >= 0.6) return true;
    if (ratio(gn, cn) >= threshold) return true;
    // 短歌名（4 字以内）差一个字就算对：语音转文字常认错一个字
    if (gn.length <= 4 && cn.length <= 4 && ratio(gn, cn) >= 0.66) return true;
  }
  // 只打了歌手名不算对
  return false;
}

/** 选择题：把 A/B/C/D、1/2/3/4 映射到选项下标 */
export function parseChoice(text, count) {
  const t = String(text || "").trim().toUpperCase();
  const letters = ["A", "B", "C", "D", "E", "F"];
  if (t.length === 1) {
    const li = letters.indexOf(t);
    if (li >= 0 && li < count) return li;
    const ni = Number(t) - 1;
    if (Number.isInteger(ni) && ni >= 0 && ni < count) return ni;
  }
  const m = t.match(/^([A-F1-6])[\s.、,，)]/);
  if (m) {
    const li = letters.indexOf(m[1]);
    if (li >= 0 && li < count) return li;
    const ni = Number(m[1]) - 1;
    if (Number.isInteger(ni) && ni >= 0 && ni < count) return ni;
  }
  return -1;
}

export function shuffle(arr, rand = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
