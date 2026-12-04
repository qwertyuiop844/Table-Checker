/**
 * workbook.js —— 把一个工作簿变成"可以核对的一张表"
 *
 * xlsx.js 只管把格子读出来，这一层负责判断：
 *   · 哪张工作表才是数据表（多表是常态：封面、说明、汇总、真正的台账）
 *   · 表头在第几行（真实台账上面常有标题、统计周期）
 *   · 每一列是什么、能不能比（业务数据 / 人工备注 / 辅助信息）
 *   · 哪一列适合拿来对齐记录（唯一编号；没有就建议几列联合）
 *   · 哪些行不是数据（分段小标题、合计行、空行）
 *
 * 几条不肯让步的规则：
 *   1. 批注永远不是数据。它只挂在 cell 上作为证据，不产生、不覆盖任何值。
 *   2. 隐藏行照样算数据（多半只是被筛选掉了），隐藏列默认不参与核对。
 *   3. 合计行必须"关键词 + 非空格 ≤2"两个条件同时满足才跳过；
 *      只凭"合计"两个字就跳，会把客户名叫"合计商行"的记录删掉。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const nz = GD.norm;

  /** 列名里出现这些词，就是人工写的备注/说明，默认不参与核对 */
  const NOTE_WORDS = ["备注", "说明", "注", "经办说明", "人工备注", "备注说明", "附注"];
  /** 合计/小计这一类非数据行 */
  const TOTAL_WORDS = /^(合计|小计|总计|累计|共计|总额|合计：|小计：)/;

  function normHeaderName(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  }

  /**
   * 组合表头：两行表头时，用上面那行的合并分组补下面那行的空格子。
   *
   * 为什么不直接拼成「工单信息/工单编号」：列名要拿去跟页面列配对，
   * 也要显示给人看，多一层前缀只会让名字变长、配对变难。
   * 只有下面那格真的空着（合并分组盖了两列、只写了一个子标题）时才用组名。
   */
  function composeHeaderNames(rows, headerIndex, merges, width) {
    const head = rows[headerIndex] || [];
    const above = headerIndex > 0 ? rows[headerIndex - 1] || [] : [];
    const names = [];
    const used = new Map();

    // 上一行是不是"分组行"：非空格子都处在某个横向合并里
    const groupRow = new Map();
    if (above.some((c) => String(c || "").trim())) {
      const mergedCells = new Set();
      for (const m of merges || []) {
        if (m.r1 !== headerIndex - 1 || m.r2 !== headerIndex - 1) continue;
        for (let c = m.c1; c <= m.c2; c++) mergedCells.add(c);
      }
      for (let c = 0; c < above.length; c++) {
        if (!String(above[c] || "").trim()) continue;
        if (mergedCells.has(c)) groupRow.set(c, String(above[c]).trim());
      }
    }

    for (let c = 0; c < width; c++) {
      let name = normHeaderName(head[c]);
      if (!name) name = groupRow.get(c) || "";
      if (!name) continue;
      const n = (used.get(name) || 0) + 1;
      used.set(name, n);
      // 合并单元格展开后会出现同名（「备注」跨两列），加序号区分
      names[c] = n > 1 ? `${name}（${n}）` : name;
    }
    return names;
  }

  /** 这一列的"身份"：业务数据 / 人工备注 / 辅助信息 */
  function classifyColumn(col) {
    if (col.hidden) return "aux";
    if (!col.name) return "aux";
    const t = String(col.name);
    if (NOTE_WORDS.some((w) => t === w || t.indexOf(w) === 0 || t.indexOf(w) > 0 && t.length <= w.length + 2)) {
      return "note";
    }
    return "business";
  }

  /**
   * 把一张工作表建成模型。
   * @param {object} sheet xlsx.read 返回的 sheet
   * @param {object} opts {scanLimit}
   */
  function modelSheet(sheet, opts) {
    const o = opts || {};
    const rows = sheet.rows || [];
    const display = sheet.display || rows;
    const warnings = [];

    const head = GD.ledger.detectHeaderRow(rows, o.scanLimit || 12);
    const headerIndex = head.headerIndex;
    warnings.push.apply(warnings, head.warnings);

    let width = 0;
    for (const r of rows) if (r && r.length > width) width = r.length;
    const names = headerIndex >= 0
      ? composeHeaderNames(rows, headerIndex, sheet.merges || [], width)
      : [];

    const columns = [];
    for (let ci = 0; ci < width; ci++) {
      const name = names[ci] || "";
      const vals = [];
      let comments = 0;
      let formulas = 0;
      const commentSamples = [];
      const formulaSamples = [];
      for (let r = headerIndex + 1; r < rows.length; r++) {
        const row = rows[r] || [];
        if (!row.some((c) => String(c == null ? "" : c).trim())) continue;
        const v = String(row[ci] == null ? "" : row[ci]).trim();
        if (v) vals.push(v);
      }
      for (const key of Object.keys(sheet.comments || {})) {
        const m = key.match(/^([A-Z]+)(\d+)$/);
        if (!m) continue;
        if (Number(m[2]) - 1 <= headerIndex) continue;
        if (GD.ledger ? colOf(m[1]) === ci : false) {
          comments++;
          if (commentSamples.length < 3 && sheet.comments[key] && sheet.comments[key].text) {
            commentSamples.push(String(sheet.comments[key].text).slice(0, 160));
          }
        }
      }
      for (const [key, cell] of sheet.cells || []) {
        if (!cell || !cell.formula) continue;
        const [r, c] = key.split(",").map(Number);
        if (r <= headerIndex || c !== ci) continue;
        if (String(cell.value || "").trim()) {
          formulas++;
          if (formulaSamples.length < 3 && cell.formula) formulaSamples.push(String(cell.formula));
        }
      }

      const hidden = (sheet.hiddenCols || []).indexOf(ci) >= 0;
      const vals2 = vals.length > 800 ? vals.slice(0, 800) : vals;
      let type = GD.columns.inferType(vals2);
      // 编号列平均长度超过 12 就会被当成"长文本"。可它不是一段话，
      // 是每行一个的编码（GD20241126001），按文本规则模糊比较会放过录错一位的号。
      if (type === "long" && looksLikeCode(vals2)) type = "code";
      const col = {
        ci,
        name,
        hidden,
        commentCount: comments,
        formulaCount: formulas,
        commentSamples,
        formulaSamples,
        filled: vals.length,
        uniqueRate: vals.length ? new Set(vals.map((v) => GD.columns.normText(v))).size / vals.length : 0,
        samples: uniqSamples(vals, 8),
        type,
        role: GD.columns.roleOf(name),
        values: vals2,
      };
      col.kind = classifyColumn(col);
      columns.push(col);
    }

    // 表头有名字、下面却全空的列：多半是排版留白，不当业务列
    for (const c of columns) {
      if (c.kind === "business" && c.filled === 0) c.kind = "aux";
    }

    const missingHeader = columns.filter((c) => !c.name && c.filled > 0);
    if (missingHeader.length) {
      warnings.push(
        `有 ${missingHeader.length} 列（第 ${missingHeader.map((c) => c.ci + 1).slice(0, 3).join("、")} 列）没有列名但有数据，已按辅助信息处理，不参与核对`
      );
    }

    const model = {
      name: sheet.name,
      index: sheet.index,
      state: sheet.state || "visible",
      rows,
      display,
      cells: sheet.cells,
      merges: sheet.merges || [],
      hiddenRows: sheet.hiddenRows || [],
      hiddenCols: sheet.hiddenCols || [],
      comments: sheet.comments || {},
      headerIndex,
      headerRows: headerIndex > 0 ? [headerIndex - 1, headerIndex] : [headerIndex],
      columns,
      width,
      warnings,
      keyGuess: null,
      orderCount: 0,
    };

    // records 必须先算：suggestKey 在"没有唯一编号列"时会退到
    // 「两列拼起来够不够唯一」那一步，那里要按 records 实际去重，
    // 而这时 records 还没赋值就会崩（工单表因为有编号列提前 return，一直没暴露）。
    model.records = rowsToRecords(model);
    model.keyGuess = suggestKey(model);
    model.orderCount = model.records.length;

    // 表级提示
    for (const w of sheet.warnings || []) warnings.push(w);
    if ((sheet.merges || []).length) {
      warnings.push(`有 ${sheet.merges.length} 处合并单元格；纵向合并的值已按"每行都填"展开`);
    }
    const formulaCount = Array.from(sheet.cells ? sheet.cells.values() : [])
      .filter((c) => c && c.formula).length;
    if (formulaCount) {
      warnings.push(`有 ${formulaCount} 个公式单元格，按 Excel 保存时的计算结果比较（不重新计算）`);
    }
    const commentCount = Object.keys(sheet.comments || {}).length;
    if (commentCount) {
      warnings.push(`${commentCount} 个单元格带批注，批注只作为证据显示，不参与核对`);
    }
    if (headerIndex < 0) {
      warnings.push("这张表里没认出表头，换一张工作表或确认前 12 行内有列名行");
    }

    return model;
  }

  function colOf(letters) {
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }

  /** 一列值像不像"编码"：字母数字混排、没有空格、不太长 */
  function looksLikeCode(vals) {
    const v = (vals || []).filter((x) => String(x == null ? "" : x).trim());
    if (v.length < 2) return false;
    let ok = 0;
    let hasLetter = 0;
    let hasDigit = 0;
    for (const x of v) {
      const t = String(x).trim();
      if (t.length > 40) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9._\-\/()（）]*$/.test(t)) continue;
      ok++;
      if (/[A-Za-z]/.test(t)) hasLetter++;
      if (/\d/.test(t)) hasDigit++;
    }
    if (ok / v.length < 0.8) return false;
    // 纯数字是金额/数量，纯字母是名字，都要有才算编号
    return hasLetter >= v.length * 0.5 && hasDigit >= v.length * 0.5;
  }

  function uniqSamples(vals, limit) {    const seen = new Set();
    const out = [];
    for (const v of vals) {
      const k = GD.columns.normText(v);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(v);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * 建议对齐用的列。
   *
   * 顺序：编号类列名 + 几乎每行不同 → 单列唯一 → 联合两列 → 没有。
   * 绝不建议"按行号对齐"：两边的标题行数、排序、筛选都不一样，
   * 按行号对出来的差异全是假的。
   */
  function suggestKey(model) {
    const business = model.columns.filter((c) => c.kind !== "aux" && c.filled > 0);
    if (!business.length) return { fields: [], name: "", reason: "这张表没有可用的列", candidates: [] };

    const named = business.filter(
      (c) => GD.ledger.looksLikeKeyName(c.name) && c.uniqueRate >= 0.9 && c.filled >= 2
    );
    if (named.length) {
      const best = named.sort((a, b) => b.uniqueRate - a.uniqueRate)[0];
      return {
        fields: [best.ci],
        name: best.name,
        reason: "列名像编号，且几乎没有重复",
        candidates: candidatesOf(business),
      };
    }

    /**
     * 列名像"名称/标题"的文本列，只要重复不多（≥90% 唯一），就该优先当键。
     *
     * 这一条专治豆瓣那种表：书名 58/60 唯一（有两本书重名），而「评价人数」
     * 60/60 唯一 —— 只看"唯一率"就会挑评价人数当编号，等于"按人数认书"，
     * 结果一条都对不上。人眼一眼就知道该按书名认。
     */
    const nameLike = business.filter(
      (c) => c.role === "subject" && c.type !== "long" && c.uniqueRate >= 0.9 && c.filled >= 2
    );
    if (nameLike.length) {
      const best = nameLike.sort((a, b) => b.uniqueRate - a.uniqueRate || b.filled - a.filled)[0];
      return {
        fields: [best.ci],
        name: best.name,
        reason: "这一列是名称/标题，且几乎没有重复",
        candidates: candidatesOf(business),
      };
    }

    /**
     * 每行都不相同的**文字**列，就是行标签，比"每行都不相同的数字"可靠得多。
     *
     * 统计局那种「指标 × 各月」的表：指标名一列 20 行全不重复，但它每行十六七个字，
     * 被判成"长文本"后上面两条都跳过，于是某个数值列（3.7 / 4.4 / 4.3…同样全不重复）
     * 当上了匹配键 —— 等于"按某个月的数值认行"，那一格一改，整行就认不出来了，
     * 本来该报"数值填错"的地方会报成"漏录 + 忘删"。
     * 数字列每行不同是常态；文字列每行不同，才说明它是"这行叫什么"。
     */
    const textLabel = business.filter(
      (c) =>
        c.kind === "business" &&
        c.filled >= 2 &&
        c.uniqueRate >= 0.95 &&
        c.type !== "number" &&
        c.type !== "date" &&
        c.type !== "phone"
    );
    if (textLabel.length) {
      const best = textLabel.sort((a, b) => b.uniqueRate - a.uniqueRate || b.filled - a.filled)[0];
      return {
        fields: [best.ci],
        name: best.name,
        reason: "这一列是每行都不相同的文字，用它认行最稳",
        candidates: candidatesOf(business),
      };
    }

    const uniq = business.filter((c) => c.uniqueRate >= 0.98 && c.filled >= 2 && c.type !== "long");
    if (uniq.length) {
      const best = uniq.sort((a, b) => b.filled - a.filled)[0];
      return {
        fields: [best.ci],
        name: best.name,
        reason: "没有编号列名，但这一列几乎没有重复",
        candidates: candidatesOf(business),
      };
    }

    // 联合键：按"唯一率 × 填充率"挑两列，拼起来够唯一才建议
    const ranked = business
      .filter((c) => c.filled >= 2 && c.type !== "long")
      .sort((a, b) => b.uniqueRate * b.filled - a.uniqueRate * a.filled);
    for (let i = 0; i < Math.min(ranked.length, 4); i++) {
      for (let j = i + 1; j < Math.min(ranked.length, 4); j++) {
        const combo = [ranked[i], ranked[j]];
        if (comboUnique(model, combo.map((c) => c.ci)) >= 0.98) {
          return {
            fields: combo.map((c) => c.ci),
            name: combo.map((c) => c.name).join(" + "),
            reason: "单看哪一列都有重复，两列拼起来才几乎不重复",
            candidates: candidatesOf(business),
          };
        }
      }
    }

    return {
      fields: [],
      name: "",
      reason: "这张表里没有哪一列（或哪两列）几乎每行都不同，请手动指定用来匹配的字段",
      candidates: candidatesOf(business),
    };
  }

  function candidatesOf(cols) {
    return cols
      .map((c) => ({
        ci: c.ci,
        name: c.name,
        uniqueRate: Number(c.uniqueRate.toFixed(2)),
        filled: c.filled,
        type: c.type,
      }))
      .sort((a, b) => b.uniqueRate - a.uniqueRate)
      .slice(0, 12);
  }

  function comboUnique(model, cis) {
    const seen = new Set();
    let n = 0;
    for (const rec of model.records) {
      const key = cis.map((ci) => GD.columns.normText(rec.cells[ci])).join("\u0001");
      if (!key.replace(/\u0001/g, "")) continue;
      n++;
      seen.add(key);
    }
    return n ? seen.size / n : 0;
  }

  /**
   * 数据行 → 记录。
   * @param {object} model
   */
  function rowsToRecords(model) {
    const out = [];
    if (model.headerIndex < 0) return out;
    const colCount = model.columns.filter((c) => c.name).length;

    for (let r = model.headerIndex + 1; r < model.rows.length; r++) {
      const row = model.rows[r] || [];
      const rowDisp = (model.display && model.display[r]) || row;
      const nonEmpty = row.filter((c) => String(c == null ? "" : c).trim());
      if (!nonEmpty.length) continue;

      // 分段小标题（整行只有一格有字）
      if (colCount >= 3 && nonEmpty.length <= 1) continue;

      // 合计行：关键词 + 非空格 ≤2，两条都满足才跳过
      const firstText = String(nonEmpty[0] || "").trim();
      if (TOTAL_WORDS.test(firstText) && nonEmpty.length <= 2) continue;

      const notes = {};
      const formulas = {};
      for (let ci = 0; ci < model.columns.length; ci++) {
        const cell = model.cells && model.cells.get(`${r},${ci}`);
        if (!cell) continue;
        if (cell.comment) notes[ci] = cell.comment;
        if (cell.formula) formulas[ci] = cell.formula;
      }

      out.push({
        rowIndex: r + 1,                 // 1 基，跟 Excel 左侧行号一致
        cells: row.map((c) => String(c == null ? "" : c)),
        observed: row.map(() => true),
        display: rowDisp.map((c) => String(c == null ? "" : c)),
        notes,
        formulas,
        hidden: (model.hiddenRows || []).indexOf(r) >= 0,
        source: "ledger",
        sheet: model.name,
      });
    }
    return out;
  }

  /**
   * 从一个工作簿里挑出候选数据表，按可读记录数排序。
   * 不替用户"决定用第一张"：一个文件里常有封面、说明、汇总。
   */
  function candidates(wb, opts) {
    const out = [];
    for (const sheet of wb.sheets || []) {
      if (sheet.state && sheet.state !== "visible") continue;
      let model;
      try {
        model = modelSheet(sheet, opts);
      } catch (e) {
        out.push({ model: null, sheet, error: e && e.message });
        continue;
      }
      out.push({ model, sheet, orderCount: model.orderCount });
    }
    out.sort((a, b) => (b.orderCount || 0) - (a.orderCount || 0));
    return out;
  }

  /** 映射保存用的指纹：同一张表（表名 + 列名）才算同一份映射 */
  function signature(model) {
    const names = model.columns
      .filter((c) => c.name)
      .map((c) => GD.columns.normHeader(c.name))
      .join("|");
    return `${model.name}::${names}`;
  }

  GD.workbook = {
    modelSheet,
    candidates,
    rowsToRecords,
    suggestKey,
    signature,
    composeHeaderNames,
    classifyColumn,
    NOTE_WORDS,
    TOTAL_WORDS,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.workbook;
})(typeof globalThis !== "undefined" ? globalThis : this);
