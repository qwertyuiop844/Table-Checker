/**
 * scan.js —— 从当前网页里找出工单表格并抽成行
 *
 * 这是扩展版比桌面版强的地方：不需要截图和 OCR，直接读 DOM，
 * 页面上的文字是什么，读出来就是什么，不会把 005 认成 00S。
 *
 * 难点在于"哪块才是工单表格"：
 *   政务系统页面里通常同时有查询表单、按钮栏、导航菜单、数据表格，
 *   还有可能是 <table>，也可能是 Ant Design 那种 div 拼的表格。
 *   所以这里走"多候选 + 打分"：把可能是表格的结构都捞出来，
 *   用表头命中列名的情况给它们排名，选最像工单表的那一个。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const ledgerCore = GD.ledger;

  const MAX_ROWS = 3000;
  const MAX_CELLS_PER_ROW = 40;

  function clean(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  }

  /** 元素是否有实际可见尺寸（跳过 display:none 的行） */
  function hasBox(el) {
    if (!el || !el.getClientRects) return false;
    return el.getClientRects().length > 0;
  }

  // ------------------------------------------------------------------ 取行
  /** 从 <table> 取行。用 .rows 只拿自己的行，避免嵌套表格重复 */
  function rowsFromTable(table) {
    const rows = [];
    const trs = table.rows || [];
    for (let i = 0; i < trs.length && rows.length < MAX_ROWS; i++) {
      const tr = trs[i];
      if (!hasBox(tr)) continue;
      const cells = [];
      const kids = tr.children;
      for (let c = 0; c < kids.length && cells.length < MAX_CELLS_PER_ROW; c++) {
        const cell = kids[c];
        const tag = cell.tagName;
        if (tag !== "TD" && tag !== "TH") continue;
        // 合并单元格会占位但没内容，按空串补上，保证列下标不串位
        const span = parseInt(cell.getAttribute("colspan") || "1", 10) || 1;
        cells.push(clean(cell.textContent));
        for (let k = 1; k < span && cells.length < MAX_CELLS_PER_ROW; k++) cells.push("");
      }
      if (cells.length) rows.push(cells);
    }
    return rows;
  }

  /** 从一组"行元素"里取行（div 表格：每行是一个 div） */
  function rowsFromElements(rowEls) {
    const rows = [];
    for (let i = 0; i < rowEls.length && rows.length < MAX_ROWS; i++) {
      const rowEl = rowEls[i];
      if (!hasBox(rowEl)) continue;
      const cells = [];
      const kids = rowEl.children;
      for (let c = 0; c < kids.length && cells.length < MAX_CELLS_PER_ROW; c++) {
        cells.push(clean(kids[c].textContent));
      }
      if (cells.length >= 2) rows.push(cells);
    }
    return rows;
  }

  // -------------------------------------------------------------- 找候选
  /**
   * 收集页面上所有"可能是表格"的结构。
   * 顺序上先给标准表格，再给 ARIA 表格，最后给重复结构——前者更可信。
   */
  function collectCandidates() {
    const out = [];

    // 1) 原生 <table>
    const tables = document.querySelectorAll("table");
    for (const t of tables) {
      const rows = rowsFromTable(t);
      if (rows.length >= 2) out.push({ kind: "table", el: t, rows });
    }

    // 2) ARIA 表格（Ant Design / Element UI 常见 role="row"）
    const ariaRows = document.querySelectorAll('[role="row"]');
    if (ariaRows.length >= 2) {
      const rows = [];
      for (const r of ariaRows) {
        if (rows.length >= MAX_ROWS) break;
        if (!hasBox(r)) continue;
        const cells = Array.from(r.querySelectorAll('[role="cell"], [role="gridcell"], td, th'));
        if (cells.length < 2) continue;
        rows.push(cells.slice(0, MAX_CELLS_PER_ROW).map((c) => clean(c.textContent)));
      }
      if (rows.length >= 2) {
        // 用共同的父元素作为"表格元素"，方便后续定位
        const parent = ariaRows[0].parentElement;
        out.push({ kind: "aria", el: parent || ariaRows[0], rows });
      }
    }

    // 3) 重复结构：同一父元素下有一批"长得一样"的兄弟，每个兄弟里还有多个格子
    if (out.length === 0 || out.every((c) => scoreRows(c.rows) < 20)) {
      const repeating = findRepeatingGrid();
      if (repeating) out.push(repeating);
    }

    return out;
  }

  function signature(el) {
    return el.tagName + "|" + (el.className || "") + "|" + el.children.length;
  }

  function findRepeatingGrid() {
    let best = null;
    const pool = document.querySelectorAll("div, section, ul, ol, tbody");
    const limit = Math.min(pool.length, 4000);

    for (let i = 0; i < limit; i++) {
      const el = pool[i];
      const kids = el.children;
      if (kids.length < 3) continue;

      const sig = signature(kids[0]);
      const same = [];
      for (const k of kids) {
        if (signature(k) === sig) same.push(k);
      }
      if (same.length < Math.max(3, Math.floor(kids.length * 0.8))) continue;

      const cellsPerRow = same[0].children.length;
      if (cellsPerRow < 3) continue; // 少于 3 格的多半是菜单项，不是表格行

      if (!best || same.length > best.rows.length) {
        best = { kind: "repeat", el, rows: rowsFromElements(same) };
      }
    }
    return best && best.rows.length >= 2 ? best : null;
  }

  /**
   * 给候选表格打分：表头命中多少个语义列名 > 有没有对齐键 > 行数。
   *
   * 注意 6 分那一项：换成陌生表头时，一个语义列名都认不出来，
   * 但只要能定出一行表头、还能找到唯一值列，这张表就值得给用户试。
   * 没有这一项，陌生表格会在"打分"这一关就被刷掉，用户看到的是"没找到表格"。
   */
  function scoreRows(rows) {
    const head = ledgerCore.detectHeaderRow(rows, Math.min(rows.length, 6));
    let score = 0;
    if (head.headerIndex >= 0) {
      score += 6;
      score += Object.keys(head.columns || {}).length * 12;
      if (head.keyColumn >= 0) score += 12;
    }
    score += Math.min(rows.length, 40) * 0.5;
    return score;
  }

  /** 选最像数据表的那一个；分数太低则视为没找到 */
  function pickBest(candidates) {
    let best = null;
    let bestScore = 0;
    for (const c of candidates) {
      const s = scoreRows(c.rows);
      if (s > bestScore) {
        best = c;
        bestScore = s;
      }
    }
    return bestScore >= 12 ? { cand: best, score: bestScore } : null;
  }

  // ------------------------------------------------------------ 分页信息
  /**
   * 猜一下分页状态。只用来给用户一句提示（"系统共 3 页"），
   * 不作为核对依据——猜错也不影响结论。
   */
  function readPagination() {
    const texts = [];
    const nodes = document.querySelectorAll(
      ".pagination, .pager, .page, .el-pagination, .ant-pagination, [class*='pagina' i], [class*='pager' i]"
    );
    for (const n of nodes) {
      if (!hasBox(n)) continue;
      const t = clean(n.textContent);
      if (t && t.length < 120) texts.push(t);
      if (texts.length >= 6) break;
    }
    const blob = texts.join(" ");

    let total = null;
    let pages = null;
    let page = null;

    const mt = blob.match(/共\s*(\d+)\s*条/);
    if (mt) total = parseInt(mt[1], 10);

    const mp = blob.match(/共\s*(\d+)\s*页/);
    if (mp) pages = parseInt(mp[1], 10);

    const mc = blob.match(/(\d+)\s*\/\s*(\d+)/);
    if (mc) {
      page = parseInt(mc[1], 10);
      pages = pages || parseInt(mc[2], 10);
    }

    const mcur = blob.match(/第\s*(\d+)\s*页/);
    if (mcur) page = parseInt(mcur[1], 10);

    if (total === null && pages === null && page === null) return null;
    return { total, pages, page, raw: blob.slice(0, 80) };
  }

  // -------------------------------------------------------------- 主入口
  /**
   * 读当前页面上的工单。
   * @returns {{ok:boolean, orders:Array, rows:string[][], info:object, candidates:number}}
   */
  function readPage() {
    const cands = collectCandidates();
    const picked = pickBest(cands);
    const pagination = readPagination();

    if (!picked) {
      return {
        ok: false,
        orders: [],
        rows: [],
        candidates: cands.length,
        pagination,
        info: {
          warnings: [
            cands.length
              ? `页面上找到 ${cands.length} 个类似表格的结构，但都没认出来（没找到表头行，或找不到能对齐的编号列）。`
              : "页面上没有找到表格。请确认当前显示的是列表页（不是详情页）。",
          ],
        },
      };
    }

    // scanLimit 原来是 5 —— 页面顶部通常只有标题那几行，够了。
    // 但有些页面（报表、看板）标题占三四行、表头在第 5 行以后，
    // 放宽到 10 跟台账侧保持一致，少一类"页面上读不出表头"。
    const parsed = ledgerCore.parseRows(picked.cand.rows, { source: "system", scanLimit: 10 });
    const warnings = parsed.warnings.slice();

    // 每列的名字 / 值类型 / 样本值：后面要靠它跟台账的列配对
    const columnMeta =
      parsed.headerIndex >= 0 && GD.columns
        ? GD.columns.columnMeta(picked.cand.rows, parsed.headerIndex)
        : [];

    if (!parsed.orders.length) {
      warnings.push(
        "表格认出来了，但一行数据都没解析出来。可能是表头和数据的列对不上，或者用来对齐的那一列是空的。"
      );
    }

    return {
      ok: parsed.orders.length > 0,
      orders: parsed.orders,
      rows: picked.cand.rows,
      candidates: cands.length,
      pagination,
      info: {
        kind: picked.cand.kind,
        columns: parsed.columns,
        headerIndex: parsed.headerIndex,
        headerTexts: parsed.headerTexts,
        keyColumn: parsed.keyColumn,
        keyColumnName: parsed.keyColumnName,
        columnMeta,
        warnings,
      },
    };
  }

  GD.scan = { readPage, collectCandidates, pickBest, readPagination, scoreRows };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.scan;
})(typeof globalThis !== "undefined" ? globalThis : this);
