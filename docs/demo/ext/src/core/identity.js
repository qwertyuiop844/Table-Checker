/**
 * identity.js —— 一条记录"是谁"的判定
 *
 * 现有代码用内容判身份（session.js 的 compatible），后果很隐蔽：
 * 台账里真录了两条一模一样的单，网页上也是两条，但工具把它们合成一条，
 * 于是"重复录入"这一类永远报不出来。
 *
 * 这里把两件事彻底分开：
 *   身份 rid = 来源 + DOM 位置 + 逻辑页号 + 页内序号
 *              → 只用来判"这是不是同一次观察"
 *   内容 sig = 各字段归一化后的值
 *              → 只用来判"内容是否雷同"
 *
 * 于是：
 *   同一次观察被重扫  → rid 相同  → 覆盖原记录（但保留用户改过的值）
 *   内容相同但 rid 不同 → 标 dup     → 交给核对报「重复录入」
 *
 * 判定只看身份，不看内容。这是 S4 要换掉 session.addPage 判重逻辑的前提，
 * 本阶段先把能力建好并测通。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const text = (v) => String(v == null ? "" : v).trim();

  /** FNV-1a 32 位，够短够稳，不需要引入哈希库 */
  function hash(str) {
    const s = String(str == null ? "" : str);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }

  function rid(parts) {
    return "r" + hash((parts || []).join("\u0001"));
  }

  /**
   * 给一批记录填身份。
   *
   * 有编号的记录按编号认身份，没有编号的才退回"路径 + 页号 + 行号"。
   *
   * 为什么不能一律用位置：
   *   虚拟列表只渲染可视行，滚动半屏时行号又从 1 开始，
   *   于是新一屏第 1 行和上一屏第 1 行撞同一个身份，前面的记录被覆盖掉。
   *   实测 7 条只剩 3 条，核对时全被当成"忘删"。
   *   编号是页面自己给的稳定标识，用它认人就不会因为滚动而错位。
   *
   * 同一个编号在同一屏出现两次是合法的两条记录（同客户多笔），
   * 所以编号后面还带一个"本屏第几次出现"的序号。
   *
   * v2：组件给了行 id（vxe 的 rowid、antd 的 data-row-key 等）时优先用它。
   *   虚拟列表会把行号和内容一起搬走，只有行 id 是"这一行还是这一行"的凭据。
   *   没有行 id 时才退回编号 / 位置。
   */
  function assignRids(list, ctx) {
    ctx = ctx || {};
    const base = [ctx.source || "system", ctx.path || "", Number(ctx.page) || 1].join("\u0001");
    const used = new Set();
    const seenId = new Map();
    const seenAnchor = new Map();
    (list || []).forEach((r, i) => {
      if (!r) return;
      const anchor = (r.origin && String(r.origin.anchor == null ? "" : r.origin.anchor).trim()) || "";
      const rawId = (r.id && String(r.id.raw == null ? "" : r.id.raw).trim()) || "";
      let id;
      if (anchor) {
        const n = seenAnchor.get(anchor) || 0;
        seenAnchor.set(anchor, n + 1);
        id = rid([ctx.source || "system", "a", ctx.path || "", anchor, n]);
      } else if (rawId) {
        const n = seenId.get(rawId) || 0;
        seenId.set(rawId, n + 1);
        id = rid([ctx.source || "system", "id", rawId, n]);
      } else {
        const row = (r.origin && Number(r.origin.row)) || i + 1;
        id = rid([base, row, i]);
      }
      let salt = 0;
      while (used.has(id)) id = rid([base, i, rawId, ++salt]);
      used.add(id);
      r.rid = id;
    });
    return list;
  }

  /**
   * 逻辑页边界：三个信号投票，中两个才判"换页"。
   *
   * 为什么不用单一信号：
   *   只看分页文字 —— 滚动加载的页面根本没有分页文字；
   *   只看记录是否变化 —— 页面动态插入一行就会误判成翻页。
   * 两个同时成立才动手，宁可少判（少判的后果是两条记录留在同一页，不影响核对）。
   */
  function pageBoundary(prev, next) {
    prev = prev || {};
    next = next || {};
    const reasons = [];

    const pgA = text(prev.pagination);
    const pgB = text(next.pagination);
    if (pgA && pgB && pgA !== pgB) reasons.push("分页文字变化");

    const a = new Set((prev.ids || []).map(String));
    const b = (next.ids || []).map(String);
    let overlap = 0;
    const seen = new Set();
    for (const id of b) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (a.has(id)) overlap++;
    }
    const replaceRate = seen.size ? 1 - overlap / seen.size : 0;

    if (b.length && a.size && !a.has(b[0])) reasons.push("首行记录换了");
    if (replaceRate > 0.5) reasons.push(`记录替换 ${Math.round(replaceRate * 100)}%`);

    return {
      isNew: reasons.length >= 2,
      score: reasons.length,
      replaceRate,
      reasons,
    };
  }

  function contentSig(r) {
    if (GD.record && GD.record.signature) return GD.record.signature(r);
    return ((r && r.fields) || []).map((f) => text(f.v)).join("\u001f");
  }

  /**
   * 同批之内：内容一模一样、但身份不同的记录，互相标记 dup。
   * 空行不算——空行本来就该被过滤掉，标 dup 只会制造噪音。
   */
  function markDuplicates(list) {
    const first = new Map();
    let marked = 0;
    for (const r of list || []) {
      if (!r || r.dup) continue;
      const sig = contentSig(r);
      if (!sig.replace(/\u001f/g, "")) continue;
      const hit = first.get(sig);
      if (!hit) {
        first.set(sig, r);
        continue;
      }
      if (hit.rid && r.rid && hit.rid === r.rid) continue; // 同一次观察，不是重复录入
      r.dup = hit.rid || null;
      marked++;
    }
    return marked;
  }

  GD.identity = {
    hash,
    rid,
    assignRids,
    pageBoundary,
    markDuplicates,
    contentSig,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.identity;
})(typeof globalThis !== "undefined" ? globalThis : this);
