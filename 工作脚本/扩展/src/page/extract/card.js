/**
 * extract/card.js —— 卡片布局探测器
 *
 * 政务系统里大量列表页不是表格，而是一批"长得一样"的卡片：每张卡片里
 * 是「标签 + 值」的成对结构，字段还可能不一样（这张卡片有"办理人"，
 * 那张没有）。这类页面原来一行都读不出来，因为入口只有 <table>。
 *
 * 做法：先把每张卡片拆成「标签 → 值」对，再把所有卡片的标签取并集当表头，
 * 每张卡片变成一行。这样它就和表格一样，能直接交给 ledger.parseRows。
 *
 * 两条硬门槛（宁可漏，不可错）：
 *   1. 卡片里必须有 ≥2 组「标签: 值」——菜单、按钮组、纯文本块通不过；
 *   2. 至少 3 张卡片结构相似，且标签不全相同——否则就是导航列表。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const U = GD.extractUtil;
  if (!GD.extractUtil) throw new Error("[采集] extract/util.js 必须先加载");

  const MIN_CARDS = 3;
  const MIN_PAIRS = 2;
  const MAX_CARDS = 800;

  // ------------------------------------------------------------------ 纯逻辑
  /**
   * "办理状态：已办结" → { label:"办理状态", value:"已办结" }
   * 只有形如「短标签 + 冒号 + 值」才算，冒号前超过 24 字视为句子，不认。
   */
  function splitPair(s) {
    const t = U.clean(s);
    if (!t) return null;
    const m = t.match(/^([^：:]{1,16})[：:]\s*(.+)$/);
    if (!m) return null;
    const label = U.clean(m[1]);
    const value = U.clean(m[2]);
    if (!label || !value) return null;
    if (!U.looksLikeLabel(label)) return null;
    return { label, value };
  }

  /**
   * 一组卡片（每张是一串 pair）→ 表格行。
   * 表头 = 标签并集，按第一次出现的顺序排列，保证同一页面多次采集顺序一致。
   */
  function buildRows(pairsList) {
    const order = [];
    const seen = Object.create(null);
    for (const pairs of pairsList) {
      for (const p of pairs || []) {
        if (!seen[p.label]) {
          seen[p.label] = true;
          order.push(p.label);
        }
      }
    }
    if (!order.length) return null;
    const rows = [order.slice()];
    for (const pairs of pairsList) {
      const map = Object.create(null);
      for (const p of pairs || []) if (!map[p.label]) map[p.label] = p.value;
      rows.push(order.map((k) => (map[k] === undefined ? "" : map[k])));
    }
    return rows;
  }

  /** 标签是否过于集中（全是"编辑/删除"这类操作词，说明是操作栏不是卡片） */
  const OPERATION_WORDS = /^(编辑|删除|查看|详情|复制|导出|打印|更多|操作|修改|下载|分享|收藏)$/;
  function looksLikeOperationBar(pairsList) {
    const labels = new Set();
    for (const ps of pairsList) for (const p of ps || []) labels.add(p.label);
    if (!labels.size) return true;
    let op = 0;
    for (const l of labels) if (OPERATION_WORDS.test(l)) op++;
    return op / labels.size >= 0.5;
  }

  /**
   * 判断一组合格与否。抽成纯函数是为了能脱离浏览器测。
   * @param {Array<Array<{label,value}>>} pairsList
   */
  function scorePairs(pairsList) {
    const list = (pairsList || []).filter((p) => p && p.length);
    if (list.length < MIN_CARDS) return { ok: false, reason: "卡片不足 3 张" };
    const withEnough = list.filter((p) => p.length >= MIN_PAIRS);
    if (withEnough.length / list.length < 0.6) return { ok: false, reason: "多数卡片没有成对的标签和值" };
    if (looksLikeOperationBar(list)) return { ok: false, reason: "像是操作按钮组" };

    const labels = new Set();
    let pairs = 0;
    for (const ps of list) {
      pairs += ps.length;
      for (const p of ps) labels.add(p.label);
    }
    const avg = pairs / list.length;
    // 所有卡片字段完全一样 → 更像重复的菜单项
    if (labels.size < 2) return { ok: false, reason: "所有卡片字段相同" };

    let conf = 0.62;
    if (avg >= 3) conf += 0.08;
    if (labels.size >= 4) conf += 0.06;
    if (list.length >= 5) conf += 0.04;
    return { ok: true, conf: Math.min(0.85, conf), labels: labels.size, avgPairs: avg, cards: list.length };
  }

  // -------------------------------------------------------------- DOM 适配
  /** 一张卡片里的所有「标签 → 值」对 */
  function pairsOfCard(el) {
    const out = [];
    const seenLabel = Object.create(null);
    const add = (label, value) => {
      const l = U.clean(label);
      const v = U.clean(value);
      if (!l || !v) return;
      if (seenLabel[l]) return;              // 同名字段只取第一次出现
      seenLabel[l] = true;
      out.push({ label: l, value: v });
    };

    // 1) 定义列表最可靠
    const dls = el.querySelectorAll("dl");
    for (const dl of dls) {
      const dts = dl.querySelectorAll("dt");
      const dds = dl.querySelectorAll("dd");
      if (dts.length && dts.length === dds.length) {
        for (let i = 0; i < dts.length; i++) add(U.text(dts[i], 60), U.text(dds[i], 200));
      }
    }

    // 2) 叶子元素里带冒号的文本
    const leaves = el.querySelectorAll("span, div, p, li, label, td, strong, em, b, font");
    for (const leaf of leaves) {
      if (leaf.children && leaf.children.length) continue;
      const p = splitPair(U.text(leaf, 120));
      if (p) add(p.label, p.value);
    }

    // 3) 两格一对的结构：<div><span>标签</span><span>值</span></div>
    if (out.length < MIN_PAIRS) {
      const nodes = el.querySelectorAll("div, li, tr, p");
      for (const n of nodes) {
        const kids = Array.from(n.children || []);
        if (kids.length !== 2) continue;
        if (kids[0].children.length || kids[1].children.length) continue;
        const a = U.text(kids[0], 60);
        const b = U.text(kids[1], 200);
        if (U.looksLikeLabel(a) && U.looksLikeValue(b) && a !== b) add(a, b);
      }
    }

    // 4) 奇数个格子交替排列：标签 值 标签 值
    if (out.length < MIN_PAIRS) {
      const nodes = el.querySelectorAll("div, p, li");
      for (const n of nodes) {
        const kids = Array.from(n.children || []);
        if (kids.length < 4 || kids.length % 2 !== 0) continue;
        const texts = kids.map((k) => U.text(k, 120));
        const okEven = texts.every((t, i) => (i % 2 === 0 ? U.looksLikeLabel(t) : U.looksLikeValue(t)));
        if (!okEven) continue;
        for (let i = 0; i < texts.length; i += 2) add(texts[i], texts[i + 1]);
      }
    }

    return out;
  }

  function signatureOf(el) {
    const cls = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean).slice(0, 2).join(".") : "";
    return `${el.tagName}|${cls}|${(el.children || []).length}`;
  }

  /**
   * 页面上所有卡片区。
   * @returns {Array<{detector, el, rows, conf, region, cardCount, labels}>}
   */
  function detect(root) {
    const scope = root || (global.document || null);
    if (!scope || !scope.querySelectorAll) return [];
    const blocks = [];
    const pool = scope.querySelectorAll("div, section, ul, ol, article, li, tbody");
    const limit = Math.min(pool.length, 4000);

    for (let i = 0; i < limit; i++) {
      const el = pool[i];
      const kids = Array.from(el.children || []);
      if (kids.length < MIN_CARDS) continue;
      // 导航、页眉页脚、表单里也会有"重复的兄弟"，但那不是卡片
      if (el.closest && el.closest("nav, header, footer, aside, form, select")) continue;
      if (el.querySelectorAll && el.querySelectorAll("input, select, textarea").length >= 3) continue;

      // 只保留同名兄弟，顺带把"表头行"这类异类剔掉
      const sig = signatureOf(kids[0]);
      const same = kids.filter((k) => signatureOf(k) === sig);
      if (same.length < MIN_CARDS) continue;
      if (same.length < Math.floor(kids.length * 0.6)) continue;
      if (same.length > MAX_CARDS) continue;

      // 卡片内部一般不该再套表格，套了说明这里其实是表格容器
      let hasTable = false;
      for (const k of same) {
        if (k.tagName === "TR" || (k.querySelector && k.querySelector("table"))) {
          hasTable = true;
          break;
        }
      }
      if (hasTable) continue;

      const pairsList = [];
      for (const k of same) {
        if (!U.hasBox(k)) continue;
        const pairs = pairsOfCard(k);
        if (pairs.length) pairsList.push(pairs);
      }
      const verdict = scorePairs(pairsList);
      if (!verdict.ok) continue;

      const rows = buildRows(pairsList);
      if (!rows || rows.length < MIN_CARDS + 1) continue;

      blocks.push({
        detector: "card",
        el,
        rows,
        // rows[0] 是探测器自己拼的标签行，下游不要再猜表头
        hasHeader: true,
        conf: verdict.conf,
        region: U.regionName(el) || "卡片区",
        cardCount: verdict.cards,
        labels: verdict.labels,
      });
    }

    // 同一片区域可能被父容器和子容器各命中一次，只留最外层那个
    return dropNested(blocks);
  }

  /** 去掉被别的块包含的块（同一个列表从父、子两处被抓到） */
  function dropNested(blocks) {
    const kept = [];
    for (const b of blocks) {
      const covered = kept.some((k) => {
        try {
          return k.el === b.el || (k.el.contains && k.el.contains(b.el));
        } catch (_) {
          return false;
        }
      });
      if (!covered) kept.push(b);
    }
    // 反过来：先把最外层的挑出来
    const outer = [];
    for (const b of kept) {
      const hasChild = kept.some((k) => k !== b && b.el.contains && b.el.contains(k.el));
      if (!hasChild) outer.push(b);
    }
    return outer.length ? outer : kept;
  }

  GD.extractCard = {
    splitPair,
    buildRows,
    scorePairs,
    pairsOfCard,
    detect,
    MIN_CARDS,
    MIN_PAIRS,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.extractCard;
})(typeof globalThis !== "undefined" ? globalThis : this);
