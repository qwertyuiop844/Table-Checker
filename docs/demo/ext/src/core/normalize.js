/**
 * normalize.js —— 字段归一化与相似度（浏览器扩展版）
 *
 * 这是 Python 版 app/core/normalize.py 的逐条移植。两边必须给出完全一样的
 * 结论，否则同一份数据在桌面版和扩展版上会得出不同的差异清单。
 *
 * 为什么这一层必须存在：
 *   台账是人工录的，页面上的字是系统里的，同一个东西常有七八种写法
 *   （处理中/办理中/在办、"李秀英"/"李秀英（村委会）"）。
 *   直接字符串比较会得到满屏假差异——用户看两条假的，就再也不用了。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  // 字母 → 数字：用于"本该是数字"的位置（工单号数字段、电话）
  const LETTER_TO_DIGIT = {
    O: "0", o: "0", D: "0", Q: "0", q: "0",
    I: "1", l: "1", i: "1", "|": "1", L: "1", "!": "1",
    Z: "2", z: "2",
    A: "4",
    S: "5", s: "5",
    G: "6", b: "6",
    T: "7",
    B: "8",
    g: "9",
    C: "0", c: "0",
  };

  // 数字 → 字母：用于"本该是字母"的位置（工单号前缀，GD 被读成 6D）
  const DIGIT_TO_LETTER = {
    0: "O", 1: "I", 2: "Z", 4: "A", 5: "S",
    6: "G", 7: "T", 8: "B", 9: "G",
  };

  const FULLWIDTH_FROM = "０１２３４５６７８９（）－＋　：，．；／＃＠＊";
  const FULLWIDTH_TO = "0123456789()-+ :,.;/#@*";
  const FULLWIDTH = {};
  for (let i = 0; i < FULLWIDTH_FROM.length; i++) {
    FULLWIDTH[FULLWIDTH_FROM[i]] = FULLWIDTH_TO[i];
  }

  function mapChars(text, table) {
    let out = "";
    for (const ch of text) out += table[ch] !== undefined ? table[ch] : ch;
    return out;
  }

  /** 全角转半角，统一各种连字符/间隔符 */
  function toHalfwidth(text) {
    let t = (text || "").normalize("NFKC");
    t = mapChars(t, FULLWIDTH);
    for (const dash of ["—", "–", "−", "‐", "‑"]) t = t.split(dash).join("-");
    for (const dot of ["·", "•"]) t = t.split(dot).join(".");
    return t;
  }

  /**
   * 工单号归一化：字母前缀保留并纠形近，数字主体统一成纯数字。
   *   GD2024112600S   → GD20241126005   （末尾 5 被读成 S）
   *   6D20241126005   → GD20241126005   （前缀 G 被读成 6）
   *   gd 2024 1126 005 → GD20241126005
   */
  function normalizeOrderId(s) {
    let t = toHalfwidth(s).trim();
    if (!t) return "";
    t = t.replace(/[\s\-_/\\|.]+/g, "").toUpperCase();
    if (!t) return "";

    // 优先按"短前缀 + 长数字体"切分。这个形状来自 12345 工单号的实际格式，
    // 比"前缀必须是纯字母"更稳——因为 OCR 会把前缀首字母认成数字（G→6）。
    const m =
      t.match(/^([A-Za-z0-9]{0,6}?)(\d{6,}[A-Za-z]?)$/) ||
      t.match(/^([A-Za-z]{0,6})(.*)$/);
    if (!m) return mapChars(t, LETTER_TO_DIGIT);

    let prefix = m[1];
    let body = m[2];
    if (/[0-9]/.test(prefix)) prefix = mapChars(prefix, DIGIT_TO_LETTER);
    if (body && !/^[A-Za-z]+$/.test(body)) body = mapChars(body, LETTER_TO_DIGIT);
    return prefix + body;
  }

  /**
   * 电话归一化：只留数字，去掉 +86 / 0086 前缀。
   *   138-1234-5678 / +8613812345678 / 138 1234 5678 → 13812345678
   */
  function normalizePhone(s) {
    let t = toHalfwidth(s).trim();
    if (!t) return "";
    t = mapChars(t, LETTER_TO_DIGIT);
    let digits = t.replace(/\D/g, "");
    if (digits.startsWith("0086")) digits = digits.slice(4);
    else if (digits.startsWith("86") && digits.length > 11) digits = digits.slice(2);
    return digits;
  }

  /** 文本归一化：全半角、去空白、去标点、小写。用于比较，不用于展示。 */
  function normalizeText(s) {
    const t = toHalfwidth(s || "").normalize("NFKC");
    let out = "";
    for (const ch of t.toLowerCase()) {
      if (/\s/.test(ch)) continue;
      if (/[a-z0-9]/.test(ch) || (ch >= "\u4e00" && ch <= "\u9fff")) out += ch;
    }
    return out;
  }

  const ORG_SUFFIXES = ["村委会", "居委会", "镇政府", "县政府", "办公室", "中心", "部门"];

  /** 负责人归一化：去掉"单位/科室"后缀，让"张建国"与"张建国（村委会）"能对上 */
  function normalizeOwner(s) {
    let t = normalizeText(s);
    for (const suffix of ORG_SUFFIXES) {
      if (t.endsWith(suffix) && t.length > suffix.length + 1) {
        t = t.slice(0, -suffix.length);
      }
    }
    return t;
  }

  /**
   * 最长公共子序列长度。
   * Python 用 difflib.SequenceMatcher，ratio = 2*M/(la+lb)。这里用 LCS 长度当 M，
   * 对中短文本结果与 difflib 一致（"待处理" vs "处理中" 都是 0.667）。
   */
  function lcsLength(a, b) {
    const la = a.length;
    const lb = b.length;
    if (!la || !lb) return 0;
    let prev = new Uint16Array(lb + 1);
    let cur = new Uint16Array(lb + 1);
    for (let i = 1; i <= la; i++) {
      const ca = a[i - 1];
      for (let j = 1; j <= lb; j++) {
        cur[j] = ca === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      }
      const tmp = prev;
      prev = cur;
      cur = tmp;
      cur.fill(0);
    }
    return prev[lb];
  }

  /** 0~1 相似度。空串参与时返回 0（空不等于相同）。 */
  function similarity(a, b) {
    const na = normalizeText(a);
    const nb = normalizeText(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    if (Math.min(na.length, nb.length) / Math.max(na.length, nb.length) < 0.5) return 0;
    return (2 * lcsLength(na, nb)) / (na.length + nb.length);
  }

  /** 工单号专用相似度：先归一化再比，允许零星错字。 */
  function idSimilarity(a, b) {
    const na = normalizeOrderId(a);
    const nb = normalizeOrderId(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    if (na.length !== nb.length) {
      // 长度不同但前缀一致时给一点分（可能是漏认了一位）
      let common = 0;
      const n = Math.min(na.length, nb.length);
      for (let i = 0; i < n; i++) {
        if (na[i] !== nb[i]) break;
        common++;
      }
      return Math.min(0.6, common / Math.max(na.length, nb.length));
    }
    return (2 * lcsLength(na, nb)) / (na.length + nb.length);
  }

  /**
   * 工单号是否只是「形近字符」不同。
   *
   * 为什么要单独定这件事：工单号是唯一标识，真实工单本来就可能只差一位数字
   * （GD20241126004 和 GD20241126014 是两张不同的单）。如果按字面相似度算，
   * 这两个号的相似度有 0.92，会被当成同一单，接着把状态/负责人/电话/事项
   * 全报成「忘标注」——而真正的问题是「漏录」。这类假差异比漏报更伤信任。
   *
   * 所以放宽只给到 OCR 层面：长度一致，且每一位差异都在同一组形近字符里。
   */
  const CONFUSABLE_GROUPS = ["0OQDC", "1ILT7", "2Z", "5S", "6Gb", "8B", "9Gq", "4A"];

  function groupOf(ch) {
    for (let i = 0; i < CONFUSABLE_GROUPS.length; i++) {
      if (CONFUSABLE_GROUPS[i].includes(ch)) return i;
    }
    return -1;
  }

  function idConfusableOnly(a, b) {
    const na = normalizeOrderId(a);
    const nb = normalizeOrderId(b);
    if (!na || !nb || na === nb || na.length !== nb.length) return false;
    for (let i = 0; i < na.length; i++) {
      if (na[i] === nb[i]) continue;
      const ga = groupOf(na[i]);
      if (ga < 0 || ga !== groupOf(nb[i])) return false;
    }
    return true;
  }

  const DEFAULT_STATUS_EQUIVALENCE = {
    处理中: ["处理中", "办理中", "进行中", "在办", "处理"],
    已办结: ["已办结", "办结", "已完成", "完成", "已归档", "归档", "已结案", "结案"],
    待处理: ["待处理", "未处理", "待受理", "待办", "待分派"],
    已提交: ["已提交", "已上报", "已报送", "提交", "上报"],
  };

  /**
   * 把状态措辞映射到等价组的规范名，不在表里就返回归一化文本本身。
   *
   * 第一轮只认精确同义词。第二轮只容忍“明确的 OCR 形近字”，
   * 不再用相似度 >=0.66 任意放行：那会把「已办理」和「已办结」
   * （只差一个字）硬认成同一个状态，用户以为已办结，实际还在办。
   *
   * 这就是产品铁律“宁可少报，不可乱报”：OCR 无法确定时，宁可报一条
   * 待确认，也不能把未办结悄悄当成已办结。
   */
  const STATUS_CONFUSABLE = [
    "提堤", "理埋", "结洁", "已己", "待持", "处外", "中申", "办为", "交郊", "结给",
  ];

  function isStatusOcrPair(a, b) {
    if (a === b) return true;
    return STATUS_CONFUSABLE.some((p) => p.includes(a) && p.includes(b));
  }

  function canonicalStatus(s, equivalence) {
    const t = normalizeText(s);
    if (!t) return "";
    const table = equivalence || DEFAULT_STATUS_EQUIVALENCE;

    // 第一轮：精确
    for (const canon of Object.keys(table)) {
      for (const v of table[canon]) {
        if (t === normalizeText(v)) return canon;
      }
    }
    // 第二轮：只允许一个字符的 OCR 形近误认。
    for (const canon of Object.keys(table)) {
      for (const v of table[canon]) {
        const nv = normalizeText(v);
        if (!nv || t.length !== nv.length) continue;
        let diff = -1;
        let bad = false;
        for (let i = 0; i < t.length; i++) {
          if (t[i] === nv[i]) continue;
          if (diff >= 0) { bad = true; break; }
          diff = i;
        }
        if (!bad && diff >= 0 && isStatusOcrPair(t[diff], nv[diff])) return canon;
      }
    }
    return t;
  }

  /** 两个状态措辞是否语义等价。任一为空时返回 false（无法判断）。 */
  function statusEquivalent(a, b, equivalence) {
    const table = equivalence || DEFAULT_STATUS_EQUIVALENCE;
    const ca = canonicalStatus(a, table);
    const cb = canonicalStatus(b, table);
    if (!ca || !cb) return false;
    if (ca === cb) return true;
    // 两边都得是真的"已知状态词"。canonicalStatus 认不出来时会原样返回，
    // 那时它没有任何状态语义：照相似度放行会把「生产部 / 生产一部」（0.857）
    // 判成同一个状态，通用比对里这类短文本到处都是。
    const known = (k) => Object.prototype.hasOwnProperty.call(table, k);
    if (!known(ca) || !known(cb)) return false;
    return similarity(ca, cb) >= 0.7;
  }

  function compact(text) {
    const drop = "：:*()（）[]【】<>《》\"'`~!@#$%^&_-+=|\\/,.?;";
    let out = "";
    for (const ch of (text || "").toLowerCase()) {
      if (/\s/.test(ch)) continue;
      if (drop.includes(ch)) continue;
      out += ch;
    }
    return out;
  }

  /** 判断表头文本命中哪个别名。三档：完全相等 → 互相包含 → 模糊相似(≥0.6) */
  function matchAlias(text, aliases) {
    const t = compact(text);
    if (!t) return null;

    for (const a of aliases) if (t === compact(a)) return a;
    for (const a of aliases) {
      const na = compact(a);
      if (na && (t.includes(na) || na.includes(t))) return a;
    }

    let best = null;
    let bestScore = 0;
    for (const a of aliases) {
      const na = compact(a);
      if (na.length < 3) continue; // 太短的别名模糊匹配会满屏误命中
      if (Math.abs(na.length - t.length) > Math.max(2, Math.floor(na.length / 2))) continue;
      const score = (2 * lcsLength(t, na)) / (t.length + na.length);
      if (score > bestScore) {
        best = a;
        bestScore = score;
      }
    }
    return bestScore >= 0.6 ? best : null;
  }

  GD.norm = {
    toHalfwidth,
    normalizeOrderId,
    normalizePhone,
    normalizeText,
    normalizeOwner,
    similarity,
    idSimilarity,
    idConfusableOnly,
    canonicalStatus,
    statusEquivalent,
    matchAlias,
    DEFAULT_STATUS_EQUIVALENCE,
    _lcsLength: lcsLength,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.norm;
})(typeof globalThis !== "undefined" ? globalThis : this);
