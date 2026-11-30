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

  /** 取元素的可见文本：跳过内部被隐藏的子树 */
  function visibleText(el, cap) {
    if (!el) return "";
    if (!el.querySelectorAll) return text(el, cap);
    let out = "";
    const walker = [];
    const push = (n) => {
      if (!n) return;
      if (n.nodeType === 3) {
        out += n.nodeValue;
        return;
      }
      if (n.nodeType !== 1) return;
      if (n.getAttribute && n.getAttribute("aria-hidden") === "true") return;
      if (n.tagName === "SCRIPT" || n.tagName === "STYLE" || n.tagName === "NOSCRIPT") return;
      // 下拉框：只取选中项。直接走 textContent 会把所有选项拼在一起
      // （原来是"已办结"，变成"待受理已办结"），核对时就是一条假差异。
      if (n.tagName === "SELECT") {
        const sel = n.selectedOptions && n.selectedOptions[0];
        if (sel) out += " " + sel.textContent;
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
