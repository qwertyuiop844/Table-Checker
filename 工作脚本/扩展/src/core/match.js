/**
 * match.js —— 把网页上的记录和台账里的行对上
 *
 * 只做一件事：**谁和谁是同一条**。对上之后比什么、怎么报，是 diff.js 的事。
 *
 * 三条硬规则：
 *   1. 先按唯一编号匹配；没有唯一编号就用多列联合（用户在映射里指定）。
 *   2. 绝不按行号匹配。两边的标题行数、排序、筛选条件都不一样，
 *      按行号对出来的差异全是假的 —— 而且看起来特别像真的。
 *   3. 拿不准就不配。宁可报"Excel 漏录 + Excel 多录"两条，
 *      也不要把 A 单配到 B 单上：那会把"漏录"和"忘删"同时藏起来，
 *      正好是用户最在意的两类问题。
 *
 * "拿不准"的记录不会消失：它们进 suspects，界面上写清楚
 * "第 37 行可能就是它（三项里两项一样），先看是否录错号"。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const rules = GD.rules;

  const text = (v) => String(v == null ? "" : v).trim();

  function cellOf(rec, ci) {
    if (!rec || !rec.cells || ci == null || ci < 0 || ci >= rec.cells.length) return "";
    return text(rec.cells[ci]);
  }

  /** 两边几项内容一样：重复组内部配对、判断"疑似"都用它 */
  function contentScore(sys, led, comparePairs) {
    let same = 0;
    let total = 0;
    for (const p of comparePairs || []) {
      total++;
      const r = rules.compare(cellOf(sys, p.sysCi), cellOf(led, p.ledCi), p.type);
      if (r.equal) same++;
    }
    return { same, total, score: total ? same / total : 0 };
  }

  /**
   * @param {object} input
   *   system: [{cells, ...}]        cells 已按页面列顺序对齐
   *   ledger: [{cells, ...}]        cells 已按台账列顺序对齐
   *   keyPairs: [{sysCi, ledCi, type}]
   *   comparePairs: [{sysCi, ledCi, type}]
   */
  function run(input) {
    const sysList = (input.system || []).filter(Boolean);
    const ledList = (input.ledger || []).filter(Boolean);
    const keyPairs = (input.keyPairs || []).filter((p) => p && p.sysCi != null && p.ledCi != null);
    const cmpPairs = input.comparePairs || [];

    const out = {
      pairs: [],
      duplicates: [],
      unmatchedSys: [],
      unmatchedLed: [],
      suspects: [],
      stats: {
        sysCount: sysList.length,
        ledgerCount: ledList.length,
        matched: 0,
        dupGroups: 0,
        unmatchedSys: 0,
        unmatchedLed: 0,
        suspected: 0,
      },
    };

    if (!keyPairs.length) {
      out.unmatchedSys = sysList.map((r) => ({ record: r, reason: "没有指定匹配字段" }));
      out.unmatchedLed = ledList.map((r) => ({ record: r, reason: "没有指定匹配字段" }));
      out.stats.unmatchedSys = out.unmatchedSys.length;
      out.stats.unmatchedLed = out.unmatchedLed.length;
      out.noKey = true;
      return out;
    }

    const keyOf = (rec, side) => rules.makeKey(
      keyPairs.map((p) => cellOf(rec, side === "sys" ? p.sysCi : p.ledCi)),
      keyPairs.map((p) => p.type || "short")
    );

    const sysGroups = new Map();
    const ledGroups = new Map();
    const sysNoKey = [];
    const ledNoKey = [];

    for (const r of sysList) {
      const k = keyOf(r, "sys");
      if (k.empty || !k.key) { sysNoKey.push(r); continue; }
      if (!sysGroups.has(k.key)) sysGroups.set(k.key, []);
      sysGroups.get(k.key).push(r);
    }
    for (const r of ledList) {
      const k = keyOf(r, "led");
      if (k.empty || !k.key) { ledNoKey.push(r); continue; }
      if (!ledGroups.has(k.key)) ledGroups.set(k.key, []);
      ledGroups.get(k.key).push(r);
    }

    const matchedSys = new Set();
    const matchedLed = new Set();

    for (const [key, sysGroup] of sysGroups) {
      const ledGroup = ledGroups.get(key);
      if (!ledGroup || !ledGroup.length) continue;

      if (sysGroup.length === 1 && ledGroup.length === 1) {
        out.pairs.push({ sys: sysGroup[0], led: ledGroup[0], key, how: "key", dup: false });
        matchedSys.add(sysGroup[0]);
        matchedLed.add(ledGroup[0]);
        continue;
      }

      // ---- 重复组：同一编号出现多次 ----
      // 组内按内容相似度贪心配对（不是按行序）。配上的照常比字段，
      // 多出来的记为"重复记录"，而不是"漏录/多录"——否则一件事报两遍。
      const cands = [];
      for (const s of sysGroup) {
        for (const l of ledGroup) {
          const sc = contentScore(s, l, cmpPairs);
          cands.push({ s, l, ...sc });
        }
      }
      cands.sort((a, b) => b.score - a.score || b.same - a.same);
      const usedS = new Set();
      const usedL = new Set();
      const groupPairs = [];
      for (const c of cands) {
        if (usedS.has(c.s) || usedL.has(c.l)) continue;
        usedS.add(c.s);
        usedL.add(c.l);
        groupPairs.push(c);
        out.pairs.push({ sys: c.s, led: c.l, key, how: "key", dup: true, score: c.score });
        matchedSys.add(c.s);
        matchedLed.add(c.l);
      }
      out.duplicates.push({
        key,
        sysCount: sysGroup.length,
        ledCount: ledGroup.length,
        extraSys: sysGroup.filter((s) => !usedS.has(s)),
        extraLed: ledGroup.filter((l) => !usedL.has(l)),
        pairs: groupPairs,
        identical: groupPairs.length > 0 && groupPairs.every((p) => p.score === 1),
      });
    }

    // ---- 剩余 ----
    const leftSys = sysList.filter((s) => !matchedSys.has(s));
    const leftLed = ledList.filter((l) => !matchedLed.has(l));
    const dupExtraSys = new Set();
    const dupExtraLed = new Set();
    for (const g of out.duplicates) {
      for (const s of g.extraSys) dupExtraSys.add(s);
      for (const l of g.extraLed) dupExtraLed.add(l);
    }

    for (const s of sysNoKey) out.unmatchedSys.push({ record: s, reason: "匹配字段是空的" });
    for (const l of ledNoKey) out.unmatchedLed.push({ record: l, reason: "匹配字段是空的" });

    const noKeySys = new Set(sysNoKey);
    const noKeyLed = new Set(ledNoKey);
    for (const s of leftSys) {
      if (dupExtraSys.has(s) || noKeySys.has(s)) continue;
      out.unmatchedSys.push({ record: s, reason: "台账里没有这个编号" });
    }
    for (const l of leftLed) {
      if (dupExtraLed.has(l) || noKeyLed.has(l)) continue;
      out.unmatchedLed.push({ record: l, reason: "页面上没有这个编号" });
    }

    // ---- 疑似：只提示，不配 ----
    // 判据：至少两列内容一致，或内容一致率 >= 0.6。
    // 只有一列像不算 —— 一个乡镇里重名的承办人太多了。
    const freeLed = leftLed.filter((l) => !dupExtraLed.has(l) && !noKeyLed.has(l));
    for (const s of leftSys) {
      if (dupExtraSys.has(s) || noKeySys.has(s)) continue;
      let best = null;
      for (const l of freeLed) {
        const sc = contentScore(s, l, cmpPairs);
        if (sc.same < 2 && sc.score < 0.6) continue;
        if (!best || sc.score > best.score || (sc.score === best.score && sc.same > best.same)) {
          best = { ...sc, l };
        }
      }
      if (best) {
        out.suspects.push({
          sys: s,
          led: best.l,
          score: best.score,
          same: best.same,
          total: best.total,
        });
      }
    }

    out.stats.matched = out.pairs.length;
    out.stats.dupGroups = out.duplicates.length;
    out.stats.unmatchedSys = out.unmatchedSys.length;
    out.stats.unmatchedLed = out.unmatchedLed.length;
    out.stats.suspected = out.suspects.length;
    return out;
  }

  GD.match = { run, contentScore };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.match;
})(typeof globalThis !== "undefined" ? globalThis : this);
