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

  /**
   * 一个格子"看得见的文字"。
   *
   * 原来只有 textContent，遇到可编辑表格（单元格里是 input/select）
   * 就整列读成空串，用户看到的是"这一列全没填"。有 form 探测器时走它，
   * 没有时退回 textContent，保证老路径行为不变。
   */
  function cellTextOf(el) {
    if (GD.extractForm) {
      try {
        return dedupeSame(GD.extractForm.cellText(el));
      } catch (_) {
        /* 探测器出错就走老路 */
      }
    }
    return dedupeSame(clean(el.textContent));
  }

  /**
   * 「2026-12-03 2026-12-03 2026-12-03」→「2026-12-03」。
   *
   * 一格塞三条公告时，标题各不相同（要留着），但日期三份一模一样。
   * 原样留着的话，这一格永远等不上台账里的那一天，报出来的差异全是假的。
   */
  function dedupeSame(s) {
    const t = String(s == null ? "" : s);
    if (t.indexOf(" ") < 0) return t;
    const parts = t.split(" ").filter(Boolean);
    if (parts.length >= 2 && parts.every((p) => p === parts[0])) return parts[0];
    return t;
  }

  // ------------------------------------------------- 只看"屏幕上真的显示出来的"
  //
  // 页面会把整张宽表都渲染在 DOM 里，靠横向滚动容器把看不见的部分裁掉。
  // 同花顺 F10 的财务表有 85 列期次，屏幕上只有 5 列，但 DOM 里 85 列全在——
  // 按 DOM 全读，就会把用户根本没看过的 2006 年数据也采进来，
  // 核对时报出一堆"网页有、台账没有"。
  //
  // 规则：
  //   行 —— 纵向不在视口里就不读。滚下去时监听到变化会再读一屏，累积逻辑照旧。
  //   列 —— 横向不在视口里就不读。列名跟着列一起走，
  //         所以只有把表横向滚到那一列，那一列才会出现在结果里。
  // 表头行例外：它在屏幕外也要读（滚到表格中段时还要靠它认列名）。

  function viewportSize() {
    const de = (typeof document !== "undefined" && document.documentElement) || {};
    return {
      w: global.innerWidth || de.clientWidth || 0,
      h: global.innerHeight || de.clientHeight || 0,
    };
  }

  /**
   * 真正能看到的那块区域 = 视口 ∩ 所有会裁剪的祖先容器。
   *
   * 只看视口是不够的：宽表通常放在一个 overflow:auto 的盒子里，
   * 盒子宽 620、窗口宽 1650，盒子里第 7 列向右虽然滚出了盒子，
   * 但它的坐标仍在窗口内——按窗口判断就会把看不见的列当成看得见。
   */
  function clipBoxOf(el) {
    const vs = viewportSize();
    const box = { left: 0, top: 0, right: vs.w, bottom: vs.h };
    let n = el && el.parentElement;
    let depth = 0;
    while (n && depth < 30) {
      let st = null;
      try {
        st = global.getComputedStyle ? global.getComputedStyle(n) : null;
      } catch (_) {
        st = null;
      }
      const ox = st && st.overflowX;
      const oy = st && st.overflowY;
      const clipsX = ox && ox !== "visible";
      const clipsY = oy && oy !== "visible";
      if ((clipsX || clipsY) && n.getBoundingClientRect) {
        const r = n.getBoundingClientRect();
        if (clipsX) {
          box.left = Math.max(box.left, r.left);
          box.right = Math.min(box.right, r.right);
        }
        if (clipsY) {
          box.top = Math.max(box.top, r.top);
          box.bottom = Math.min(box.bottom, r.bottom);
        }
      }
      n = n.parentElement;
      depth++;
    }
    return box;
  }

  function rectOnScreenX(el, box) {
    if (!el || typeof el.getBoundingClientRect !== "function" || !box) return true;
    try {
      const r = el.getBoundingClientRect();
      return r.right > box.left && r.left < box.right;
    } catch (_) {
      return true;
    }
  }

  function rectOnScreen(el, box) {
    if (!el || typeof el.getBoundingClientRect !== "function" || !box) return true;
    try {
      const r = el.getBoundingClientRect();
      return r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom;
    } catch (_) {
      return true;
    }
  }

  /** 是不是表头行（<thead> 里的）——表头不算数据，不按视口裁 */
  function isHeadRow(tr) {
    let p = tr && tr.parentElement;
    for (let k = 0; k < 3 && p; k++, p = p.parentElement) {
      if (p.tagName === "THEAD") return true;
      if (p.tagName === "TABLE") break;
    }
    return false;
  }

  /**
   * 按表头那一行算出"哪几列在屏幕上"。
   * 返回按槽位（colSpan 展开后）的布尔表；整行都不在屏幕上时返回 null，表示不做列裁剪。
   */
  function visibleSlots(rowEl, cap, box) {
    if (!rowEl || !rowEl.children) return null;
    const slots = [];
    let ci = 0;
    for (const cell of rowEl.children) {
      const tag = cell.tagName;
      if (tag !== "TD" && tag !== "TH") continue;
      const span = Math.max(1, parseInt(cell.getAttribute("colspan") || "1", 10) || 1);
      const on = rectOnScreenX(cell, box);
      for (let k = 0; k < span && ci < cap; k++, ci++) slots[ci] = on;
    }
    return slots.some(Boolean) ? slots : null;
  }

  /** 把一个 <tr> 拆成「格子 + 它占的槽位」，方便按槽位裁列 */
  function cellsOfRow(tr, cap) {
    const parts = [];
    let ci = 0;
    const kids = tr.children;
    for (let c = 0; c < kids.length && parts.length < cap; c++) {
      const cell = kids[c];
      const tag = cell.tagName;
      if (tag !== "TD" && tag !== "TH") continue;
      const span = Math.max(1, parseInt(cell.getAttribute("colspan") || "1", 10) || 1);
      const value = cellTextOf(cell);
      for (let k = 0; k < span && parts.length < cap; k++, ci++) {
        // 合并单元格占位补空串，保证列下标不串位
        parts.push({ v: k === 0 ? value : "", slots: [ci] });
      }
    }
    return parts;
  }

  function clipParts(parts, slots) {
    if (!slots) return parts.map((p) => p.v);
    return parts.filter((p) => p.slots.some((i) => slots[i] !== false)).map((p) => p.v);
  }

  /**
   * 表头在**另一张表**里。
   *
   * 固定表头组件（vxe-table / el-table / antd Table）把表头和表体渲染成
   * 两个独立的 <table>：
   *
   *   div.vxe-table--main-wrapper
   *     div.vxe-table--header-wrapper > table.vxe-table--header > thead   ← 表头
   *     div.vxe-table--body-wrapper   > table.vxe-table--body            ← 表体
   *
   * 在表体那个 table 里找 <thead> 永远找不到，于是 `trs[0]`（第一条数据）
   * 被当成了表头——列名变成 `Props / 参数 / string`，整张表的列全废。
   *
   * 这里向上找"装着不止一张表的祖先"，把兄弟表的 thead 借过来当表头。
   */
  /**
   * 表头缓存：同一个 <table> 元素第一次读到真表头就记住，后面哪一屏没读到就沿用。
   *
   * 为什么必须有：固定表头的组件（vxe-table / el-table / antd）在滚动时会重绘，
   * 有那么几屏 header 表正好在重建，读不到。此时退回"把第一条数据当表头"，
   * 列名就变成「name / 按钮名称 / string」，整屏数据全错位——
   * 而且它不会报错，只会安安静静地把错误的列名当成新表头。
   * 表头对同一张表是恒定的，记住一次就够了，比每屏重新猜可靠得多。
   */
  const headCache = new WeakMap();

  /** 一行看起来像不像表头：至少两个非空格，且不是一堆数字 */
  function headerLooksReal(cells) {
    const vals = cells.map((c) => String(c == null ? "" : c).trim()).filter(Boolean);
    if (vals.length < 2) return false;
    const num = vals.filter((v) => /^[-+]?[\d,]+(?:\.\d+)?%?$/.test(v)).length;
    return num / vals.length < 0.5;
  }

  function headRowFromSibling(table) {
    let node = table.parentElement;
    for (let k = 0; k < 4 && node; k++, node = node.parentElement) {
      let tables = [];
      try {
        tables = Array.from(node.querySelectorAll("table"));
      } catch (_) {
        tables = [];
      }
      if (tables.length < 2) continue;
      for (const t2 of tables) {
        if (t2 === table) continue;
        if (t2.contains && t2.contains(table)) continue; // 是祖先，不是兄弟
        const th = t2.tHead || (t2.querySelector ? t2.querySelector("thead") : null);
        if (!th || !th.rows || !th.rows.length) continue;
        const cells = cellsOfRow(th.rows[th.rows.length - 1], MAX_CELLS_PER_ROW);
        if (cells.length >= 2) return cells.map((c) => c.v);
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ 取行
  /** 从 <table> 取行。用 .rows 只拿自己的行，避免嵌套表格重复 */
  function rowsFromTable(table, maxCells, opts) {
    const o = opts || {};
    const noHead = o.noHeader === true;
    const clip = !(o.clip === false);
    const box = clip ? clipBoxOf(table) : null;
    const cap = maxCells || MAX_CELLS_PER_ROW;
    const trs = [];
    const all = table.rows || [];
    for (let i = 0; i < all.length; i++) {
      if (hasBox(all[i])) trs.push(all[i]);
    }
    if (!trs.length) return [];

    let headTr = null;
    let borrowed = null;
    let headless = false;
    if (!noHead) {
      headTr = trs.find(isHeadRow);
      if (headTr) {
        // 真表头（<thead> 里的）—— 记下来给后面那些读不到表头的屏用
        const hc = cellsOfRow(headTr, cap).map((c) => c.v);
        if (headerLooksReal(hc)) headCache.set(table, hc);
      } else {
        borrowed = headRowFromSibling(table) || headCache.get(table) || null;
        if (borrowed) headCache.set(table, borrowed);
        if (!borrowed) {
          const guess = cellsOfRow(trs[0], cap).map((c) => c.v);
          if (headerLooksReal(guess)) {
            headTr = trs[0];
            headCache.set(table, guess);
          } else {
            // 认不出表头，也不硬把第一行数据当列名（那会把整屏列名变成数据值）。
            // 但行还是照常返回：左右拆开的宽表就是这种"没人有表头"的形态，
            // 它的表头要靠拼合后的第一行（「科目\年度」+ 日期）补出来。
            headless = true;
          }
        }
      }
    }

    // 宽表不裁列。
    // 表体宽度远超可见区时（同花顺财务表 85 列、10711px，屏幕上只有 9 列），
    // 按视口裁列意味着用户要横向滑十几次才能采全，而且每次只多几列。
    // 左右滑动不是翻页，数据本来就全在 DOM 里，直接读完整。
    // 行仍然按视口裁——虚拟列表滚过去的行是真的没了，必须靠滚动补。
    let wide = false;
    if (box && table.getBoundingClientRect) {
      try {
        wide = table.getBoundingClientRect().width > (box.right - box.left) * 1.6;
      } catch (_) {
        wide = false;
      }
    }
    const slots = clip && !wide && headTr ? visibleSlots(headTr, cap, box) : null;

    const rows = [];
    // 与 rows 一一对应的"行身份证"：组件给的行 id。虚拟列表只渲染可视行，
    // 滚动时行号从 1 重来，靠行号认人就会把同一行当成好几条，越滚条数越多。
    const anchors = [];
    let offscreen = 0;
    if (borrowed) {
      rows.push(borrowed); // 借来的表头放在第 0 行，下游按"首行是表头"处理
      anchors.push("");
    }
    for (let i = 0; i < trs.length && rows.length < MAX_ROWS; i++) {
      const tr = trs[i];
      const head = !headless && (tr === headTr || isHeadRow(tr));
      if (clip && !head && !rectOnScreen(tr, box)) {
        offscreen++;
        continue;
      }
      const cells = clipParts(cellsOfRow(tr, cap), slots);
      if (cells.length) {
        rows.push(cells);
        anchors.push(anchorOf(tr));
      }
    }
    // 行内重复的版本徽标先清掉，否则会跟"兼容性"那一列重复，报成字段不符
    for (let i = 0; i < rows.length; i++) {
      if (i === 0 && borrowed) continue; // 借来的表头不动
      rows[i] = stripRepeatedBadge(rows[i]);
    }
    // 给上层报"这一屏之外还有多少行"，用于提示用户继续滚
    rows.offscreen = offscreen;
    rows.anchors = anchors;
    if (headless) rows.noHeader = true;
    return rows;
  }

  /**
   * 取一行的稳定标识。
   *
   * vxe 的 `<tr rowid="13926">`、antd 的 `data-row-key`、el-table 的 `data-id`……
   * 有就拿来当身份，这样滚回去重扫同一行不会被当成新记录。
   * 都没有就返回空串，退回老办法（路径 + 页号 + 行号）。
   */
  function anchorOf(tr) {
    if (!tr || !tr.getAttribute) return "";
    const names = ["rowid", "data-rowid", "data-row-key", "data-key", "data-id", "data-uid"];
    for (const n of names) {
      const v = tr.getAttribute(n);
      if (v != null && String(v).trim()) return String(v).trim();
    }
    if (tr.id) return "#" + tr.id;
    return "";
  }

  /** 从一组"行元素"里取行（div 表格：每行是一个 div） */
  // ------------------------------------------- 行内的"重复内容"
  /**
   * 有的组件把同一件事显示两遍：属性格子里粘一个 `vxe-table@3.15.41` 的小标，
   * 同一行的「兼容性」格子又单独写着 `vxe-table@3.15.41`。
   * 直接取 innerText 会得到 `import-optionsvxe-table@3.15.41`，
   * 跟台账里的 `import-options` 一比就是"字段不符"——纯噪声。
   *
   * 规矩：只有当被粘上去的那段**本身就是一个版本号**（另一格已经单独写了它）时才切掉。
   * 不做通用的"包含就删"，否则 `ABC-1234` 会被另一格的 `1234` 咬掉半截。
   */
  const VER_TOKEN = /(?:^|\s)([A-Za-z][\w.-]*@\d+\.\d+(?:\.\d+)?|\d+\.\d+\.\d+)$/;

  function stripRepeatedBadge(cells) {
    const texts = cells.map((c) => String(c == null ? "" : c));
    let changed = false;
    for (let i = 0; i < texts.length; i++) {
      const a = texts[i].trim();
      if (!a || !/\d/.test(a)) continue;
      for (let j = 0; j < texts.length; j++) {
        if (i === j) continue;
        const b = texts[j].trim();
        if (b.length < 4 || !/\d/.test(b)) continue;
        if (a === b || a.length - b.length < 2) continue;
        if (!a.endsWith(b)) continue;
        if (!VER_TOKEN.test(b)) continue;
        texts[i] = a.slice(0, a.length - b.length).trim();
        changed = true;
        break;
      }
    }
    if (!changed) return cells;
    return cells.map((c, i) => (texts[i] === String(c == null ? "" : c) ? c : texts[i]));
  }

  function rowsFromElements(rowEls, opts) {
    const clip = !(opts && opts.clip === false);
    const list = (rowEls || []).filter(hasBox);
    if (!list.length) return [];
    const box = clip ? clipBoxOf(list[0]) : null;
    const rows = [];
    let offscreen = 0;
    const head = list[0];
    const slots = clip ? visibleSlots(head, MAX_CELLS_PER_ROW, box) : null;

    for (let i = 0; i < (rowEls || []).length && rows.length < MAX_ROWS; i++) {
      const rowEl = rowEls[i];
      if (!hasBox(rowEl)) continue;
      if (clip && rowEl !== head && !rectOnScreen(rowEl, box)) {
        offscreen++;
        continue;
      }
      const parts = [];
      const kids = rowEl.children;
      for (let c = 0; c < kids.length && parts.length < MAX_CELLS_PER_ROW; c++) {
        parts.push({ v: cellTextOf(kids[c]), slots: [c] });
      }
      const cells = clipParts(parts, slots);
      if (cells.length >= 2) rows.push(stripRepeatedBadge(cells));
    }
    rows.offscreen = offscreen;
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
      // 拼合必须整块读：左右两半靠行数对齐，一旦按视口裁行，
      // 两边的行数就不一样了（左半 26 行、右半只剩 22 行可见），直接拼不上。
      // 这里也不要"识别表头"：左半那张只有一列的科目表根本没有 thead，
      // 识别不出来就会把第一行科目当表头剔掉，两边行数立刻差一行、拼不上。
      // 左半第一行本来就是「科目\年度」这个角格，和右半的日期表头正好同一行。
      const rows = rowsFromTable(it.el, MAX_CELLS_WIDE, { clip: false, noHeader: true });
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
      if (rows.length >= 2) {
        let tryStitch = looksLikeValueOnly(rows);
        if (!tryStitch) {
          // 「左固定列 + 右滚动区」：被拆开的表通常只占所在区域左侧一小条，
          // 右边一大片是另一张表。只看"首列是不是数字"会漏掉左边那半
          // （同花顺左半张全是科目名，怎么会是数值），所以这里再按几何补一刀。
          try {
            const rw = t.getBoundingClientRect().width;
            const b = clipBoxOf(t);
            const avail = b.right - b.left;
            tryStitch = rw > 40 && avail > 0 && rw < avail * 0.6;
          } catch (_) {
            tryStitch = false;
          }
        }
        if (tryStitch) {
          const merged = stitchSplitTables(t);
          if (stitchedIsBetter(rows, merged)) {
            rows = merged;
            stitched = true;
          }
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

    // 3) 非表格结构：重复网格 / 卡片 / 键值区
    //    页面上已经有像样的表格时，这些结果标成 aux，只在没有表格时才参与竞争，
    //    避免"卡片区"抢走主表。没有表格时（详情页、纯卡片列表）它们就是唯一的来源。
    const hasStrongTable = out.some((c) => scoreRows(c.rows) >= 20);
    let stats = null;
    if (GD.extractRegistry) {
      try {
        const r = GD.extractRegistry.run();
        stats = r.stats;
        for (const b of r.blocks) {
          out.push({
            kind: b.detector,
            detector: b.detector,
            el: b.el,
            rows: b.rows,
            // 卡片/键值这类结构的第一行是探测器自己拼的列名，
            // 交给下游当"表头已经确定"用，别再让它按内容去猜（会猜错到某张卡片上）
            hasHeader: Boolean(b.hasHeader),
            conf: b.conf || 0.6,
            region: b.region || "",
            expected: b.expected || b.rowCount || b.cardCount || 0,
            aux: hasStrongTable,
          });
        }
      } catch (e) {
        if (global.console && console.warn) console.warn("[采集] 非表格探测器失败：", e);
      }
    } else if (!hasStrongTable) {
      // 没有加载 registry 时保留老路径，行为与之前一致
      const repeating = findRepeatingGrid();
      if (repeating) out.push(repeating);
    }

    out.stats = stats;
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

  /**
   * 选最像数据表的那一个；分数太低则视为没找到。
   *
   * 分两轮：先只在"表格类"候选里选，选不出来再看非表格结构（卡片/键值区）。
   * 这样有表格的页面行为和原来完全一致，没有表格的页面才启用新探测器。
   */
  function pickBest(candidates) {
    const from = (list) => {
      let best = null;
      let bestScore = 0;
      for (const c of list) {
        const s = scoreRows(c.rows);
        if (s > bestScore) {
          best = c;
          bestScore = s;
        }
      }
      return bestScore >= 12 ? { cand: best, score: bestScore } : null;
    };

    const primary = candidates.filter((c) => !c.aux);
    const hit = from(primary);
    if (hit) return hit;

    // 非表格结构要过自己那道门槛（卡片≥3张、键值≥4组），这里再确认它确实能读出记录。
    // 键值区本来就只有"表头 + 一行值"，不能按表格的 ≥3 行要求它。
    const secondary = candidates.filter((c) => c.aux);
    const alt = from(secondary);
    if (!alt) return null;
    const rowCount = (alt.cand.rows || []).length;
    if (alt.cand.kind === "kv" ? rowCount < 2 : rowCount < 3) return null;
    return alt;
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
        // 同一个 DOM 元素就是同一张表。
        // 宽表横滑之后，屏幕里换成了另外几列，列名自然对不上上一屏——
        // 这时按"列名相似度"判断会把它当成"换了张表"，直接不采。
        // 只要还有一列同名（通常是固定的编号列），就认它。
        //
        // 两套候选名字都要看：
        //   candidateHeaderNames 是自动检测的结果，可能被表体里那行
        //   "看起来像表头的示例值"带偏；rows[0] 是这一屏物理上的第一行
        //   （从兄弟表借来的表头就放在这里）。取吻合度高的那个，别让误判
        //   把同一张表判成"换了表"。
        const sharedOf = (list) => (list || []).filter((n) => {
          const t = String(n == null ? "" : n).trim();
          return t && (preferHeaders || []).some((p) => String(p == null ? "" : p).trim() === t);
        }).length;
        const autoNames = candidateHeaderNames(hit) || [];
        const firstRow = ((hit.rows || [])[0] || []).map((x) => String(x == null ? "" : x).trim()).filter(Boolean);
        // 哪一组跟上一屏锁定的表头更像，就用哪一组
        const names = sharedOf(firstRow) > sharedOf(autoNames) ? firstRow : autoNames;
        const shared = sharedOf(names);
        if (scoreRows(hit.rows) >= 12 && (!preferHeaders || preferHeaders.length < 2 || aff >= 0.6 || shared >= 1)) {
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

    /**
     * 兜底：元素对不上，不代表换了表。
     *
     * vxe-table / el-table 这类组件在滚动时会**整个重建** <table> 节点，
     * 老元素直接从 DOM 上摘掉。preferEl 指向的是一块已经不在文档里的节点，
     * sameTableElement 永远 false；表头也确实还是原来那几个字，但
     * 前后两次 collectCandidates 里根本没有这个元素，于是每一屏都判"找不到"——
     * 用户看到的就是"读到一半突然识别不了了"，而且再也恢复不了。
     *
     * 判据改成看内容而不是看元素：让 pickBest 选当前最像数据表的那张，
     * 只要它的表头跟上一屏锁定的表头**至少两列同名**（或亲和度过半），就认它。
     * 真换了表的时候（比如滚到另一个组件的 API 表），列名对不上，照样拒绝。
     */
    const alt = pickBest(cands);
    if (alt && alt.cand && preferHeaders && preferHeaders.length >= 2) {
      const names2 = candidateHeaderNames(alt.cand);
      const aff2 = headerAffinity(names2, preferHeaders);
      const shared2 = (names2 || []).filter((n) => {
        const t = String(n == null ? "" : n).trim().toLowerCase().replace(/\s+/g, "");
        return t && (preferHeaders || []).some(
          (p) => String(p == null ? "" : p).trim().toLowerCase().replace(/\s+/g, "") === t
        );
      }).length;
      /**
       * 列数也要对得上。
       *
       * 文档站一整页里常常有好几张表都用「属性 / 说明 / 类型」做列名
       * （vxe 这种 API 文档就是每个示例一个表）。只比列名的话，
       * 滚到示例区会把另一张表当成"刚才那张"接过来，采一堆不相干的行。
       * 同一张表跨屏采集，列数一定是同一个数（表头锁定后就固定了）。
       */
      const altCols = (alt.cand.rows || []).reduce((m, r) => Math.max(m, r.length), 0);
      const colsOk = Math.abs(altCols - preferHeaders.length) <= 1;
      if (colsOk && (aff2 >= 0.6 || shared2 >= 3)) {
        return { cand: alt.cand, score: alt.score, preferred: true, affinity: aff2, rebuilt: true };
      }
    }
    return null;
  }
  // ------------------------------------------------------ 续表合并
  /** 某一列的值集合（用来判断两块是不是同一批数据） */
  function columnValues(rows, ci) {
    const out = [];
    for (const r of rows || []) {
      const v = String((r && r[ci]) || "").trim();
      if (v) out.push(v);
    }
    return out;
  }

  /**
   * 列表被拆成上下两张表（"表头 + 前 20 条"和"续表"）时，把续表接上。
   *
   * 原来的做法是整页只选一张表，于是第二张表的记录全部丢失，用户看到的是
   * "漏录 20 条"。这里只合并"表头完全一致、列数相近、数据不重复"的块，
   * 三个条件同时满足才拼，避免把两张不相干的表拼在一起。
   */
  function mergeSameHeaderBlocks(picked, cands) {
    const base = (picked && picked.cand) || null;
    if (!base || base.kind === "kv") return { rows: (base && base.rows) || [], extra: 0, merged: 0 };

    const baseHead = candidateHeaderNames(base);
    if (baseHead.length < 2) return { rows: base.rows, extra: 0, merged: 0 };

    const maxColsOf = (rs) => (rs || []).reduce((m, r) => Math.max(m, r.length), 0);
    const isHeaderRow = (row) => headerAffinity(row || [], baseHead) >= 0.9;
    // 算重叠率时必须先去掉表头行，否则"工单编号"这种列名两边都算一条，重叠率被虚高，
    // 会导致完全正常的续表被当成"重复渲染"拒掉（自己踩过）。
    const bodyOf = (rows) => (rows || []).filter((r) => !isHeaderRow(r));

    const baseCols = maxColsOf(base.rows);
    const baseKeys = new Set(columnValues(bodyOf(base.rows), 0));

    let rows = base.rows.slice();
    let added = 0;
    let mergedBlocks = 0;

    for (const c of cands) {
      if (c === base || c.aux) continue;
      if (c.kind === "kv") continue;
      if (sameTableElement(c.el, base.el)) continue;
      if (!c.rows || c.rows.length < 2) continue;

      const aff = headerAffinity(candidateHeaderNames(c), baseHead);
      if (aff < 0.9) continue;
      if (Math.abs(maxColsOf(c.rows) - baseCols) > 1) continue;

      const body = bodyOf(c.rows);
      const keys = columnValues(body, 0);
      if (!keys.length) continue;
      const overlap = keys.filter((k) => baseKeys.has(k)).length / keys.length;
      if (overlap > 0.3) continue; // 同一批数据被重渲染，拼上就是重复

      rows = rows.concat(body);
      for (const k of keys) baseKeys.add(k);
      added += body.length;
      mergedBlocks++;
      if (rows.length >= MAX_ROWS) break;
    }

    return { rows, extra: added, merged: mergedBlocks };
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
                  : cands.every((c) => (c.rows || []).length <= 1)
                  ? "只读到了表头，下面还没有数据行：表格多半还在加载（行情、公告这类页面是后拉数据的），等数据出来再点一次识别。"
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
    // 这一屏之外还有多少行：先记下来，后面 concat 会把上面的附加属性冲掉
    const offscreenRows = Number(rows && rows.offscreen) || 0;
    let synthesizedHeader = false;
    if (picked.synthesizeHeader && o.preferHeaders && o.preferHeaders.length) {
      rows = [o.preferHeaders.slice()].concat(rows);
      synthesizedHeader = true;
    }
    const stitched = !!picked.cand.stitched;
    // 续表合并：列表被拆成上下两张表时，接上第二张，否则第二张的记录全丢
    const mergeInfo = mergeSameHeaderBlocks({ cand: Object.assign({}, picked.cand, { rows }) }, cands);
    if (mergeInfo.extra > 0) rows = mergeInfo.rows;
    /**
     * 上一屏已经锁定过表头，而这一屏的第 0 行恰好还是它 —— 直接把 0 号行
     * 指定成表头，别再让自动检测猜一遍。
     *
     * 不指定的话，表体里偶尔会混进一行"看起来更像表头的示例值"
     * （vxe 的 `name | 按钮名称（支持开启国际化） | string | number`），
     * 自动检测会选中它，列名整体变成屏幕上没有的东西，一屏全是「—」。
     */
    let hintIndex = -1;
    // 卡片/键值这类结构的第一行本来就是列名，直接用，不要重新猜
    if (picked.cand.hasHeader) hintIndex = 0;
    if (o.preferHeaders && o.preferHeaders.length >= 2 && rows[0] && rows[0].length) {
      if (headerAffinity(rows[0], o.preferHeaders) >= 0.8) hintIndex = 0;
    }
    const parsed = ledgerCore.parseRows(rows, {
      source: "system",
      scanLimit: 10,
      headerIndex: hintIndex,
      hintReason: hintIndex >= 0 && picked.cand.hasHeader ? "detector" : "",
    });

    /**
     * 把"行身份证"发到 order 上。
     *
     * parseRows 会跳过表头、空行、合计行，所以不能按下标硬对——按内容顺序往下找，
     * 找到第一个对得上的行就配上，同时把游标往后推，重复内容也能一个个对上。
     * 拼过表 / 补过表头时行数已经变了，对不上就整体放弃，退回行号认身份。
     */
    const anchors = rows.anchors;
    if (Array.isArray(anchors) && anchors.length === rows.length && anchors.some(Boolean)) {
      const keyOf = (a) => (a || []).map((x) => String(x == null ? "" : x).trim()).join("\u001f");
      let cursor = 0;
      for (const od of parsed.orders) {
        const k = keyOf(od.cells || []);
        for (let i = cursor; i < rows.length; i++) {
          if (keyOf(rows[i]) === k) {
            od.anchor = anchors[i] || "";
            cursor = i + 1;
            break;
          }
        }
      }
    }
    const warnings = parsed.warnings.slice();
    if (mergeInfo.extra > 0) {
      warnings.push(
        `这一屏的列表被拆成了 ${mergeInfo.merged + 1} 张表，已按表头接成一张，多接回 ${mergeInfo.extra} 行`
      );
    }
    if (stitched) {
      warnings.push(
        `页面把这张表拆成了几块（左侧名称列 + 右侧数据区），已按位置拼回一张，共 ${rows.length} 行`
      );
    }
    if (synthesizedHeader) {
      warnings.push("这一屏表头暂时不可见，已按上一屏锁定的表头恢复读取；请确认列没有发生改版。");
    }
    // 只读屏幕上有的：屏幕外的行没读，必须说清楚，否则用户以为漏采了
    if (offscreenRows > 0) {
      warnings.push(
        `这一屏只读了屏幕上看得见的行；页面上另有 ${offscreenRows} 行在屏幕外，滚下去会自动接着采`
      );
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
        region: picked.cand.region || "",
        conf: picked.cand.conf || 1,
        // 探测器看到的原始行数：用来做漏采体检（结构预期）
        expected: picked.cand.expected || 0,
        mergedExtra: mergeInfo.extra,
        detectors: cands.reduce((m, c) => {
          m[c.kind] = (m[c.kind] || 0) + 1;
          return m;
        }, {}),
        registryStats: cands.stats || null,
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
    mergeSameHeaderBlocks,
    cellTextOf,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.scan;
})(typeof globalThis !== "undefined" ? globalThis : this);
