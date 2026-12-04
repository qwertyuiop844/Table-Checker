/**
 * pager.js —— 分页控件识别（只认，不点）
 *
 * 项目铁律：用户自己翻页，工具只负责听。所以这里做两件事：
 *   1. 认出"下一页"到底在哪、是不是禁用、页面在第几页 —— 用来给提示和体检；
 *   2. 允许用户手动指定：自动认错时，用户点一次那个按钮，我们把它的
 *      路径记下来，下次优先按这个路径认。
 *
 * 任何情况下都不 click()。想自动翻页必须先在设置里显式打开，
 * 而这一版没有这个开关。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const U = GD.extractUtil;

  const NEXT_WORDS = /^(下一页|下页|后一页|next|next\s*page|›|»|>|>>|＞|〉)$/i;
  const PREV_WORDS = /^(上一页|上页|前一页|prev|previous|‹|«|<|<<|＜|〈)$/i;

  function clickable(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "BUTTON" || tag === "A") return true;
    const role = el.getAttribute && el.getAttribute("role");
    if (role === "button" || role === "link") return true;
    if (el.getAttribute && el.getAttribute("onclick")) return true;
    const cls = typeof el.className === "string" ? el.className : "";
    return /btn|button|page-item|pager/i.test(cls);
  }

  /** 禁用判定：属性、aria、class、样式四条都看 */
  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute && el.getAttribute("disabled") !== null) return true;
    if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return true;
    const cls = typeof el.className === "string" ? el.className : "";
    if (/(^|\s)(is-)?disabled(\s|$)/.test(cls)) return true;
    if (el.parentElement) {
      const pcls = typeof el.parentElement.className === "string" ? el.parentElement.className : "";
      if (/(^|\s)(is-)?disabled(\s|$)/.test(pcls)) return true;
    }
    try {
      const st = global.getComputedStyle ? global.getComputedStyle(el) : null;
      if (st && (st.pointerEvents === "none" || st.opacity === "0" || st.visibility === "hidden")) return true;
    } catch (_) {
      /* 取不到就按可用处理 */
    }
    return false;
  }

  /** 简版 CSS 路径，只用于显示和"记住用户指定的按钮" */
  function cssPath(el) {
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 5) {
      let seg = node.tagName.toLowerCase();
      const id = node.getAttribute && node.getAttribute("id");
      if (id) {
        seg += "#" + id.replace(/[^\w-]/g, "");
        parts.unshift(seg);
        break;
      }
      const cls = typeof node.className === "string"
        ? node.className.split(/\s+/).filter(Boolean).filter((c) => !/^(active|current|on|selected)$/.test(c)).slice(0, 2)
        : [];
      if (cls.length) seg += "." + cls.join(".");
      const parent = node.parentElement;
      if (parent) {
        const sibs = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (sibs.length > 1) seg += `:nth-of-type(${sibs.indexOf(node) + 1})`;
      }
      parts.unshift(seg);
      node = parent;
      depth++;
    }
    return parts.join(" > ");
  }

  /**
   * 找分页控件。
   * @param {string} preferPath 用户上次手动指定的按钮路径
   * @returns {{next:object|null, prev:object|null, page:number|null, pages:number|null, total:number|null, candidates:Array}}
   */
  function detect(preferPath) {
    const doc = global.document;
    if (!doc || !doc.querySelectorAll) return { next: null, prev: null, candidates: [] };

    const pool = doc.querySelectorAll("button, a, li, span, div[role='button'], input[type='button']");
    const limit = Math.min(pool.length, 6000);
    const candidates = [];
    let next = null;
    let prev = null;

    for (let i = 0; i < limit; i++) {
      const el = pool[i];
      // 分页按钮几乎都是叶子（或只包一个图标）。先按结构筛一遍，
      // 不然每个 div 都要算一次 textContent + clean，大页面上每扫一次就是几十毫秒。
      if (el.children && el.children.length > 1) continue;
      if (el.tagName === "DIV" && !clickable(el)) continue;
      if (!U.hasBox(el)) continue;
      const t = U.clean(el.textContent || el.value || "");
      if (!t || t.length > 12) continue;
      const isNext = NEXT_WORDS.test(t);
      const isPrev = PREV_WORDS.test(t);
      if (!isNext && !isPrev) continue;
      if (!clickable(el)) continue;
      const item = {
        text: t,
        path: cssPath(el),
        disabled: isDisabled(el),
        kind: isNext ? "next" : "prev",
        el,
      };
      candidates.push(item);
      if (isNext && !next) next = item;
      if (isPrev && !prev) prev = item;
    }

    // 用户手动指定过：优先用它
    if (preferPath) {
      try {
        const hit = doc.querySelector(preferPath);
        if (hit) {
          next = { text: U.clean(hit.textContent) || "下一页", path: preferPath, disabled: isDisabled(hit), kind: "next", el: hit, manual: true };
        }
      } catch (_) {
        /* 路径失效就当没指定 */
      }
    }

    const nums = readPageNumbers();
    return {
      next,
      prev,
      page: nums.page,
      pages: nums.pages,
      total: nums.total,
      candidates: candidates.slice(0, 8),
    };
  }

  /** 从分页器附近的文字里读"共 N 条 / 第 x/y 页" */
  function readPageNumbers() {
    const doc = global.document;
    if (!doc) return {};
    const nodes = doc.querySelectorAll(
      ".pagination, .pager, .page, .el-pagination, .ant-pagination, .layui-laypage, [class*='pagina' i], [class*='pager' i]"
    );
    let blob = "";
    for (const n of nodes) {
      if (!U.hasBox(n)) continue;
      const t = U.clean(n.textContent);
      if (t && t.length < 160) blob += " " + t;
      if (blob.length > 400) break;
    }
    const out = {};
    const mt = blob.match(/共\s*(\d+)\s*条/);
    if (mt) out.total = parseInt(mt[1], 10);
    const mp = blob.match(/共\s*(\d+)\s*页/);
    if (mp) out.pages = parseInt(mp[1], 10);
    const mc = blob.match(/(\d+)\s*\/\s*(\d+)/);
    if (mc) {
      out.page = parseInt(mc[1], 10);
      out.pages = out.pages || parseInt(mc[2], 10);
    }
    const mcur = blob.match(/第\s*(\d+)\s*页/);
    if (mcur) out.page = parseInt(mcur[1], 10);
    return out;
  }

  /** 给人看的一句话 */
  function describe(info) {
    const i = info || {};
    const bits = [];
    if (i.page && i.pages) bits.push(`第 ${i.page}/${i.pages} 页`);
    else if (i.pages) bits.push(`共 ${i.pages} 页`);
    if (i.total) bits.push(`共 ${i.total} 条`);
    if (i.next) {
      bits.push(i.next.disabled ? "已在最后一页" : `检测到「${i.next.text}」`);
    }
    return bits.join(" · ");
  }

  GD.pager = { detect, readPageNumbers, describe, cssPath, isDisabled, NEXT_WORDS };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.pager;
})(typeof globalThis !== "undefined" ? globalThis : this);
