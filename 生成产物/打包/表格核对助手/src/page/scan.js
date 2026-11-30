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
  // 拼接"左固定列 + 右滚动区"之后列会变多（财务表 86 列），这里单独放宽
  const MAX_CELLS_WIDE = 200;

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
  function rowsFromTable(table, maxCells) {
    const cap = maxCells || MAX_CELLS_PER_ROW;
    const rows = [];
    const trs = table.rows || [];
    for (let i = 0; i < trs.length && rows.length < MAX_ROWS; i++) {
      const tr = trs[i];
      if (!hasBox(tr)) continue;
      const cells = [];
      const kids = tr.children;
      for (let c = 0; c < kids.length && cells.length < cap; c++) {
        const cell = kids[c];
        const tag = cell.tagName;
        if (tag !== "TD" && tag !== "TH") continue;
        // 合并单元格会占位但没内容，按空串补上，保证列下标不串位
        const span = parseInt(cell.getAttribute("colspan") || "1", 10) || 1;
        cells.push(clean(cell.textContent));
        for (let k = 1; k < span && cells.length < cap; k++) cells.push("");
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

  // ------------------------------------------- 被拆开的表格：横向拼接
  /**
   * 有些页面把一张表拆成「左侧固定列 + 右侧滚动区」，而且**两块各自是独立的
   * <table>**。同花顺 F10 的财务表就是这样：
   *
   *   div.table_data
   *     div.left_thead   table(1行1列 "科目\年度") + table(26行1列 指标名)
   *     div.data_wraper  table(1行85列 日期)     + table(26行85列 数值，第一列全空)
   *
   * 逐张表去读，读到的永远是半张：要么只有名字没有数，要么只有数没有名字。
   * 用户看到的"漏录 19 / 忘删 21"，根子就在这里——对齐键退化成了某个数值列。
   *
   * 这里按几何位置把它们拼回去：垂直方向重叠的表算同一"条带"，
   * 条带内从左到右依次把每行的单元格接起来，条带之间再按上下顺序摞起来。
   */
  function rectOf(el) {
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
  }

  function vOverlapRatio(a, b) {
    const ov = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    const minH = Math.min(a.h, b.h);
    return minH > 0 ? ov / minH : 0;
  }

  function hOverlapRatio(a, b) {
    const ov = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const minW = Math.min(a.w, b.w);
    return minW > 0 ? ov / minW : 0;
  }

  /** 首列几乎全空 → 名字不在这一张表里，很可能是被拆开的一半 */
  function firstColumnMostlyEmpty(rows) {
    const body = rows.filter((r) => r.some((c) => (c || "").trim()));
    if (body.length < 3) return false;
    const empty = body.filter((r) => !String(r[0] == null ? "" : r[0]).trim()).length;
    return empty / body.length >= 0.8;
  }

  const RE_NUM_CELL = /^[¥$€£]?[\d.,%+\-万亿千百]+$/;

  /** 某一列里"看起来是数字"的比例 */
  function numericRatio(rows, ci) {
    const cells = (rows || [])
      .map((r) => String(r[ci] == null ? "" : r[ci]).trim())
      .filter(Boolean);
    if (!cells.length) return 0;
    return cells.filter((c) => RE_NUM_CELL.test(c)).length / cells.length;
  }

  /**
   * 值得尝试拼接的信号：这张表的首列是数值（或者干脆是空的）。
   * 正常表格首列放的是名称，只有"被拆掉左半张"的表才会一上来就是数。
   */
  function looksLikeValueOnly(rows) {
    return numericRatio(rows, 0) >= 0.6 || firstColumnMostlyEmpty(rows);
  }

  /** 拼出来的结果得真的更完整：首列变成文字名称、列数变多 */
  function stitchedIsBetter(orig, merged) {
    if (!merged || merged.length < orig.length) return false;
    const maxCols = (rs) => rs.reduce((m, r) => Math.max(m, r.length), 0);
    if (maxCols(merged) <= maxCols(orig)) return false;
    const body = merged.filter((r) => r.some((c) => (c || "").trim()));
    if (body.length < 3) return false;
    const named = body.filter((r) => String(r[0] == null ? "" : r[0]).trim()).length;
    if (named / body.length < 0.7) return false;
    // 拼完之后首列应该是名称，不再是数字；否则说明拼错了对象
    return numericRatio(merged, 0) <= 0.3;
  }

  /** 同一横排的表拼成一行一行 */
  function mergeBand(items) {
    const sorted = items.slice().sort((a, b) => a.rect.left - b.rect.left);
    let out = null;
    const kept = [];
    for (const it of sorted) {
      // 同一块内容被渲染了两遍（固定在顶 / 滚动区各一份），跳过重复的
      if (kept.some((r) => hOverlapRatio(r, it.rect) >= 0.6)) continue;
      const rows = rowsFromTable(it.el, MAX_CELLS_WIDE);
      if (!rows.length) continue;
      if (!out) {
        out = rows.map((r) => r.slice());
        kept.push(it.rect);
        continue;
      }
      if (rows.length !== out.length) continue; // 行数对不齐，拼上也是错位，宁可不拼
      for (let i = 0; i < out.length; i++) out[i] = out[i].concat(rows[i]);
      kept.push(it.rect);
    }
    return out;
  }

  function stitchSplitTables(tableEl) {
    if (!tableEl || typeof tableEl.getBoundingClientRect !== "function") return null;
    const self = rectOf(tableEl);
    if (!self.w || !self.h) return null;

    // 往上找"装着同一横排其他表"的容器，最多三层（table → wrapper → wrapper）
    let container = null;
    let node = tableEl.parentElement;
    for (let k = 0; k < 3 && node; k++, node = node.parentElement) {
      const others = Array.from(node.querySelectorAll("table")).filter(
        (t) => t !== tableEl && hasBox(t)
      );
      if (others.some((t) => vOverlapRatio(rectOf(t), self) >= 0.5)) {
        container = node;
        break;
      }
    }
    if (!container) return null;

    const items = Array.from(container.querySelectorAll("table"))
      .filter(hasBox)
      .map((t) => ({ el: t, rect: rectOf(t) }))
      .filter((it) => it.rect.w > 0 && it.rect.h > 0);
    if (items.length < 2) return null;
    items.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);

    // 按垂直重叠分组：表头一条带、表体一条带
    const bands = [];
    for (const it of items) {
      const hit = bands.find((b) => vOverlapRatio(b.rect, it.rect) >= 0.5);
      if (hit) {
        hit.items.push(it);
        hit.rect = {
          left: Math.min(hit.rect.left, it.rect.left),
          top: Math.min(hit.rect.top, it.rect.top),
          right: Math.max(hit.rect.right, it.rect.right),
          bottom: Math.max(hit.rect.bottom, it.rect.bottom),
          w: Math.max(hit.rect.right, it.rect.right) - Math.min(hit.rect.left, it.rect.left),
          h: Math.max(hit.rect.bottom, it.rect.bottom) - Math.min(hit.rect.top, it.rect.top),
        };
      } else {
        bands.push({ rect: Object.assign({}, it.rect), items: [it] });
      }
    }

    const rows = [];
    for (const band of bands) {
      const merged = mergeBand(band.items);
      if (merged && merged.length) rows.push(...merged);
    }
    return rows.length ? rows : null;
  }

  // -------------------------------------------------------------- 找候选
  /**
   * 收集页面上所有"可能是表格"的结构。
   * 顺序上先给标准表格，再给 ARIA 表格，最后给重复结构——前者更可信。
   */
  function collectCandidates() {
    const out = [];

    // 1) 原生 <table>
    //    先尝试把"左固定列 + 右滚动区"这种被拆开的表拼回一张再参与打分，
    //    否则只有数值的那一半分数很低，会被旁边的小表抢走。
    const tables = document.querySelectorAll("table");
    for (const t of tables) {
      let rows = rowsFromTable(t);
      let stitched = false;
      if (rows.length >= 2 && looksLikeValueOnly(rows)) {
        const merged = stitchSplitTables(t);
        if (stitchedIsBetter(rows, merged)) {
          rows = merged;
          stitched = true;
        }
      }
      if (rows.length >= 2) out.push({ kind: "table", el: t, rows, stitched });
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
      // 有对齐键（单列 / 复合 / 行序）都算"像个能核对的表"
      if ((head.keyCols && head.keyCols.length) || head.rowOrder || head.keyColumn >= 0) score += 12;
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

  // ------------------------------------------------------ 表格连续性
  /** 表格元素相同或互为祖先/后代，视为同一块表 */
  function sameTableElement(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    try {
      return Boolean(a.contains && a.contains(b)) || Boolean(b.contains && b.contains(a));
    } catch (_) {
      return false;
    }
  }

  function candidateHeaderNames(candidate) {
    const rows = (candidate && candidate.rows) || [];
    const head = ledgerCore.detectHeaderRow(rows, Math.min(rows.length, 10));
    if (head.headerIndex < 0) return [];
    return (rows[head.headerIndex] || []).map((c) => String(c == null ? "" : c).trim()).filter(Boolean);
  }

  function headerAffinity(a, b) {
    const norm = (x) => String(x == null ? "" : x).toLowerCase().replace(/\s+/g, "");
    const A = new Set((a || []).map(norm).filter(Boolean));
    const B = new Set((b || []).map(norm).filter(Boolean));
    if (!A.size || !B.size) return 0;
    let hit = 0;
    for (const x of A) if (B.has(x)) hit++;
    return hit / Math.min(A.size, B.size);
  }

  /**
   * 翻页/横滑时优先继续读“刚才那张表”。
   * 如果当前屏找不到它，就返回 null 让上层跳过本屏，而不是随手换一张小表。
   */
  function pickPreferred(cands, preferEl, preferHeaders) {
    if (preferEl) {
      const hit = cands.find((c) => sameTableElement(c.el, preferEl));
      if (hit) {
        const head = ledgerCore.detectHeaderRow(hit.rows, Math.min(hit.rows.length, 10));
        const maxCols = (hit.rows || []).reduce((m, r) => Math.max(m, r.length), 0);
        const aff = headerAffinity(candidateHeaderNames(hit), preferHeaders);
        // 表头被横滑出可视区时，同一张表的表体还在。
        // 如果列数足够，就用上一屏锁定的表头恢复；单列残片绝不能硬套。
        if (head.headerIndex < 0 && preferHeaders && preferHeaders.length >= 2 &&
            maxCols >= Math.max(3, Math.floor(preferHeaders.length * 0.8))) {
          return { cand: hit, score: scoreRows(hit.rows), preferred: true, synthesizeHeader: true, affinity: 0 };
        }
        if (scoreRows(hit.rows) >= 12 && (!preferHeaders || preferHeaders.length < 2 || aff >= 0.6)) {
          return { cand: hit, score: scoreRows(hit.rows), preferred: true, affinity: aff };
        }
      }
    }
    if (preferHeaders && preferHeaders.length >= 2) {
      let best = null;
      let bestAff = 0;
      for (const c of cands) {
        const aff = headerAffinity(candidateHeaderNames(c), preferHeaders);
        if (aff > bestAff) {
          bestAff = aff;
          best = c;
        }
      }
      if (best && bestAff >= 0.6 && scoreRows(best.rows) >= 12) {
        return { cand: best, score: scoreRows(best.rows), preferred: true, affinity: bestAff };
      }
    }
    return null;
  }
  // -------------------------------------------------------------- 主入口
  /**
   * 读当前页面上的工单。
   * @returns {{ok:boolean, orders:Array, rows:string[][], info:object, candidates:number}}
   */
  function readPage(opts) {
    const o = opts || {};
    const cands = collectCandidates();
    const hasPreference = Boolean(o.preferEl) || Boolean(o.preferHeaders && o.preferHeaders.length);
    const preferred = hasPreference ? pickPreferred(cands, o.preferEl, o.preferHeaders) : null;
    const picked = hasPreference ? preferred : pickBest(cands);
    const pagination = readPagination();

    if (hasPreference && !picked) {
      return {
        ok: false,
        orders: [],
        rows: [],
        candidates: cands.length,
        pagination,
        info: {
          tableChanged: true,
          warnings: [
            "当前屏找不到刚才那张表（可能是表头被横滑走了，或页面切到了另一张表）。这一屏没有累计。请滚回原表/看清列名，或点「清空」重新开始。",
          ],
        },
      };
    }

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
              ? (cands.some((c) => ledgerCore.isMostlyNumericDataRow((c.rows || [])[0]))
                  ? "这一屏看起来只有表体、没有读到表头（第一条数据被识别成了数值列）。请滚到能看见列名/年份表头的位置再识别；本屏不会累计。"
                  : `页面上找到 ${cands.length} 个类似表格的结构，但都没认出来（没找到表头行，或找不到能对齐的编号列）。`)
              : "页面上没有找到表格。请确认当前显示的是列表页（不是详情页）。",
          ],
        },
      };
    }

    // scanLimit 原来是 5 —— 页面顶部通常只有标题那几行，够了。
    // 但有些页面（报表、看板）标题占三四行、表头在第 5 行以后，
    // 放宽到 10 跟台账侧保持一致，少一类"页面上读不出表头"。
    let rows = picked.cand.rows;
    let synthesizedHeader = false;
    if (picked.synthesizeHeader && o.preferHeaders && o.preferHeaders.length) {
      rows = [o.preferHeaders.slice()].concat(rows);
      synthesizedHeader = true;
    }
    const stitched = !!picked.cand.stitched;
    const parsed = ledgerCore.parseRows(rows, { source: "system", scanLimit: 10 });
    const warnings = parsed.warnings.slice();
    if (stitched) {
      warnings.push(
        `页面把这张表拆成了几块（左侧名称列 + 右侧数据区），已按位置拼回一张，共 ${rows.length} 行`
      );
    }
    if (synthesizedHeader) {
      warnings.push("这一屏表头暂时不可见，已按上一屏锁定的表头恢复读取；请确认列没有发生改版。");
    }

    // 每列的名字 / 值类型 / 样本值：后面要靠它跟台账的列配对
    const columnMeta =
      parsed.headerIndex >= 0 && GD.columns
        ? GD.columns.columnMeta(rows, parsed.headerIndex)
        : [];

    if (!parsed.orders.length) {
      warnings.push(
        "表格认出来了，但一行数据都没解析出来。可能是表头和数据的列对不上，或者用来对齐的那一列是空的。"
      );
    }

    return {
      ok: parsed.orders.length > 0,
      orders: parsed.orders,
      rows,
      candidates: cands.length,
      pagination,
      info: {
        kind: picked.cand.kind,
        el: picked.cand.el,
        tableBadge: String((picked.cand.el && picked.cand.el.tagName) || ""),
        stitched,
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

  GD.scan = {
    readPage,
    collectCandidates,
    pickBest,
    readPagination,
    scoreRows,
    pickPreferred,
    headerAffinity,
    stitchSplitTables,
    firstColumnMostlyEmpty,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.scan;
})(typeof globalThis !== "undefined" ? globalThis : this);
