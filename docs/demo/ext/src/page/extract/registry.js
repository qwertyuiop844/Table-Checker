/**
 * extract/registry.js —— 探测器调度与去重
 *
 * 页面上同一片区域经常同时"像卡片""像重复网格"，甚至外面还套一层 div
 * 也算得上一块。如果每个探测器都各报一份，用户会看到同一条记录出现两三次。
 *
 * 所以这里统一收口：
 *   1. 按可信度顺序跑（表格由 scan.js 自己管，这里只跑非表格的三类）；
 *   2. 同一片区域只留最先命中的那个（DOM 包含关系 + 面积重叠）；
 *   3. 全部输出统一的块结构，下游只认这个结构，不关心是谁发现的。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const U = GD.extractUtil;
  if (!GD.extractUtil) throw new Error("[采集] extract/util.js 必须先加载");

  const MAX_BLOCKS = 8;
  const MAX_ROWS = 3000;
  const MAX_CELLS_PER_ROW = 40;

  // ---------------------------------------------------- 重复网格（原来的 findRepeatingGrid）
  function signatureOf(el) {
    const cls = typeof el.className === "string"
      ? el.className.split(/\s+/).filter(Boolean).slice(0, 2).join(".")
      : "";
    return `${el.tagName}|${cls}|${(el.children || []).length}`;
  }

  function rowsFromElements(rowEls) {
    const rows = [];
    for (let i = 0; i < rowEls.length && rows.length < MAX_ROWS; i++) {
      const rowEl = rowEls[i];
      if (!U.hasBox(rowEl)) continue;
      const cells = [];
      const kids = rowEl.children || [];
      for (let c = 0; c < kids.length && cells.length < MAX_CELLS_PER_ROW; c++) {
        const t = GD.extractForm ? GD.extractForm.cellText(kids[c]) : U.visibleText(kids[c], 200);
        cells.push(t);
      }
      if (cells.length >= 2) rows.push(cells);
    }
    return rows;
  }

  /**
   * 重复兄弟结构（Ant Design 的 div 表格、简单列表）。
   *
   * 原来要求"每行 ≥3 格"，于是一切两列的信息（编号 + 标题）都读不到。
   * 现在放宽到 2 格，但加一条反向约束：格子里必须有像样的内容，
   * 且不能整列都是同一批短词（那样是菜单）。
   */
  function detectGrid(root) {
    const pool = (root || (global.document || null)).querySelectorAll("div, section, ul, ol, tbody");
    const limit = Math.min(pool.length, 4000);
    let best = null;

    for (let i = 0; i < limit; i++) {
      const el = pool[i];
      const kids = Array.from(el.children || []);
      if (kids.length < 3) continue;
      if (el.closest && el.closest("nav, header, footer, aside")) continue;

      const sig = signatureOf(kids[0]);
      const same = kids.filter((k) => signatureOf(k) === sig);
      if (same.length < Math.max(3, Math.floor(kids.length * 0.8))) continue;

      const cellsPerRow = (same[0].children || []).length;
      if (cellsPerRow < 2) continue;

      const rows = rowsFromElements(same);
      if (rows.length < 3) continue;
      if (isMenuLike(rows)) continue;

      const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
      if (!best || same.length > best.rowCount) {
        best = {
          detector: "grid",
          el,
          rows,
          conf: Math.min(0.8, 0.62 + Math.min(width, 6) * 0.03),
          region: U.regionName(el) || "列表区",
          rowCount: same.length,
          expected: kids.length,
        };
      }
    }
    return best;
  }

  /** 菜单/导航识别：整列都是同一批短词，或者几乎每行第一个字都相同 */
  function isMenuLike(rows) {
    const firsts = rows.map((r) => U.clean(r[0])).filter(Boolean);
    if (!firsts.length) return true;
    const short = firsts.filter((t) => t.length <= 4).length;
    if (short / firsts.length >= 0.9 && new Set(firsts).size <= 2) return true;
    const avgLen = firsts.reduce((s, t) => s + t.length, 0) / firsts.length;
    if (avgLen <= 2) return true;
    return false;
  }

  // ------------------------------------------------------------ 去重
  function coveredBy(block, kept) {
    for (const k of kept) {
      if (k.el === block.el) return true;
      try {
        if (k.el.contains && k.el.contains(block.el)) return true;
        if (block.el.contains && block.el.contains(k.el)) return true;
      } catch (_) {
        /* 跨 shadow 等情况忽略 */
      }
      // 几何重叠：同一片区域被两种方式各抓一次
      if (k.el.getBoundingClientRect && block.el.getBoundingClientRect) {
        const a = U.relativeRect(k.el, k.el.offsetParent || null);
        const b = U.relativeRect(block.el, block.el.offsetParent || null);
        if (a && b && U.overlapRatio(a, b) >= 0.85) return true;
      }
    }
    return false;
  }

  /**
   * 跑完所有非表格探测器。
   * @returns {{blocks:Array, stats:object}}
   */
  function run(opts) {
    const o = opts || {};
    const doc = o.root || global.document || null;
    if (!doc) return { blocks: [], stats: { empty: true } };

    const started = Date.now();
    const found = [];
    const timings = {};

    const timed = (name, fn) => {
      const t0 = Date.now();
      let r = [];
      try {
        r = fn() || [];
      } catch (e) {
        if (global.console && console.warn) console.warn(`[采集] ${name} 探测器出错：`, e);
        r = [];
      }
      timings[name] = Date.now() - t0;
      return r;
    };

    // 卡片优先于网格：卡片的门槛更严（要求成对标签），命中了就说明它更像卡片
    if (!o.skipCard && GD.extractCard) {
      found.push(...timed("card", () => GD.extractCard.detect(doc)));
    }
    // 没有冒号的卡片列表（豆瓣图书那种：标题 + 斜杠元信息 + 评分 + 人数 + 价格）
    if (!o.skipCards && GD.extractCards) {
      found.push(...timed("cards", () => GD.extractCards.detect(doc)));
    }
    if (!o.skipGrid) found.push(...timed("grid", () => {
      const g = detectGrid(doc);
      return g ? [g] : [];
    }));
    if (!o.skipKv && GD.extractKv) {
      found.push(...timed("kv", () => GD.extractKv.detect(doc)));
    }

    // 按可信度排序后去重
    found.sort((a, b) => (b.conf || 0) - (a.conf || 0));
    const kept = [];
    for (const b of found) {
      if (kept.length >= MAX_BLOCKS) break;
      if (!b.rows || b.rows.length < 2) continue;
      if (coveredBy(b, kept)) continue;
      kept.push(b);
    }

    return {
      blocks: kept,
      stats: {
        found: found.length,
        kept: kept.length,
        timings,
        ms: Date.now() - started,
        byDetector: kept.reduce((m, b) => {
          m[b.detector] = (m[b.detector] || 0) + 1;
          return m;
        }, {}),
      },
    };
  }

  GD.extractRegistry = { run, detectGrid, rowsFromElements, isMenuLike, signatureOf };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.extractRegistry;
})(typeof globalThis !== "undefined" ? globalThis : this);
