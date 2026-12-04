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

  /**
   * 名称去掉单位后是否同一个名字。
   *
   * 「扣非净利润(元)」和「扣非净利润(万元)」——网页和台账把同一项写成了不同的单位后缀，
   * 名字就是匹配键，于是对不上，最后报成"一条多了、一条少了"。
   * 这里只认"去掉括号/单位后完全相同"，不做模糊相似：
   * 「营业总收入」和「营业收入」差一个字也是两回事，不能并。
   */
  const UNIT_BRACKET = /[（(][^（()）]{0,10}[)）]/g;
  const UNIT_WORD = /(元|万元|亿元|千元|%|％|万|亿|手|股|人|次|天|条|个)$/;

  function baseName(v) {
    let s = text(v).replace(/\s+/g, "").replace(UNIT_BRACKET, "");
    for (let i = 0; i < 2; i++) s = s.replace(UNIT_WORD, "");
    return s.toUpperCase();
  }

  function keyNameClose(a, b) {
    const x = baseName(a);
    const y = baseName(b);
    return Boolean(x) && x === y;
  }

  /** 参与比对的行内至少有这么多格有值，才敢只凭"内容全同"认定是同一条 */
  function filledPairs(s, l, cmpPairs) {
    let n = 0;
    for (const p of cmpPairs) {
      if (cellOf(s, p.sysCi) || cellOf(l, p.ledCi)) n++;
    }
    return n;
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
      // 名字不同、内容一字不差：同一项换了个写法。单独一列出来，
      // 否则用户看到的是"一条多了 + 一条少了"两条假差异，还得自己找原因。
      renamed: [],
      stats: {
        sysCount: sysList.length,
        ledgerCount: ledList.length,
        matched: 0,
        dupGroups: 0,
        unmatchedSys: 0,
        unmatchedLed: 0,
        suspected: 0,
        renamed: 0,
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

    // ---- 名称对不上、但内容一字不差：认成同一条 ----
    // 同花顺那张表：网页「扣非净利润(元)」，台账「扣非净利润(万元)」，
    // 23 年数据全一样 —— 这不是漏录也不是多录，是台账把单位写错了。
    // 关键词就是这一列的名字，名字变了就整行对不上，所以只能靠内容反推。
    const freeLed = leftLed.filter((l) => !dupExtraLed.has(l) && !noKeyLed.has(l));
    if (keyPairs.length) {
      const kp = keyPairs[0];
      const usedLed = new Set();
      for (const s of leftSys) {
        if (dupExtraSys.has(s) || noKeySys.has(s)) continue;
        let best = null;
        for (const l of freeLed) {
          if (usedLed.has(l)) continue;
          if (!keyNameClose(cellOf(s, kp.sysCi), cellOf(l, kp.ledCi))) continue;
          const sc = contentScore(s, l, cmpPairs);
          // 必须"参与比对的每一格都一样"，而且至少有 2 格是有值的 ——
          // 否则两张几乎全空的表会被当成同一行。
          if (sc.total < 2 || sc.score < 0.999) continue;
          if (filledPairs(s, l, cmpPairs) < 2) continue;
          if (!best || sc.total > best.total) best = { ...sc, l };
        }
        if (!best) continue;
        usedLed.add(best.l);
        out.pairs.push({ sys: s, led: best.l, key: cellOf(s, kp.sysCi), how: "name", dup: false });
        out.renamed.push({
          sys: s,
          led: best.l,
          sysName: cellOf(s, kp.sysCi),
          ledName: cellOf(best.l, kp.ledCi),
          same: best.same,
          total: best.total,
        });
      }
      if (out.renamed.length) {
        const bySys = new Set(out.renamed.map((r) => r.sys));
        const byLed = new Set(out.renamed.map((r) => r.led));
        out.unmatchedSys = out.unmatchedSys.filter((x) => !bySys.has(x.record));
        out.unmatchedLed = out.unmatchedLed.filter((x) => !byLed.has(x.record));
      }

      // ---- 键写错了，但别的列能认出是同一条 ----
      // 豆瓣那份台账里，有的书名写成「（无书名，韩崔恩荣）」占位，有的错一个字
      // （「抄写员巴特比」/「抄写员巴托比」）。按书名永远配不上，于是一条
      // "书名填错了"会变成"一条漏录 + 一条忘删"——用户最烦的就是这个。
      //
      // 退一步：拿别的列（作者、出版社…）单独或两两组合再配一次。
      // 只有"两边都恰好剩一条"时才敢认：同一作者名下两本书那种情况必须放弃，
      // 认错比不认更糟 —— 那会把两条真差异同时藏起来。
      const takenSys = new Set(out.renamed.map((r) => r.sys));
      const takenLed = new Set(out.renamed.map((r) => r.led));
      const poolSys = leftSys.filter((s) => !dupExtraSys.has(s) && !noKeySys.has(s) && !takenSys.has(s));
      const poolLed = leftLed.filter((l) => !dupExtraLed.has(l) && !noKeyLed.has(l) && !takenLed.has(l));

      if (poolSys.length && poolLed.length) {
        const secCols = cmpPairs.filter((p) => p.sysCi !== kp.sysCi && p.ledCi !== kp.ledCi).slice(0, 6);
        const combos = [];
        for (const c of secCols) combos.push([c]);
        for (let a = 0; a < Math.min(secCols.length, 3); a++) {
          for (let b = a + 1; b < Math.min(secCols.length, 3); b++) combos.push([secCols[a], secCols[b]]);
        }

        const usedL = new Set();
        for (const combo of combos) {
          const keyOf = (rec, side) => {
            // 用和 compare 同一套归一：否则「[韩] 崔恩荣」和「[韩]崔恩荣」
            // 差一个空格就配不上，这一级等于白做。
            const parts = combo.map((p) =>
              text(rules.normValue(cellOf(rec, side === "sys" ? p.sysCi : p.ledCi), p.type))
            );
            // 空值不参与：一列全空时组合键会退化成"空串对空串"，那样谁都能配上
            if (parts.some((v) => !v)) return "";
            return parts.join("\u001f");
          };
          const sysMap = new Map();
          const ledMap = new Map();
          for (const s of poolSys) {
            if (takenSys.has(s)) continue;
            const k = keyOf(s, "sys");
            if (!k) continue;
            if (sysMap.has(k)) sysMap.set(k, null); // 重复 → 这条列不能当键
            else sysMap.set(k, s);
          }
          for (const l of poolLed) {
            if (takenLed.has(l) || usedL.has(l)) continue;
            const k = keyOf(l, "led");
            if (!k) continue;
            if (ledMap.has(k)) ledMap.set(k, null);
            else ledMap.set(k, l);
          }
          for (const [k, s] of sysMap) {
            if (!s) continue;
            const l = ledMap.get(k);
            if (!l) continue;
            // 只凭一列相同就配对太松：豆瓣里「评分 8.1」能让《777》配到《圣母》。
            // 所以还要求"一半以上的列也对得上"，这是同一本书的底线。
            const sc = contentScore(s, l, cmpPairs);
            // 默认关闭。编号是身份，不能因为其他列相似就把漏录/忘删消费掉。
            // 只有调用方显式要求对比实验时才允许这条旧路径。
            if (!input.allowSecondaryAuto) continue;
            if (sc.same < 2 || sc.score < 0.5) continue;
            takenSys.add(s);
            takenLed.add(l);
            usedL.add(l);
            out.pairs.push({ sys: s, led: l, key: cellOf(s, kp.sysCi), how: "secondary", dup: false });
            out.renamed.push({
              sys: s,
              led: l,
              sysName: cellOf(s, kp.sysCi),
              ledName: cellOf(l, kp.ledCi),
              same: sc.same,
              total: sc.total,
              by: combo.map((c) => c.sysName || c.ledName || "").join(" + "),
              how: "secondary",
            });
          }
        }
        const bySys2 = new Set(out.renamed.map((r) => r.sys));
        const byLed2 = new Set(out.renamed.map((r) => r.led));
        out.unmatchedSys = out.unmatchedSys.filter((x) => !bySys2.has(x.record));
        out.unmatchedLed = out.unmatchedLed.filter((x) => !byLed2.has(x.record));
      }
    }

    // ---- 疑似：只提示，不配 ----
    // 判据：至少两列内容一致，或内容一致率 >= 0.6。
    // 只有一列像不算 —— 一个乡镇里重名的承办人太多了。
    for (const s of leftSys) {
      if (dupExtraSys.has(s) || noKeySys.has(s)) continue;
      if (out.renamed.some((r) => r.sys === s)) continue;
      let best = null;
      for (const l of freeLed) {
        // 已经被"名称对不上"那一轮认领的台账行，不能再当疑似对象
        if (out.renamed.some((r) => r.led === l)) continue;
        const sc = contentScore(s, l, cmpPairs);
        // 两个条件要同时满足：至少两列内容一致 **而且** 一致率过 60%。
        // 只满足一个就提示的话，4 列的表里"两列碰巧一样"太容易发生，
        // 豆瓣一次就能刷出十几条"这和某行有点像"，全是噪声。
        const keySim = GD.norm.idSimilarity(
          cellOf(s, keyPairs[0].sysCi),
          cellOf(l, keyPairs[0].ledCi)
        );
        // 编号只差一点、且至少一格内容相同，可以提示"可能就是它"，
        // 但仍留在疑似区，绝不自动配成同一条。
        const nearKey = keySim >= 0.8 && sc.same >= 1;
        if (!nearKey && (sc.same < 2 || sc.score < 0.6)) continue;
        if (!best || sc.score > best.score || (sc.score === best.score && sc.same > best.same)) {
          best = { ...sc, l, keySim };
        }
      }
      if (best) {
        out.suspects.push({
          sys: s,
          led: best.l,
          score: best.score,
          same: best.same,
          total: best.total,
          keySim: best.keySim,
        });
      }
    }

    out.stats.matched = out.pairs.length;
    out.stats.dupGroups = out.duplicates.length;
    out.stats.unmatchedSys = out.unmatchedSys.length;
    out.stats.unmatchedLed = out.unmatchedLed.length;
    out.stats.suspected = out.suspects.length;
    out.stats.renamed = out.renamed.length;
    return out;
  }

  /**
   * 按整行内容配对 —— 用在两边都没有唯一编号的表上（接口文档、字段说明表）。
   *
   * 为什么不能退回"按行号对"：这类表的行顺序随版本变，按行号一定全错。
   * 也不能让用户硬指一列当编号：「属性」在这张表里重复出现十几次。
   *
   * 做法：
   *   1. 整行内容完全一致 → 同一条。重复出现多次的内容只算一条
   *      （同一份文档里 "name / 渲染器名称" 出现 12 次，那是 12 个父节点下的同名行，
   *       两边都是 12 次，逐条比只会刷出几百条噪声，没有任何信息量）。
   *   2. 剩下的行里，找唯一的"最像的那一条"配对，交回给差异层比字段 ——
   *      这样"某一格写错了"才会被指出来，而不是报成一漏一多。
   */
  function runContent(input) {
    const sysList = (input.system || []).filter(Boolean);
    const ledList = (input.ledger || []).filter(Boolean);
    const cmpPairs = (input.comparePairs || []).filter((p) => p && p.sysCi != null && p.ledCi != null);

    const out = {
      pairs: [],
      duplicates: [],
      unmatchedSys: [],
      unmatchedLed: [],
      suspects: [],
      renamed: [],
      stats: {
        sysCount: sysList.length,
        ledgerCount: ledList.length,
        matched: 0,
        dupGroups: 0,
        unmatchedSys: 0,
        unmatchedLed: 0,
        suspected: 0,
        sysUnique: 0,
        ledUnique: 0,
        renamed: 0,
      },
    };
    if (!cmpPairs.length) {
      out.noKey = true;
      out.unmatchedSys = sysList.map((r) => ({ record: r, reason: "没有可比对的列" }));
      out.unmatchedLed = ledList.map((r) => ({ record: r, reason: "没有可比对的列" }));
      out.stats.unmatchedSys = out.unmatchedSys.length;
      out.stats.unmatchedLed = out.unmatchedLed.length;
      return out;
    }

    const contentKey = (rec, side) =>
      cmpPairs.map((p) => cellOf(rec, side === "sys" ? p.sysCi : p.ledCi)).join("\u001f");

    const group = (list, side) => {
      const m = new Map();
      for (const r of list) {
        const k = contentKey(r, side);
        if (!m.has(k)) m.set(k, { rec: r, n: 0 });
        m.get(k).n++;
      }
      return m;
    };

    const sysMap = group(sysList, "sys");
    const ledMap = group(ledList, "led");
    out.stats.sysUnique = sysMap.size;
    out.stats.ledUnique = ledMap.size;

    const usedLedKeys = new Set();
    const leftSys = [];
    for (const [k, s] of sysMap) {
      const l = ledMap.get(k);
      if (l) {
        usedLedKeys.add(k);
        // 同一内容出现多次在文档表里是常态（"name / 渲染器名称" 在十几个父节点下都有），
        // 它不是"同一张单被录了两遍"，所以不标重复，否则面板上会刷出一屏"重复"。
        out.pairs.push({ sys: s.rec, led: l.rec, key: k, how: "content", dup: false });
      } else {
        leftSys.push(s.rec);
      }
    }
    const leftLed = [];
    for (const [k, l] of ledMap) {
      if (!usedLedKeys.has(k)) leftLed.push(l.rec);
    }

    // ---- 剩下的：找最像的那一条，配对后交给字段比对 ----
    const freeLed = leftLed.slice();
    const anchor = cmpPairs[0];
    for (const s of leftSys) {
      let best = null;
      for (const l of freeLed) {
        const sc = contentScore(s, l, cmpPairs);
        // 两个条件要同时满足：至少两列内容一致 **而且** 一致率过 60%。
        // 只满足一个就提示的话，4 列的表里"两列碰巧一样"太容易发生，
        // 豆瓣一次就能刷出十几条"这和某行有点像"，全是噪声。
        if (sc.same < 2 || sc.score < 0.6) continue;
        const sameAnchor =
          rules.compare(cellOf(s, anchor.sysCi), cellOf(l, anchor.ledCi), anchor.type).equal;
        if (!sameAnchor && sc.score < 0.75) continue;
        if (!best || sc.score > best.score || (sc.score === best.score && sc.same > best.same)) {
          best = { ...sc, l };
        }
      }
      if (best) {
        out.pairs.push({ sys: s, led: best.l, key: contentKey(s, "sys"), how: "similar", dup: false });
        freeLed.splice(freeLed.indexOf(best.l), 1);
        // 只有"没完全对上"的才进疑似区；6/6 一致却进疑似，会让面板上多出一堆
        // "有 6/6 项一致但无法确认"的噪声，其实已经配上了。
        if (best.score < 0.999) {
          out.suspects.push({ sys: s, led: best.l, score: best.score, same: best.same, total: best.total });
        }
      } else {
        out.unmatchedSys.push({ record: s, reason: "台账里没有这一行的内容" });
      }
    }
    for (const l of freeLed) {
      out.unmatchedLed.push({ record: l, reason: "页面上没有这一行的内容" });
    }

    out.stats.matched = out.pairs.length;
    out.stats.unmatchedSys = out.unmatchedSys.length;
    out.stats.unmatchedLed = out.unmatchedLed.length;
    out.stats.suspected = out.suspects.length;
    return out;
  }

  GD.match = { run, runContent, contentScore };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.match;
})(typeof globalThis !== "undefined" ? globalThis : this);
