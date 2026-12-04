/**
 * rules.js —— 值怎么算"同一个值"
 *
 * 这一层是核对准确率的命门。用户看到的每一条"不一致"，
 * 最后都落在这里的一次判断上。所以每条规则都要能说清楚：
 *   为什么这两个值算一样，或者为什么不算。
 *
 * 按字段类型分开处理，不做"一把梭"的字符串比较：
 *
 *   编号  全角→半角、去空白、连接符统一、大写；不删字符、不去前导零。
 *         001 和 1 是两个编号，不是同一个 —— 台账里丢前导零是真实事故。
 *   金额  去货币符号、千分位、单位（万/亿），按数值比，容差半分钱。
 *         一边写 6.45%（百分比格式）、一边写 0.0645，按数值换算后比。
 *   日期  Excel 序列号在读取时已转成年月日；这里比"哪一天"，
 *         两边都带时间才比时间。
 *   电话  只比数字，去掉 +86。
 *   文本  先做全角/空白/首尾标点的归一。短文本要求完全一致；
 *         长文本允许措辞差异（相似度 ≥0.9 视为一致），但会单独记一笔，
 *         因为它毕竟不是"完全一致"。
 *
 * 状态另有一条语义规则（办理中 = 处理中），是用户明确要求的业务等价，
 * 不是模糊匹配：它只在状态列上生效。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const nz = GD.norm;

  /** 金额默认容差：半分钱。再小就是浮点误差，再大就会漏掉真实的零头差异 */
  const AMOUNT_TOL = 0.005;

  const text = (v) => String(v == null ? "" : v);

  function nfkc(s) {
    const t = text(s);
    if (typeof t.normalize === "function") return t.normalize("NFKC");
    return t;
  }

  /** 去掉首尾的句号、逗号这类"手滑"，不动中间内容 */
  function trimPunct(s) {
    return s.replace(/^[\s。．.，,；;：:、]+|[\s。．.，,；;：:、]+$/g, "");
  }

  /** 抠出版本号：`vxe-table@3.15.41` / `v1.2.3` / `3.15.41` 都返回 `3.15.41`。
   *  整串必须就是一个版本号，避免把「1.5台」和「1.5个」误判成同一个版本。 */
  function semverOf(s) {
    const t = String(s == null ? "" : s).trim();
    const m = t.match(/^(?:[A-Za-z][\w.-]*@)?v?(\d+)\.(\d+)(?:\.(\d+))?$/);
    if (!m) return "";
    return `${+m[1]}.${+m[2]}.${m[3] == null ? "" : +m[3]}`;
  }

  /**
   * 值归一化（用于比较和生成匹配键）。
   * @param {string} v
   * @param {string} type number/date/phone/code/short/long
   */
  function normValue(v, type) {
    const raw = text(v).trim();
    if (!raw) return "";

    if (type === "number") {
      const n = GD.columns.parseNum(raw);
      if (n !== null) {
        // 百分比与小数按数值统一：6.45% → 0.0645
        return String(raw.indexOf("%") >= 0 || raw.indexOf("％") >= 0 ? n / 100 : n);
      }
      return nfkc(raw).replace(/\s+/g, "");
    }

    if (type === "date") {
      const d = GD.columns.parseDate(raw);
      if (d) return d.key;
      return nfkc(raw).replace(/\s+/g, "");
    }

    if (type === "phone") return digits(raw);

    if (type === "code") {
      return nfkc(raw)
        .replace(/[\s\u3000]+/g, "")
        .replace(/[－—–‐]/g, "-")
        .toUpperCase();
    }

    // 文本
    // 间隔号统一：`·`(U+00B7)、`・`(U+30FB)、`•`、`‧` 看着一样，中文名里混用极常见
    // （「[美] 范妮·弗拉格」和「[美] 范妮・弗拉格」就是同一本书）。
    // 同理破折号、引号的各种写法也统一掉，否则整列都会报"字段不符"。
    let unified = nfkc(raw)
      .replace(/[・•‧∙⋅﹒]/g, "·")
      .replace(/[‐‑‒–—―]/g, "-");
    // 中文里空格基本只是排版：「[俄]陀思妥耶夫斯基」和「[俄] 陀思妥耶夫斯基」是同一件事。
    // 含汉字的串直接去掉所有空白再比；纯英文/代码仍保留词间空格（"New York" ≠ "NewYork"）。
    unified = /[\u4e00-\u9fa5]/.test(unified)
      ? unified.replace(/[\s\u3000]+/g, "")
      : unified.replace(/[\s\u3000]+/g, " ");
    return trimPunct(unified).trim().toUpperCase();
  }

  function digits(s) {
    let d = nfkc(s).replace(/\D/g, "");
    if (/^86(1\d{10})$/.test(d)) d = d.slice(2);
    return d;
  }

  /** 匹配键：把几列的值拼起来。用 \u0001 分隔，避免 ("ab","c") 和 ("a","bc") 撞车 */
  function makeKey(values, types) {
    const parts = [];
    for (let i = 0; i < values.length; i++) {
      const v = normValue(values[i], (types && types[i]) || "short");
      if (!v) return { key: "", empty: true };
      parts.push(v);
    }
    return { key: parts.join("\u0001"), empty: parts.length === 0 };
  }

  function numEqual(x, y) {
    if (x === y) return true;
    return Math.abs(x - y) <= Math.max(AMOUNT_TOL, Math.abs(x) * 1e-9);
  }

  /**
   * 比两个值。
   * @returns {{equal, how, sim, needReview, note}}
   *   how: exact / status / number / date / phone / code / text / fuzzy / one_empty
   */
  /**
   * 台账里常拿「—」「-」「/」占位表示"没有这一项"。它和空单元格是一回事，
   * 不能因为那边写了根横线就报一条"网页空、台账有值"。
   * 只认纯符号占位，不认"无""暂无"这种可能是真值的词。
   */
  const PLACEHOLDER = /^(?:[-—–―~/／\\]+|n\/?a|N\/?A|null|NULL)$/;

  function compare(a, b, type, opts) {
    const o = opts || {};
    let A = text(a).trim();
    let B = text(b).trim();
    if (A && PLACEHOLDER.test(A)) A = "";
    if (B && PLACEHOLDER.test(B)) B = "";

    if (!A && !B) return { equal: true, how: "both_empty", sim: 1, needReview: false, note: "" };
    if (!A || !B) {
      return {
        equal: false,
        how: "one_empty",
        sim: 0,
        // 一边有值一边空：可能是没填，也可能是没认出来，交给人看
        needReview: true,
        note: A ? "台账这一格是空的" : "网页这一格是空的",
      };
    }

    const na = normValue(A, type);
    const nb = normValue(B, type);

    /**
     * 版本号：网页上常写成 `vxe-table@3.15.41`，台账里只记 `3.15.41`。
     * 这属于同一件事的两种写法，不是错。只有两边都能抠出版本号、且号码相同才算，
     * 一边是 "3.15.41" 一边是 "3.16.18" 仍然会老老实实报出来。
     */
    if (na !== nb) {
      const va = semverOf(A);
      const vb = semverOf(B);
      if (va && vb && va === vb) {
        return {
          equal: true,
          how: "version",
          sim: 1,
          needReview: false,
          formatOnly: true,
          note: "版本号相同，只是带不带前缀的差别",
        };
      }
    }

    if (na === nb) {
      // 归一化之后相等，但原文不一样：多半只是写法不同（18.50% 与 18.5）。
      // 判一致，同时留个记号，界面把这些归并成一条提示。
      const numA = GD.columns.parseNum(A);
      const numB = GD.columns.parseNum(B);
      const fmtOnly = A !== B && numA !== null && numB !== null && type !== "code";
      return {
        equal: true,
        how: "exact",
        sim: 1,
        needReview: false,
        formatOnly: fmtOnly,
        note: fmtOnly ? "数值相同，只是显示位数/写法不同" : "",
      };
    }

    /**
     * 数字优先：只要两边都能当成数读，就按数比，不管这一列被推断成什么类型。
     *
     * 一开始只在 type === "number" 时才走这里，结果财务表里混着 "--" 的行
     * 会把整列的比例压到 80% 以下，列被推断成"短文本"，
     * 于是 18.50% 与 18.5、3.5600 与 3.56 全落到文字比较，
     * 一条条报"写法接近但不完全一致"——一次核对刷出五十多条噪声。
     *
     * 编号、电话、日期不在这里处理：编号按字符比，否则 0012 与 12 会被当成一样。
     */
    // 带前导零的值不当数字比：0012 与 12 是两个编号，不是一个数
    const leadZero = (s) => /^0\d+$/.test(s.replace(/[,，\s]/g, ""));

    if (type !== "code" && type !== "phone" && type !== "date" && !leadZero(A) && !leadZero(B)) {
      const x = GD.columns.parseNum(A);
      const y = GD.columns.parseNum(B);
      if (x !== null && y !== null) {
        const pa = /[%％]\s*$/.test(A);
        const pb = /[%％]\s*$/.test(B);
        // 一边百分比一边小数：6.45% 与 0.0645 是同一个数
        const xx = pa ? x / 100 : x;
        const yy = pb ? y / 100 : y;
        if (numEqual(xx, yy)) {
          return {
            equal: true,
            how: "number",
            sim: 1,
            needReview: false,
            // 数一样、字不一样：18.50% 与 18.5、3.5600 与 3.56。
            // 判一致，但留个记号，界面上把这些归并成一条提示，不逐条刷屏。
            formatOnly: A !== B,
            note: A !== B ? "数值相同，只是显示位数/写法不同" : "",
          };
        }
        return {
          equal: false,
          how: "number",
          sim: 0,
          needReview: false,
          note: `数值不同（${fmt(xx)} ≠ ${fmt(yy)}）`,
        };
      }
      // 有一边不是数字：可能是"1,200元整"这类写法，往下走文本比较
    }

    if (type === "date") {
      const x = GD.columns.parseDate(A);
      const y = GD.columns.parseDate(B);
      if (x && y) {
        const useTime = Boolean(x.time && y.time);
        const same = useTime ? x.key === y.key : x.day === y.day;
        return same
          ? { equal: true, how: "date", sim: 1, needReview: false, note: "" }
          : { equal: false, how: "date", sim: 0, needReview: false, note: `${x.day} ≠ ${y.day}` };
      }
      return {
        equal: false,
        how: "date_unparsed",
        sim: nz.similarity(na, nb),
        needReview: true,
        note: "有一边的日期认不出来（可能写成了文字）",
      };
    }

    if (type === "phone") {
      const x = digits(A);
      const y = digits(B);
      if (!x || !y) {
        return { equal: false, how: "phone", sim: 0, needReview: true, note: "号码不完整" };
      }
      if (x === y) return { equal: true, how: "phone", sim: 1, needReview: false, note: "" };
      return {
        equal: false,
        how: "phone",
        sim: nz.similarity(x, y),
        needReview: false,
        note: `号码不同（只比数字，忽略 +86 与分隔符）：${x} ≠ ${y}`,
      };
    }

    if (type === "code") {
      return {
        equal: false,
        how: "code",
        sim: nz.similarity(na, nb),
        needReview: false,
        // 编号必须逐字符一致：只做去空格/统一大写，不猜"少一位是不是同一个"
        note: `编号不同（不删字符、不去前导零）：${A} ≠ ${B}`,
      };
    }

    // 状态：用户明确说过"已办结/已完成/已归档"是同一件事
    if (type === "status" || o.statusLike) {
      if (nz.statusEquivalent(A, B, o.statusEquivalence || nz.DEFAULT_STATUS_EQUIVALENCE)) {
        return { equal: true, how: "status", sim: 1, needReview: false, note: "状态按语义等价" };
      }
      // 不是等价状态 → 判不同。这里必须写清依据：状态列不像金额日期那样有统一标准，
      // 用户得知道"是按同义词表判的、没做别的转换"，才敢照结论去改。
      return {
        equal: false,
        how: "status",
        sim: nz.similarity(na, nb),
        needReview: false,
        note: `状态不同（只在同义状态之间视为一致）：${A} ≠ ${B}`,
      };
    }

    const sim = nz.similarity(na, nb);
    if (type === "long") {
      if (sim >= 0.9) {
        return {
          equal: true,
          how: "fuzzy",
          sim,
          needReview: false,
          note: `措辞不同但内容基本一致（${Math.round(sim * 100)}%）`,
        };
      }
      return { equal: false, how: "text", sim, needReview: sim >= 0.5, note: "" };
    }

    // 短文本：必须一致。0.9 的相似度下限放过的是标点级差异，
    // 而"生产部/生产一部"（0.857）是一次真实的改名，不能吞。
    return {
      equal: false,
      how: "text",
      sim,
      needReview: sim >= 0.5,
      note: sim >= 0.5 ? "两边写法接近但不完全一致" : "",
    };
  }

  function fmt(n) {
    const s = Number(n.toFixed(6));
    return String(s);
  }

  /** 这批值更像什么类型（用于表头认不出角色时的兜底判断） */
  function looksLikeStatus(vals) {
    const eq = nz.DEFAULT_STATUS_EQUIVALENCE;
    const canon = new Set((vals || []).map((v) => nz.canonicalStatus(String(v), eq)));
    canon.delete("");
    return canon.size > 0 && canon.size <= 6;
  }

  GD.rules = {
    AMOUNT_TOL,
    normValue,
    makeKey,
    compare,
    digits,
    numEqual,
    looksLikeStatus,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.rules;
})(typeof globalThis !== "undefined" ? globalThis : this);
