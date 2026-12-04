/**
 * extract/util.js —— 采集层公用工具
 *
 * 这里只放"看一眼 DOM 就知道答案"的小函数，不含任何判断业务含义的逻辑。
 * 判断仍然留在 scan.js 的打分和 ledger.js 的表头推断里。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const MAX_TEXT = 400;      // 单个元素取文本的上限，防止把整页读进来
  const MAX_LABEL = 16;      // 标签最长多少字，超过就不像标签（"办理部门（承办单位）"是 10）

  function clean(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  }

  function text(el, cap) {
    if (!el) return "";
    const t = clean(el.textContent);
    const limit = cap || MAX_TEXT;
    return t.length > limit ? t.slice(0, limit) : t;
  }

  /** 元素是否有实际可见尺寸（跳过 display:none / 折叠的行） */
  function hasBox(el) {
    if (!el || !el.getClientRects) return false;
    try {
      return el.getClientRects().length > 0;
    } catch (_) {
      return false;
    }
  }

  /** 明确被隐藏：display:none / visibility:hidden / 尺寸为 0 / aria-hidden */
  function isHidden(el) {
    if (!el) return true;
    if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return true;
    if (!hasBox(el)) return true;
    try {
      const st = global.getComputedStyle ? global.getComputedStyle(el) : null;
      if (st && (st.display === "none" || st.visibility === "hidden")) return true;
    } catch (_) {
      /* 取不到样式就当可见 */
    }
    return false;
  }

  /**
   * 这个元素在视觉上是不是"另起一行/一块"。
   *
   * 用途只有一个：拼文本时在块与块之间断开。
   * 行内元素（span/a/b）不能断——「工商」+「银行」拼成「工商 银行」就比对不上了；
   * 块级元素必须断——巨潮那种一格塞三条公告的单元格，三个 <a style=block> 直接拼，
   * 会得到「2026-12-032026-12-032026-12-03」这种没法看也没法比的值。
   *
   * display 会随 class 变，按 tag|class 缓存，别对每个节点都算一次样式。
   */
  const BLOCK_CACHE = new Map();
  const BLOCK_TAGS = new Set([
    "DIV", "P", "LI", "UL", "OL", "DL", "DT", "DD", "TR", "TD", "TH", "TABLE",
    "SECTION", "ARTICLE", "HEADER", "FOOTER", "ASIDE", "MAIN", "NAV", "FORM",
    "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "BR", "HR", "FIGURE", "FIGCAPTION",
  ]);

  function isBlockLevel(el) {
    if (!el || el.nodeType !== 1) return false;
    if (BLOCK_TAGS.has(el.tagName)) return true;
    const cls = typeof el.className === "string" ? el.className : "";
    const key = el.tagName + "|" + cls.slice(0, 80);
    if (BLOCK_CACHE.has(key)) return BLOCK_CACHE.get(key);
    let block = false;
    try {
      const st = global.getComputedStyle ? global.getComputedStyle(el) : null;
      const d = st && st.display;
      block = d === "block" || d === "flex" || d === "grid" || d === "list-item" ||
        d === "table" || d === "table-row" || d === "table-cell";
    } catch (_) {
      block = false;
    }
    if (BLOCK_CACHE.size > 4000) BLOCK_CACHE.clear();
    BLOCK_CACHE.set(key, block);
    return block;
  }

  /** 取元素的可见文本：跳过内部被隐藏的子树 */
  function visibleText(el, cap) {
    if (!el) return "";
    if (!el.querySelectorAll) return text(el, cap);
    let out = "";
    let curBlock = null;
    const walker = [];
    /**
     * 这段文字属于哪一块。
     *
     * 判断"要不要断开"必须按**文字所属的块**来比，不能按遍历到元素时 out 有没有内容——
     * 遍历是广度优先的：三个 <a> 兄弟会连着出队，第一个 <a> 的文字还在它的 <span> 里没轮到，
     * 第二个 <a> 出队时 out 还是空的，于是三条公告照样粘成一条。
     */
    const blockOf = (node) => {
      let n = node;
      while (n && n.nodeType === 1 && n !== el) {
        if (isBlockLevel(n)) return n;
        n = n.parentElement;
      }
      return el;
    };
    const push = (n) => {
      if (!n) return;
      if (n.nodeType === 3) {
        const b = blockOf(n.parentElement);
        // 换块了才断开；同一块里的行内 span 不断（「工商」+「银行」不能被拆开）
        if (out && b !== curBlock && !/\s$/.test(out)) out += " ";
        curBlock = b;
        out += n.nodeValue;
        return;
      }
      if (n.nodeType !== 1) return;
      if (n.getAttribute && n.getAttribute("aria-hidden") === "true") return;
      if (n.tagName === "SCRIPT" || n.tagName === "STYLE" || n.tagName === "NOSCRIPT") return;
      // <br> 就是换行：豆瓣的「导演…<br>1994 / 美国 / 犯罪」不在这断开，
      // 两行会连成一句，后面的元信息归位就全乱了
      if (n.tagName === "BR") {
        if (out && !/\s$/.test(out)) out += " ";
        curBlock = null;
        return;
      }
      // 下拉框：只取选中项。直接走 textContent 会把所有选项拼在一起
      // （原来是"已办结"，变成"待受理已办结"），核对时就是一条假差异。
      if (n.tagName === "SELECT") {
        const sel = n.selectedOptions && n.selectedOptions[0];
        if (sel) out += " " + sel.textContent;
        curBlock = null;
        return;
      }
      for (const c of n.childNodes) walker.push(c);
    };
    for (const c of el.childNodes) push(c);
    while (walker.length) push(walker.shift());
    const t = clean(out);
    const limit = cap || MAX_TEXT;
    return t.length > limit ? t.slice(0, limit) : t;
  }

  /** 简短 DOM 路径：同一块内容重绘后仍得到同一串，用于身份判定 */
  function elPath(el, depth) {
    const parts = [];
    let node = el;
    let d = 0;
    const max = depth || 6;
    while (node && node.nodeType === 1 && d < max) {
      const parent = node.parentElement;
      let i = 0;
      if (parent) {
        for (const c of parent.children) {
          if (c === node) break;
          i++;
        }
      }
      parts.unshift(`${node.tagName.toLowerCase()}:${i}`);
      node = parent;
      d++;
    }
    return parts.join(">");
  }

  /**
   * 给用户看的区域名：优先 aria-label / 最近的标题 / class 里的英文词。
   * 拿不到就返回空串，不编造。
   */
  function regionName(el) {
    let node = el;
    for (let k = 0; k < 4 && node && node.nodeType === 1; k++) {
      const aria = node.getAttribute && node.getAttribute("aria-label");
      if (aria && clean(aria).length <= 30) return clean(aria);
      const label = node.getAttribute && node.getAttribute("data-title");
      if (label && clean(label).length <= 30) return clean(label);
      node = node.parentElement;
    }
    // 往上找最近的标题元素
    node = el;
    for (let k = 0; k < 4 && node && node.nodeType === 1; k++) {
      const prev = node.previousElementSibling;
      if (prev && /^H[1-6]$/.test(prev.tagName)) {
        const t = text(prev, 30);
        if (t) return t;
      }
      node = node.parentElement;
    }
    return "";
  }

  /**
   * 容器内相对坐标。
   *
   * 原来的拼接用 getBoundingClientRect()，页面一滚动结论就可能变（同一张表
   * 在不同位置算出不同的重叠比例）。这里把坐标换算到"容器内容坐标系"，
   * 滚动多少都不影响结果。
   */
  function relativeRect(el, container) {
    let r;
    try {
      r = el.getBoundingClientRect();
    } catch (_) {
      return null;
    }
    if (!r || (!r.width && !r.height)) return null;
    if (!container) return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
    let c;
    try {
      c = container.getBoundingClientRect();
    } catch (_) {
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
    }
    const dx = r.left - c.left + (container.scrollLeft || 0);
    const dy = r.top - c.top + (container.scrollTop || 0);
    return { left: dx, top: dy, right: dx + r.width, bottom: dy + r.height, w: r.width, h: r.height };
  }

  /** 面积重叠比：用于判断两块是不是同一片区域（按 DOM 归属去重） */
  function overlapRatio(a, b) {
    if (!a || !b) return 0;
    const ov = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
               Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    const minArea = Math.min(a.w * a.h, b.w * b.h);
    return minArea > 0 ? ov / minArea : 0;
  }

  /** 是否是"标签"：短、不是纯数字、不以标点结尾 */
  function looksLikeLabel(s) {
    const t = clean(s);
    if (!t || t.length > MAX_LABEL) return false;
    if (/^[\d.,%+\-]+$/.test(t)) return false;
    if (/^[：:，,。！？!?）)]/.test(t)) return false;
    return true;
  }

  /** 是否是"值"：非空，且不等于标签本身 */
  function looksLikeValue(s) {
    const t = clean(s);
    return Boolean(t) && t.length <= 200;
  }

  GD.extractUtil = {
    clean,
    text,
    visibleText,
    hasBox,
    isHidden,
    elPath,
    regionName,
    relativeRect,
    overlapRatio,
    looksLikeLabel,
    looksLikeValue,
    MAX_LABEL,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.extractUtil;
})(typeof globalThis !== "undefined" ? globalThis : this);
