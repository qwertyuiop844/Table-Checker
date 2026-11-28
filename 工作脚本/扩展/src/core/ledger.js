/**
 * ledger.js —— 把表格行（来自 Excel 或网页）变成工单对象
 *
 * 台账和系统页面共用这套逻辑：两者都是「一堆行 + 一行表头」，
 * 只是数据来源不同（一个来自 xlsx，一个来自 DOM）。
 *
 * 表头探测是这里的关键：真实台账的第 1 行往往是标题
 * （"XX镇 12345 便民服务热线工单台账"），第 2 行是说明
 * （"统计周期：… 维护人：…"），真正的表头在第 3 行。
 * 所以要在前若干行里找"命中列名最多"的那一行。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const nz = GD.norm;

  /** 逻辑字段 → 可能的表头写法。与 Python 版 ColumnMapping 保持一致。 */
  const ALIASES = {
    order_id: [
      "工单号", "工单编号", "工单号码", "单号", "编号", "任务号", "案件号", "受理编号",
      "序号", "流水号", "受理号", "案件编号", "订单编号", "订单号", "合同编号", "申请编号",
      "业务编号", "档案号", "资产编号", "证书编号", "学号", "工号", "员工编号", "客户编号",
      "order", "id", "no", "code", "number",
    ],
    phone: [
      "电话", "来电号码", "联系电话", "手机号", "手机号码", "联系方式", "来电人电话",
      "手机", "固话", "座机", "联系电话号码",
      "phone", "tel", "mobile", "telephone",
    ],
    subject: [
      "事项", "诉求", "内容", "标题", "诉求内容", "反映内容", "问题描述", "工单标题",
      "名称", "项目", "项目名称", "摘要", "描述", "说明", "备注",
      "subject", "title", "content", "name", "desc",
    ],
    owner: [
      "负责人", "承办人", "承办单位", "责任单位", "处理人", "承办部门", "归口单位",
      "经办人", "责任人", "录入人", "审批人", "所属部门", "部门",
      "owner", "assignee", "handler", "department",
    ],
    status: [
      "状态", "办理状态", "处理状态", "工单状态", "进度", "阶段",
      "结果", "办理结果", "审批状态", "当前状态",
      "status", "state", "result",
    ],
  };

  const FIELDS = ["order_id", "phone", "subject", "owner", "status"];
  const CN = { order_id: "编号", phone: "电话", subject: "事项", owner: "负责人", status: "状态" };

  /** 表头文字里出现这些词，说明这一列大概是"每行一个的唯一编号" */
  const KEY_HINTS = [
    "编号", "单号", "流水号", "序号", "编码", "代码", "号", "id", "no", "code", "number", "key",
  ];

  /** 这些词太泛，就算命中也不能单独当成"这是编号列"的依据 */
  const KEY_HINTS_WEAK = ["号"];

  function lower(s) {
    return String(s == null ? "" : s).toLowerCase().replace(/[\s\u3000]+/g, "");
  }

  function looksLikeKeyName(text) {
    const t = lower(text);
    if (!t) return false;
    return KEY_HINTS.some((k) => !KEY_HINTS_WEAK.includes(k) && t.includes(k)) ||
      /(^|[^0-9])号($|[^0-9])/.test(t);
  }

  /**
   * 表头行判定。
   *
   * 老版本要求"至少认出 2 个语义字段（工单号+电话）"，这对 12345 工单很好用，
   * 但换个业务表就废了——比如一张只有「受理编号 / 姓名 / 联系电话」的表，
   * 或者一张「资产编号 / 名称 / 部门 / 状态」的资产表。
   *
   * 新规则分三层，从"确定"到"推断"：
   *   1. 认出 2 个以上语义字段 → 直接采用（老路径，行为不变）
   *   2. 只认出 1 个 → 看这行像不像表头（短文本多、下面有数据），像就用
   *   3. 一个都没认出 → 纯结构推断：找"短文本多 + 下一行也是多列"的那一行
   */
  function detectHeaderRow(rows, scanLimit = 12) {
    const warnings = [];
    let bestIdx = -1;
    let bestHits = {};
    let bestTexts = {};
    let bestScore = 0;

    const limit = Math.min(rows.length, scanLimit);
    for (let i = 0; i < limit; i++) {
      const row = rows[i] || [];
      const hits = {};
      const texts = {};
      for (let ci = 0; ci < row.length; ci++) {
        const cell = (row[ci] || "").trim();
        if (!cell) continue;
        for (const logical of FIELDS) {
          if (hits[logical] !== undefined) continue;
          const alias = nz.matchAlias(cell, ALIASES[logical]);
          if (alias !== null) {
            hits[logical] = ci;
            texts[logical] = cell;
            break;
          }
        }
      }
      if (Object.keys(hits).length > bestScore) {
        bestIdx = i;
        bestHits = hits;
        bestTexts = texts;
        bestScore = Object.keys(hits).length;
      }
    }

    // ---- 第 1 层：认出 2 个及以上，和老版本一致 ----
    if (bestScore >= 2) {
      // 编号列可能是「登记号」「资产编号」这类非标准写法，交给 finish() 去推断，
      // 那里能给出更准确的说明（用哪一列、为什么是它）
      return finish(bestIdx, bestHits, bestTexts, rows, warnings);
    }

    // ---- 第 2 层：只认出 1 个，看这行像不像表头 ----
    if (bestScore === 1 && isHeaderish(rows, bestIdx, limit)) {
      warnings.push(
        `只认出 1 个列名（「${Object.values(bestTexts)[0]}」），先按第 ${bestIdx + 1} 行当表头试试`
      );
      return finish(bestIdx, bestHits, bestTexts, rows, warnings);
    }

    // ---- 第 3 层：纯结构推断 ----
    const auto = guessHeaderRow(rows, limit);
    if (auto >= 0) {
      const texts = {};
      const hits = {};
      const row = rows[auto] || [];
      for (let ci = 0; ci < row.length; ci++) texts[ci] = (row[ci] || "").trim();
      warnings.push(
        `没认出熟悉的列名，按表格结构把第 ${auto + 1} 行当表头（${previewNames(row)}）`
      );
      return finish(auto, hits, texts, rows, warnings);
    }

    warnings.push(
      "这份表里没认出表头。请确认前 12 行内有列名行，且列名下面是数据。"
    );
    return { headerIndex: -1, columns: {}, headerTexts: {}, warnings, candidates: [] };
  }

  /** 一行"像不像表头"：非空列 >=2、格子都短、数字少、下面还有好几列的行 */
  function isHeaderish(rows, i, limit) {
    if (i < 0 || i >= limit) return false;
    const row = rows[i] || [];
    const nonEmpty = row.filter((c) => (c || "").trim());
    if (nonEmpty.length < 2) return false;
    const avgLen = nonEmpty.reduce((s, c) => s + String(c).trim().length, 0) / nonEmpty.length;
    if (avgLen > 12) return false;                      // 表头不会是一长句话
    const digitRatio = nonEmpty.filter((c) => /\d/.test(String(c))).length / nonEmpty.length;
    if (digitRatio > 0.5) return false;                 // 表头里不该全是数字
    for (let r = i + 1; r < Math.min(rows.length, i + 4); r++) {
      const below = (rows[r] || []).filter((c) => (c || "").trim());
      if (below.length >= 2) return true;
    }
    return false;
  }

  /** 没有任何语义线索时，靠"短文本多 + 下一行也多列"挑一行 */
  function guessHeaderRow(rows, limit) {
    let best = -1;
    let bestScore = 0;
    for (let i = 0; i < limit; i++) {
      const row = (rows[i] || []).filter((c) => (c || "").trim());
      if (row.length < 3) continue;
      if (!isHeaderish(rows, i, limit)) continue;
      const digitRatio = row.filter((c) => /\d/.test(String(c))).length / row.length;
      const score = row.length + (1 - digitRatio) * 3;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    return best;
  }

  function previewNames(row) {
    const names = (row || [])
      .map((c) => String(c || "").trim())
      .filter(Boolean)
      .slice(0, 6);
    return names.join(" / ") || "(空)";
  }

  /**
   * 给每一列算点统计量，用来判断"哪一列可以当对齐用的键"。
   * 判据：大多有值、几乎每行不重复、长度不像一段话。
   */
  function columnStats(rows, headerIdx, ci) {
    let filled = 0;
    let total = 0;
    let lenSum = 0;
    const seen = new Set();
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      if (!row.some((c) => (c || "").trim())) continue;
      total++;
      const cell = String(row[ci] == null ? "" : row[ci]).trim();
      if (!cell) continue;
      filled++;
      lenSum += cell.length;
      seen.add(cell);
    }
    return {
      ci,
      filled,
      total,
      fillRate: total ? filled / total : 0,
      uniqueRate: filled ? seen.size / filled : 0,
      avgLen: filled ? lenSum / filled : 0,
    };
  }

  /**
   * 推断对齐键。返回 { ci, name, reason, candidates } 或 null。
   * 先看列名像不像编号，再看值本身是否"几乎每行都不同"。
   */
  function guessKeyColumn(rows, headerIdx, headerTexts, colCount) {
    const stats = [];
    for (let ci = 0; ci < colCount; ci++) {
      const st = columnStats(rows, headerIdx, ci);
      if (st.filled === 0) continue;
      st.name = (headerTexts && (headerTexts[ci] || headerTexts.byIndex?.[ci])) || "";
      stats.push(st);
    }
    if (!stats.length) return null;

    const candidates = stats
      .filter((s) => s.fillRate >= 0.5 && s.avgLen > 0 && s.avgLen <= 40)
      .map((s) => ({ index: s.ci, name: s.name, uniqueRate: Number(s.uniqueRate.toFixed(2)) }))
      .slice(0, 20);

    const score = (s) => (looksLikeKeyName(s.name) ? 3 : 0) + s.uniqueRate * 2 + s.fillRate;

    const named = stats.filter(
      (s) => looksLikeKeyName(s.name) && s.uniqueRate >= 0.9 && s.fillRate >= 0.8
    );
    if (named.length) {
      const best = named.sort((a, b) => score(b) - score(a))[0];
      return {
        ci: best.ci,
        name: best.name,
        reason: "列名像是编号，且几乎每行都不同",
        candidates,
      };
    }

    const uniq = stats.filter(
      (s) => s.uniqueRate >= 0.95 && s.fillRate >= 0.9 && s.avgLen <= 40
    );
    if (uniq.length) {
      const best = uniq.sort((a, b) => score(b) - score(a))[0];
      return {
        ci: best.ci,
        name: best.name,
        reason: "没有编号列名，但这一列的值几乎每行都不同",
        candidates,
      };
    }
    return { ci: -1, name: "", reason: "", candidates };
  }

  /** 统一出口：补上对齐键推断结果 */
  function finish(headerIdx, hits, texts, rows, warnings) {
    const row = rows[headerIdx] || [];
    const byIndex = {};
    for (let ci = 0; ci < row.length; ci++) byIndex[ci] = (row[ci] || "").trim();
    const headerTexts = Object.assign({}, texts, { byIndex });

    let keyColumn = hits.order_id;
    let keyReason = keyColumn !== undefined ? "表头里有编号列" : "";

    if (keyColumn === undefined) {
      const guess = guessKeyColumn(rows, headerIdx, byIndex, Math.max(row.length, 1));
      if (guess && guess.ci >= 0) {
        keyColumn = guess.ci;
        keyReason = guess.reason;
        hits.order_id = guess.ci;
        texts.order_id = guess.name || byIndex[guess.ci] || "";
        warnings.push(
          `按「${texts.order_id || "第" + (guess.ci + 1) + "列"}」这一列对齐（${guess.reason}）`
        );
        return { headerIndex: headerIdx, columns: hits, headerTexts, warnings, keyColumn, keyReason, candidates: guess.candidates };
      }
      warnings.push("找不到可以用来对齐的列（需要一列每行都不同，比如编号）");
      return { headerIndex: headerIdx, columns: hits, headerTexts, warnings, keyColumn: -1, keyReason: "", candidates: guess ? guess.candidates : [] };
    }

    return { headerIndex: headerIdx, columns: hits, headerTexts, warnings, keyColumn, keyReason, candidates: [] };
  }


  /**
   * 把二维表格解析成工单数组。
   * @param {string[][]} rows 整张表（含标题行、表头行）
   * @param {object} opts {scanLimit, source, firstDataRow(null=自动)}
   */
  function parseRows(rows, opts) {
    const o = opts || {};
    const source = o.source || "ledger";
    const scanLimit = o.scanLimit || 12;

    const warnings = [];
    const head = detectHeaderRow(rows, scanLimit);
    warnings.push(...head.warnings);

    const columns = head.columns;
    const headerIdx = head.headerIndex;
    const orders = [];
    const keyCi = head.keyColumn;
    const keyName =
      keyCi >= 0 && head.headerTexts && head.headerTexts.byIndex
        ? head.headerTexts.byIndex[keyCi] || ""
        : "";

    const base = {
      columns,
      headerIndex: headerIdx,
      headerTexts: head.headerTexts,
      warnings,
      keyColumn: keyCi,
      keyColumnName: keyName,
      candidates: head.candidates || [],
    };

    if (headerIdx < 0 || keyCi === undefined || keyCi < 0) {
      return Object.assign({ orders }, base);
    }

    // 没有的列就不比，但要告诉用户"为什么这几项没检查"
    const missing = FIELDS.filter((f) => f !== "order_id" && columns[f] === undefined);
    if (missing.length) {
      warnings.push(
        "这份表里没有「" + missing.map((m) => CN[m] || m).join("」「") + "」这类列，这几项不参与比对"
      );
    }

    const seen = {};
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const excelRow = r + 1; // 1-based，和用户在 Excel 里看到的行号一致
      if (!row.some((c) => (c || "").trim())) continue; // 空行

      const pick = (logical) => {
        const ci = columns[logical];
        if (ci === undefined || ci >= row.length) return "";
        return (row[ci] || "").trim();
      };

      const rawId = pick("order_id");
      const orderId = nz.normalizeOrderId(rawId);
      if (!orderId) continue;

      if (seen[orderId] !== undefined) {
        warnings.push(
          `台账第${excelRow}行与第${seen[orderId]}行的工单号重复（${rawId}），核对时按两条处理`
        );
      } else {
        seen[orderId] = excelRow;
      }

      orders.push({
        orderId,
        phone: pick("phone"),
        subject: pick("subject"),
        owner: pick("owner"),
        status: pick("status"),
        raw: {
          order_id: pick("order_id"),
          phone: pick("phone"),
          subject: pick("subject"),
          owner: pick("owner"),
          status: pick("status"),
        },
        source,
        rowIndex: excelRow,
        confidence: 1.0,
      });
    }

    if (orders.length === 0) {
      warnings.push(`表头下面没有读到数据（「${keyName || "编号"}」这一列是空的？）`);
    }
    return Object.assign({ orders }, base);
  }

  GD.ledger = {
    ALIASES, FIELDS, detectHeaderRow, parseRows, guessKeyColumn, columnStats, looksLikeKeyName,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.ledger;
})(typeof globalThis !== "undefined" ? globalThis : this);
