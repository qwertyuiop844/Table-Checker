/**
 * engine.js —— S5 的核对入口
 *
 * 把四块拼起来：
 *   workbook（工作表 → 列与行）
 *   mapping （网页字段 ↔ 台账列，哪些比、哪几列当匹配键）
 *   match   （谁和谁是同一条）
 *   diff    （差在哪、属于哪一类、要不要人看）
 *
 * 单独一层的原因：主流程只该看见"给我一批记录和一份台账，还我一堆差异"，
 * 不该关心里面换了几个算法。以后接 AI 辅助判断语义，也只换这一层。
 *
 * 注意：这里**不调用任何模型**。状态同义（办理中=处理中）是写死的业务规则，
 * 不是 AI 猜的。想让 AI 参与，只能在 diff 之后做"这条差异更像误报还是真错"的
 * 提示，不能改原始值 —— 原始值一旦被改，用户就没法复核了。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const nameKey = (s) => GD.columns.normHeader(String(s == null ? "" : s));

  /**
   * 采集记录 → 按页面列顺序对齐的 cells。
   *
   * 预览记录里的字段是"这一条有哪些字段"，顺序不一定和表头一致
   * （卡片记录、手工补录、翻页后列变多都会打乱）。核对按列号取值，
   * 所以必须先按列名对齐一次；对不上的字段留空，不硬塞到别的列里。
   */
  function prepareSystem(records, sysCols) {
    const byName = new Map();
    for (const c of sysCols || []) {
      const k = nameKey(c.name);
      if (k && !byName.has(k)) byName.set(k, c.ci);
    }
    return (records || []).map((r) => {
      const cells = new Array((sysCols || []).length).fill("");
      const observed = new Array((sysCols || []).length).fill(false);
      const srcObserved = Array.isArray(r.observed) ? r.observed : [];
      if (Array.isArray(r.cells) && r.cells.length) {
        for (let i = 0; i < Math.min(r.cells.length, cells.length); i++) {
          cells[i] = String(r.cells[i] == null ? "" : r.cells[i]);
          observed[i] = srcObserved.length ? srcObserved[i] !== false : true;
        }
      }
      for (const f of r.fields || []) {
        const ci = byName.get(nameKey(f.k));
        if (ci == null) continue;
        cells[ci] = String(f.v == null ? "" : f.v);
        observed[ci] = f.observed !== false;
      }
      return Object.assign({}, r, { cells, observed });
    });
  }

  function pairOf(f) {
    return {
      sysCi: f.sysCi,
      ledCi: f.ledCi,
      sysName: f.sysName,
      ledName: f.ledName,
      role: f.role || null,
      type: GD.diff.pickType(f.sysType, f.ledType),
    };
  }

  /**
   * @param {object} input
   *   records   预览里确认过的记录
   *   sysCols   页面列（state.sysMeta）
   *   ledModel  workbook.modelSheet 的结果
   *   mapping   字段映射
   *   opts      {deferMissing, ledgerPath, statusEquivalence}
   */
  function run(input) {
    const t0 = Date.now();
    const o = input.opts || {};
    const sysCols = input.sysCols || [];
    const ledModel = input.ledModel;
    const mapping = input.mapping;
    const warnings = [];

    if (!ledModel) throw new Error("没有台账工作表");
    if (!mapping) throw new Error("没有字段映射");

    const v = GD.mapping.validate(mapping, ledModel);
    warnings.push.apply(warnings, v.warnings);
    if (v.errors.length) {
      const err = new Error(v.errors[0]);
      err.mappingErrors = v.errors;
      throw err;
    }

    const system = prepareSystem(input.records, sysCols);
    const ledger = (ledModel.records || []).map((r) => Object.assign({}, r, { sheet: ledModel.name }));

    const keyFields = GD.mapping.keyFields(mapping);
    const cmpFields = GD.mapping.compareFields(mapping);
    const keyPairs = keyFields.map(pairOf);
    const comparePairs = cmpFields.map(pairOf);

    const mt = mapping.keyMode === "content" || !keyPairs.length
      ? GD.match.runContent({
          system,
          ledger,
          comparePairs,
        })
      : GD.match.run({
          system,
          ledger,
          keyPairs,
          comparePairs,
        });

    const built = GD.diff.build({
      match: mt,
      compare: comparePairs,
      // 差异标题要用匹配键那一列（编号）来认人，不能用第一个内容列
      keyPairs,
      opts: { statusEquivalence: o.statusEquivalence },
    });

    const derived = GD.formula
      ? GD.formula.checkRules(ledger, ledModel, mapping.rules || [])
      : { diffs: [], warnings: [], checks: 0 };
    let diffs = built.diffs.concat(derived.diffs);
    for (const w of derived.warnings || []) {
      if (warnings.indexOf(w) < 0) warnings.push(w);
    }
    let pending = 0;
    if (o.deferMissing) {
      const kept = diffs.filter((d) => d.type !== GD.diff.TYPE.EXTRA);
      pending = diffs.length - kept.length;
      if (pending) {
        warnings.push(
          `台账里还有 ${pending} 条没在已看过的页面里出现。系统如果还有下一页，先翻页；` +
            `翻完点「翻完了，去确认」，这时才判「忘删」`
        );
      }
      diffs = kept;
    }

    const count = (t) => diffs.filter((d) => d.type === t).length;
    const stats = Object.assign({}, built.stats, {
      // 这次真正比了几列。0 表示"只把行对上了，一格内容都没比"——
      // 界面上不能把它说成"全部对上"，那是把没做的事说成做过了。
      compareColumns: comparePairs.length,
      fieldError: count(GD.diff.TYPE.FIELD),
      missingInLedger: count(GD.diff.TYPE.MISSING),
      extraInLedger: count(GD.diff.TYPE.EXTRA),
      duplicate: count(GD.diff.TYPE.DUPLICATE),
      unmatched: count(GD.diff.TYPE.UNMATCHED),
      unread: count(GD.diff.TYPE.UNREAD),
      derivedError: count(GD.diff.TYPE.DERIVED),
      // 数值一致、只差显示写法（18.50% / 18.5）：单独计数，不算错
      formatOnly: (built.stats && built.stats.formatOnly) || 0,
      needReview: diffs.filter((d) => d.needReview).length,
      // 老界面沿用这几个名字
      missingInSystem: count(GD.diff.TYPE.EXTRA),
      pendingMissingInSystem: pending,
      fieldMismatch: count(GD.diff.TYPE.FIELD),
      ambiguous: count(GD.diff.TYPE.UNMATCHED) + count(GD.diff.TYPE.DUPLICATE),
      elapsedMs: Date.now() - t0,
    });

    if (stats.unmatched) {
      warnings.push(`${stats.unmatched} 条记录有疑似对象但无法确认，已单独列出，请人工判断`);
    }
    if (stats.needReview) {
      warnings.push(`${stats.needReview} 条差异需要人工复核（可能只是写法不同）`);
    }
    if (stats.unread) {
      warnings.push(`${stats.unread} 格没有可靠识别，已单列为「识别不完整」，没有当作空值判错`);
    }
    if (derived.checks) {
      warnings.push(`已按 ${(mapping.rules || []).filter((r) => r.action === "derived" && r.enabled !== false).length} 条派生公式校验 ${derived.checks} 行`);
    }
    if (!system.length) {
      warnings.push("没有可核对的网页记录——先在预览里确认采集结果");
    }
    if (system.length && !comparePairs.length) {
      // 最容易被误读成"没问题"的一种情况：行都对上了，但没有任何一列参与比对。
      warnings.push(
        `这次没有比任何内容列：只按匹配键把 ${system.length} 条行对上，单元格一个都没比。` +
          `点「比对」那行的「调整」，把网页列和台账列配起来`
      );
    }
    if (!ledger.length) {
      warnings.push(`台账「${ledModel.name}」里没读到数据行`);
    }
    for (const w of ledModel.warnings || []) {
      if (warnings.indexOf(w) < 0) warnings.push(w);
    }

    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");

    return {
      engine: "s5",
      diffs,
      stats,
      matched: mt.pairs,
      unmatched: mt.unmatchedSys.map((x) => x.record),
      suspects: mt.suspects,
      duplicates: mt.duplicates,
      mapping,
      ledgerModel: ledModel,
      ledgerPath: o.ledgerPath || "",
      ledgerSheet: ledModel.name,
      systemHeaders: sysCols.map((c) => ({ ci: c.ci, name: c.name })),
      ledgerHeaders: (ledModel.columns || []).map((c) => ({ ci: c.ci, name: c.name, hidden: c.hidden })),
      systemOrders: system,
      ledgerOrders: ledger,
      generatedAt:
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
      warnings,
    };
  }

  GD.engine = { run, prepareSystem };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.engine;
})(typeof globalThis !== "undefined" ? globalThis : this);
