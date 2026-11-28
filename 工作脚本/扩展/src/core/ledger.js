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
      "order", "id",
    ],
    phone: [
      "电话", "来电号码", "联系电话", "手机号", "手机号码", "联系方式", "来电人电话",
      "phone", "tel", "mobile",
    ],
    subject: [
      "事项", "诉求", "内容", "标题", "诉求内容", "反映内容", "问题描述", "工单标题",
      "subject", "title", "content",
    ],
    owner: [
      "负责人", "承办人", "承办单位", "责任单位", "处理人", "承办部门", "归口单位",
      "owner", "assignee",
    ],
    status: [
      "状态", "办理状态", "处理状态", "工单状态", "进度", "阶段",
      "status", "state",
    ],
  };

  const FIELDS = ["order_id", "phone", "subject", "owner", "status"];
  const CN = { order_id: "工单号", phone: "电话", subject: "事项", owner: "负责人", status: "状态" };

  /**
   * 在前 scanLimit 行里找表头。
   * 命中 2 个及以上字段才算表头——只命中 1 个多半是"注：工单号一经录入不得修改"这类说明文字。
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

    if (bestScore < 2) {
      warnings.push(
        "没能在前 12 行里认出表头（至少需要认出 2 列，比如「工单号」「电话」）。请确认台账前 12 行内有列名。"
      );
      return { headerIndex: -1, columns: {}, headerTexts: {}, warnings };
    }

    if (bestHits.order_id === undefined) {
      warnings.push("表头里没找到工单号列（工单号/工单编号/单号/编号），无法核对");
    }
    const missing = FIELDS.filter((f) => bestHits[f] === undefined);
    if (missing.length && bestHits.order_id !== undefined) {
      warnings.push(
        "台账缺少这些列：" + missing.map((m) => CN[m] || m).join("、") + "（缺的列不参与比对）"
      );
    }
    return { headerIndex: bestIdx, columns: bestHits, headerTexts: bestTexts, warnings };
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

    if (headerIdx < 0 || columns.order_id === undefined) {
      return { orders, columns, headerIndex: headerIdx, headerTexts: head.headerTexts, warnings };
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
      warnings.push("表头下面没有读到任何工单（工单号列全是空的？）");
    }
    return { orders, columns, headerIndex: headerIdx, headerTexts: head.headerTexts, warnings };
  }

  GD.ledger = { ALIASES, FIELDS, detectHeaderRow, parseRows };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.ledger;
})(typeof globalThis !== "undefined" ? globalThis : this);
