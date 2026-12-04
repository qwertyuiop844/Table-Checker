/**
 * report.js —— 在浏览器里直接生成 .xlsx 差异报告
 *
 * 不用 SheetJS，自己打包：xlsx 就是一个 ZIP，里面装几个 XML。
 * 浏览器有 CompressionStream('deflate-raw')，能压缩；再补一个 CRC32，
 * 就能写出 Excel / WPS 都能正常打开的文件。
 *
 * 分表规则（和桌面版一致，便于对照）：
 *   汇总 / 漏录 / 忘删 / 忘标注 / 存疑 / 系统识别明细
 * 每张表的第一列都是台账行号，用户可以直接按行号去改。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  // ------------------------------------------------------------------ CRC32
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // ------------------------------------------------------------------- ZIP
  async function deflateRaw(bytes) {
    const cs = new CompressionStream("deflate-raw");
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const reader = cs.readable.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }

  function concat(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }

  /** @param {Array<{name:string, data:Uint8Array}>} entries */
  async function buildZip(entries) {
    const enc = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;

    for (const e of entries) {
      const nameBytes = enc.encode(e.name);
      const raw = e.data;
      const crc = crc32(raw);
      const comp = await deflateRaw(raw);
      const useComp = comp.length < raw.length;
      const payload = useComp ? comp : raw;
      const method = useComp ? 8 : 0;

      const lh = new Uint8Array(30 + nameBytes.length);
      const dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true); // version needed
      dv.setUint16(6, 0x0800, true); // UTF-8 文件名
      dv.setUint16(8, method, true);
      dv.setUint16(10, 0, true); // time
      dv.setUint16(12, 0x21, true); // date 1980-01-01
      dv.setUint32(14, crc, true);
      dv.setUint32(18, payload.length, true);
      dv.setUint32(22, raw.length, true);
      dv.setUint16(26, nameBytes.length, true);
      dv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      chunks.push(lh, payload);

      const cd = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, method, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x21, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, payload.length, true);
      cv.setUint32(24, raw.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      cd.set(nameBytes, 46);
      central.push(cd);

      offset += lh.length + payload.length;
    }

    const cdStart = offset;
    let cdSize = 0;
    for (const c of central) {
      chunks.push(c);
      cdSize += c.length;
    }

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, cdStart, true);
    ev.setUint16(20, 0, true);
    chunks.push(eocd);

    return concat(chunks);
  }

  // ------------------------------------------------------------------ XML
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  }

  const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

  function colName(n) {
    let s = "";
    let x = n;
    while (x > 0) {
      const r = (x - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      x = Math.floor((x - 1) / 26);
    }
    return s;
  }

  function cellXml(ref, value) {
    if (value === null || value === undefined || value === "") return "";
    if (typeof value === "number" && Number.isFinite(value)) {
      return `<c r="${ref}"><v>${value}</v></c>`;
    }
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(value)}</t></is></c>`;
  }

  /**
   * 生成一张 sheet 的 XML
   * @param {Array<Array<any>>} rows
   * @param {Array<number>} widths 每列宽度（字符数）
   */
  function sheetXml(rows, widths) {
    let cols = "";
    if (widths && widths.length) {
      cols = "<cols>";
      widths.forEach((w, i) => {
        cols += `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`;
      });
      cols += "</cols>";
    }

    const body = rows
      .map((row, ri) => {
        const r = ri + 1;
        let cells = "";
        for (let ci = 0; ci < row.length; ci++) {
          cells += cellXml(colName(ci + 1) + r, row[ci]);
        }
        return `<row r="${r}">${cells}</row>`;
      })
      .join("");

    return (
      XML_HEAD +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      cols +
      `<sheetData>${body}</sheetData>` +
      "</worksheet>"
    );
  }

  function buildPackage(sheets) {
    const enc = new TextEncoder();
    const files = [];

    const overrides = sheets
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
      )
      .join("");

    const contentTypes =
      XML_HEAD +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      overrides +
      "</Types>";

    const rootRels =
      XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      "</Relationships>";

    const sheetNodes = sheets
      .map(
        (s, i) =>
          `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
      )
      .join("");

    const workbook =
      XML_HEAD +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      `<sheets>${sheetNodes}</sheets>` +
      "</workbook>";

    const wbRels =
      XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
        )
        .join("") +
      "</Relationships>";

    files.push({ name: "[Content_Types].xml", data: enc.encode(contentTypes) });
    files.push({ name: "_rels/.rels", data: enc.encode(rootRels) });
    files.push({ name: "xl/workbook.xml", data: enc.encode(workbook) });
    files.push({ name: "xl/_rels/workbook.xml.rels", data: enc.encode(wbRels) });
    sheets.forEach((s, i) => {
      files.push({
        name: `xl/worksheets/sheet${i + 1}.xml`,
        data: enc.encode(sheetXml(s.rows, s.widths)),
      });
    });

    return buildZip(files);
  }

  // --------------------------------------------------------------- 组装内容
  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function stamp(d) {
    return (
      `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
      `${pad(d.getHours())}${pad(d.getMinutes())}`
    );
  }

  /**
   * 把核对结果整理成若干张表。
   * @param {object} result reconcile 的返回值
   * @param {object} opts {ledgerName}
   */
  /**
   * S5 引擎的报告：按"结论类型"分表，每条差异都带固定字段。
   *
   * 为什么要把网页值和台账值分两列写，而不是写成一句话：
   * 用户拿到报告是要**改台账**的。改的时候眼睛在一列上看，写成一句话
   * 就得从中间抠，长文本还会被单元格宽度截断。
   */
  function buildS5Sheets(result, opts) {
    const o = opts || {};
    const s = result.stats || {};
    const sheets = [];
    const fields = (result.mapping && result.mapping.fields) || [];
    const keys = fields.filter((f) => f.isKey);
    const cmp = fields.filter((f) => f.enabled && !f.isKey);
    const typeCn = (t) => (GD.diff && GD.diff.TYPE_CN && GD.diff.TYPE_CN[t]) || t;

    const sysHead = (result.systemHeaders || []).filter((c) => c && c.name);
    const ledHead = (result.ledgerHeaders || []).filter((c) => c && c.name);
    const cellsOf = (row, cols) => cols.map((c) => (row && row.cells && row.cells[c.ci]) || "");
    const where = (d) => {
      const ev = (d && d.evidence) || {};
      const sys = ev.system ? `网页第${ev.system.page || 1}页${ev.system.region ? "·" + ev.system.region : ""}` : "";
      const led = ev.ledger ? `台账第${ev.ledger.row}行${ev.ledger.column ? "·" + ev.ledger.column : ""}` : "";
      return { sys, led };
    };

    // ---------------- 汇总 ----------------
    const sum = [];
    sum.push(["表格核对报告"]);
    sum.push([]);
    sum.push(["生成时间", result.generatedAt || ""]);
    sum.push(["台账文件", o.ledgerName || result.ledgerPath || ""]);
    sum.push(["工作表", result.ledgerSheet || ""]);
    sum.push([]);
    sum.push(["比对范围", ""]);
    sum.push(["　网页记录", `${s.systemCount} 条`]);
    sum.push(["　台账记录", `${s.ledgerCount} 条`]);
    sum.push(["　成功匹配", `${s.matchedCount} 条`]);
    sum.push(["　完全一致", `${s.same} 条`]);
    if (s.fuzzy) sum.push(["　措辞差异（按一致处理）", `${s.fuzzy} 处`]);
    sum.push([]);
    sum.push(["差异汇总", ""]);
    sum.push(["　字段内容错误", `${s.fieldError} 条`]);
    sum.push(["　漏录（该补录）", `${s.missingInLedger} 条`]);
    sum.push(["　忘删（该删除）", `${s.extraInLedger} 条`]);
    sum.push(["　重复记录", `${s.duplicate} 条`]);
    sum.push(["　无法匹配（需人工判断）", `${s.unmatched} 条`]);
    if (s.unread) sum.push(["　识别不完整（需重采或补值）", `${s.unread} 格`]);
    if (s.derivedError) sum.push(["　派生公式不符", `${s.derivedError} 行`]);
    sum.push(["　需要人工复核", `${s.needReview} 条`]);
    if (s.formatOnly) {
      sum.push(["　只是写法不同（数值一致）", `${s.formatOnly} 处，已按一致处理`]);
    }
    sum.push([]);
    sum.push(["匹配依据", keys.length ? keys.map((f) => `${f.sysName} ↔ ${f.ledName}`).join(" + ") : "（未指定）"]);
    sum.push(["核对字段", cmp.length ? cmp.map((f) => `${f.sysName} ↔ ${f.ledName}`).join("；") : "（无）"]);
    if (result.warnings && result.warnings.length) {
      sum.push([]);
      sum.push(["提示", ""]);
      for (const w of result.warnings) sum.push(["　", w]);
    }
    sheets.push({ name: "汇总", rows: sum, widths: [30, 72] });

    // ---------------- 字段错误 ----------------
    const fieldDiffs = result.diffs.filter((d) => d.type === "field_error");
    if (fieldDiffs.length) {
      const rows = [["编号", "差异字段", "网页值", "台账值", "判定规则", "需复核", "网页来源", "台账位置", "处理建议"]];
      for (const d of fieldDiffs) {
        const w = where(d);
        rows.push([
          d.orderId || "",
          (d.field && (d.field.ledName || d.field.name)) || "",
          d.systemValue || "",
          d.ledgerValue || "",
          d.ruleNote || d.how || "",
          d.needReview ? "是" : "",
          w.sys,
          w.led,
          d.suggestion || "",
        ]);
      }
      sheets.push({ name: "字段错误", rows, widths: [18, 14, 26, 26, 22, 8, 18, 22, 46] });
    }

    // ---------------- 写法不同（数值一致，不算错） ----------------
    const fmt = result.diffs.find((d) => d.type === "format_only");
    if (fmt && fmt.formatGroup) {
      const g = fmt.formatGroup;
      const rows = [["编号", "字段", "网页值", "台账值", "台账行", "说明"]];
      for (const x of g.samples || []) {
        rows.push([
          x.orderId || "",
          x.field || "",
          x.systemValue || "",
          x.ledgerValue || "",
          x.ledgerRow || "",
          "数值相同，只是显示位数/写法不同，已按一致处理",
        ]);
      }
      const rest = (g.count || 0) - (g.samples || []).length;
      if (rest > 0) rows.push([`…另有 ${rest} 处`, "", "", "", "", "同上，按一致处理"]);
      sheets.push({ name: "写法不同", rows, widths: [18, 22, 20, 20, 10, 44] });
    }

    // ---------------- 漏录 ----------------
    const miss = result.diffs.filter((d) => d.type === "missing_in_ledger");
    if (miss.length) {
      let rows;
      let widths;
      if (sysHead.length) {
        rows = [["编号"].concat(sysHead.map((c) => c.name), ["网页来源", "处理建议"])];
        for (const d of miss) {
          const so = d.systemOrder || {};
          const w = where(d);
          rows.push([d.orderId || ""].concat(cellsOf(so, sysHead), [w.sys, d.suggestion || ""]));
        }
        widths = [18].concat(sysHead.map(() => 16), [18, 46]);
      } else {
        rows = [["编号", "处理建议"]];
        for (const d of miss) rows.push([d.orderId || "", d.suggestion || ""]);
        widths = [18, 60];
      }
      sheets.push({ name: "漏录-该补录", rows, widths });
    }

    // ---------------- 多录 ----------------
    const extra = result.diffs.filter((d) => d.type === "extra_in_ledger");
    if (extra.length) {
      let rows;
      let widths;
      if (ledHead.length) {
        rows = [["台账行号"].concat(ledHead.map((c) => c.name), ["备注", "处理建议"])];
        for (const d of extra) {
          const lo = d.ledgerOrder || {};
          // 隐藏行单独标出来：用户可能是筛掉了，不一定是忘删
          rows.push([lo.rowIndex || ""].concat(cellsOf(lo, ledHead), [lo.hidden ? "Excel 里是隐藏行" : "", d.suggestion || ""]));
        }
        widths = [10].concat(ledHead.map(() => 16), [16, 46]);
      } else {
        rows = [["台账行号", "编号", "处理建议"]];
        for (const d of extra) {
          const lo = d.ledgerOrder || {};
          rows.push([lo.rowIndex || "", d.orderId || "", d.suggestion || ""]);
        }
        widths = [10, 18, 60];
      }
      sheets.push({ name: "多录-该删除", rows, widths });
    }

    // ---------------- 重复 ----------------
    const dup = result.diffs.filter((d) => d.type === "duplicate");
    if (dup.length) {
      const rows = [["编号", "台账出现次数", "网页出现次数", "内容是否相同", "需复核", "台账位置", "处理建议"]];
      for (const d of dup) {
        const g = d.duplicateGroup || {};
        const w = where(d);
        rows.push([
          d.orderId || "",
          g.ledCount || "",
          g.sysCount || "",
          g.identical ? "完全相同" : "不完全相同",
          d.needReview ? "是" : "",
          w.led,
          d.suggestion || "",
        ]);
      }
      sheets.push({ name: "重复记录", rows, widths: [18, 14, 14, 16, 8, 22, 52] });
    }

    // ---------------- 无法匹配 ----------------
    const unm = result.diffs.filter((d) => d.type === "unmatched");
    if (unm.length) {
      const rows = [["网页编号", "疑似台账行", "相同项", "说明", "处理建议"]];
      for (const d of unm) {
        const lo = d.ledgerOrder || {};
        const sp = d.suspect || {};
        rows.push([
          d.orderId || "",
          lo.rowIndex || "",
          sp.total ? `${sp.same}/${sp.total}` : "",
          d.message || "",
          d.suggestion || "",
        ]);
      }
      sheets.push({ name: "无法匹配", rows, widths: [18, 12, 10, 62, 52] });
    }

    // ---------------- 识别不完整 ----------------
    const unreadDiffs = result.diffs.filter((d) => d.type === "unread");
    if (unreadDiffs.length) {
      const rows = [["编号", "字段", "网页值", "台账值", "说明", "处理建议"]];
      for (const d of unreadDiffs) {
        rows.push([
          d.orderId || "",
          (d.field && (d.field.ledName || d.field.name)) || "",
          d.systemValue || "",
          d.ledgerValue || "",
          d.message || "",
          d.suggestion || "",
        ]);
      }
      sheets.push({ name: "识别不完整", rows, widths: [18, 18, 24, 24, 55, 50] });
    }

    const derivedDiffs = result.diffs.filter((d) => d.type === "derived_error");
    if (derivedDiffs.length) {
      const rows = [["编号", "派生列", "台账保存值", "公式计算值", "公式", "台账位置", "处理建议"]];
      for (const d of derivedDiffs) {
        const w = where(d);
        rows.push([
          d.orderId || "",
          (d.field && d.field.name) || "",
          d.ledgerValue || "",
          d.computedValue || "",
          (d.derivedRule && d.derivedRule.expression) || d.ruleNote || "",
          w.led,
          d.suggestion || "",
        ]);
      }
      sheets.push({ name: "公式校验", rows, widths: [18, 16, 18, 18, 42, 22, 50] });
    }

    // ---------------- 需人工复核 ----------------
    const review = result.diffs.filter((d) => d.needReview);
    if (review.length) {
      const rows = [["编号", "差异类型", "差异字段", "网页值", "台账值", "位置", "处理建议"]];
      for (const d of review) {
        const w = where(d);
        rows.push([
          d.orderId || "",
          typeCn(d.type),
          (d.field && (d.field.ledName || d.field.name)) || "",
          d.systemValue || "",
          d.ledgerValue || "",
          [w.sys, w.led].filter(Boolean).join(" / "),
          d.suggestion || "",
        ]);
      }
      sheets.push({ name: "需人工复核", rows, widths: [18, 14, 14, 24, 24, 30, 48] });
    }

    // ---------------- 字段映射 ----------------
    if (fields.length) {
      const HOW = {
        同义列名: "列名同义",
        表头相同: "表头一字不差",
        表头相近: "表头相近",
        按内容推断: "列名不同、内容重叠",
        手动指定: "手动指定",
        沿用上次: "沿用上次保存的映射",
        匹配键: "匹配键",
      };
      const rows = [["网页列", "台账列", "是否核对", "是否匹配键", "怎么配上的"]];
      for (const f of fields) {
        rows.push([
          f.sysName || "",
          f.ledName || "（未映射）",
          f.enabled ? "是" : "否",
          f.isKey ? "是" : "",
          HOW[f.how] || f.how || "",
        ]);
      }
      for (const r of (result.mapping && result.mapping.rules) || []) {
        const how = r.action === "derived"
          ? `派生公式：${r.expression || ""}`
          : r.action === "ignore" ? "用户确认忽略" : "用户确认人工处理";
        rows.push([
          r.source === "model" ? "（云端建议，已确认）" : "（用户规则）",
          r.target || "",
          r.action === "derived" ? "是" : "否",
          "",
          how,
        ]);
      }
      sheets.push({ name: "字段映射", rows, widths: [22, 22, 10, 12, 26] });
    }

    // ---------------- 核对明细 ----------------
    if ((result.matched || []).length) {
      const rows = [["网页编号", "台账行号", "结论", "差异字段数"]];
      const byRecord = new Map();
      for (const d of fieldDiffs) {
        const k = d.orderId;
        byRecord.set(k, (byRecord.get(k) || 0) + 1);
      }
      for (const p of result.matched) {
        const oid = (p.sys && p.sys.orderId) || "";
        const n = byRecord.get(oid) || 0;
        rows.push([oid, (p.led && p.led.rowIndex) || "", n ? "有差异" : "一致", n]);
      }
      sheets.push({ name: "核对明细", rows, widths: [20, 12, 12, 12] });
    }

    return sheets;
  }

  function buildSheets(result, opts) {
    // S5 引擎的结果自带 type/evidence，用新分表；老结构走下面那套（保留兼容）
    if (result && result.engine === "s5") return buildS5Sheets(result, opts);
    const s = result.stats;
    const o = opts || {};
    const sheets = [];

    // 报告里的列跟着"用户那张表"走，不写死 工单号/电话/事项。
    // 没有表头信息（老路径）时才退回固定列。
    const sysHead = (result.systemHeaders || []).filter((c) => c && c.name);
    const ledHead = (result.ledgerHeaders || []).filter((c) => c && c.name);
    const nameOf = (c) => c.name || `第${(c.ci || 0) + 1}列`;
    const cellsOf = (row, cols) => cols.map((c) => (row && row.cells && row.cells[c.ci]) || "");
    const widthsOf = (cols, last) => cols.map(() => 16).concat([last || 46]);

    const sum = [];
    sum.push(["表格核对报告"]);
    sum.push([]);
    sum.push(["生成时间", result.generatedAt || ""]);
    sum.push(["台账文件", o.ledgerName || result.ledgerPath || ""]);
    if (result.ledgerSheet) sum.push(["工作表", result.ledgerSheet]);
    sum.push([]);
    sum.push(["比对范围", ""]);
    sum.push(["　系统页面识别到", `${s.systemCount} 条`]);
    sum.push(["　台账共有", `${s.ledgerCount} 条`]);
    sum.push(["　成功配对", `${s.matchedCount} 条`]);
    sum.push([]);
    sum.push(["差异汇总", ""]);
    sum.push(["　漏录（该往台账补）", `${s.missingInLedger} 条`]);
    sum.push(["　忘删（该从台账删）", `${s.missingInSystem} 条`]);
    if (s.pendingMissingInSystem) {
      sum.push(["　未翻完、暂未判定", `${s.pendingMissingInSystem} 条`]);
    }
    sum.push(["　忘标注（该改台账）", `${s.fieldMismatch} 条`]);
    sum.push(["　存疑（需人工确认）", `${s.ambiguous} 条`]);
    if (result.columnPairs && result.columnPairs.length) {
      sum.push(["　参与比对的列", `${result.columnPairs.length} 列`]);
    }
    if (result.warnings && result.warnings.length) {
      sum.push([]);
      sum.push(["提示", ""]);
      for (const w of result.warnings) sum.push(["　", w]);
    }
    sheets.push({ name: "汇总", rows: sum, widths: [30, 60] });

    const miss = result.diffs.filter((d) => d.kind === "missing_in_ledger");
    if (miss.length) {
      let rows;
      let widths;
      if (sysHead.length) {
        // 页面上有什么列就导什么列——用户照着这一行往台账里补
        rows = [sysHead.map(nameOf).concat(["处理建议"])];
        for (const d of miss) rows.push(cellsOf(d.systemOrder, sysHead).concat([d.suggestion]));
        widths = widthsOf(sysHead, 48);
      } else {
        rows = [["编号", "电话", "内容", "负责人", "状态", "处理建议"]];
        for (const d of miss) {
          const so = d.systemOrder || {};
          rows.push([d.orderId, so.phone || "", so.subject || "", so.owner || "", so.status || "", d.suggestion]);
        }
        widths = [18, 15, 42, 12, 12, 52];
      }
      sheets.push({ name: "漏录-该补录", rows, widths });
    }

    const del = result.diffs.filter((d) => d.kind === "missing_in_system");
    if (del.length) {
      let rows;
      let widths;
      if (ledHead.length) {
        rows = [["台账行号"].concat(ledHead.map(nameOf), ["处理建议"])];
        for (const d of del) {
          const lo = d.ledgerOrder || {};
          rows.push([lo.rowIndex || ""].concat(cellsOf(lo, ledHead), [d.suggestion]));
        }
        widths = widthsOf(ledHead, 48);
        widths[0] = 10;
      } else {
        rows = [["台账行号", "编号", "电话", "内容", "负责人", "状态", "处理建议"]];
        for (const d of del) {
          const lo = d.ledgerOrder || {};
          rows.push([
            lo.rowIndex || "", d.orderId, lo.phone || "", lo.subject || "",
            lo.owner || "", lo.status || "", d.suggestion,
          ]);
        }
        widths = [10, 18, 15, 42, 12, 12, 52];
      }
      sheets.push({ name: "忘删-该删除", rows, widths });
    }

    const mark = result.diffs.filter((d) => d.kind === "field_mismatch");
    if (mark.length) {
      const rows = [["台账行号", "编号", "不一致的列", "系统里的值", "台账里的值", "处理建议"]];
      const FIELD_CN = { status: "状态", owner: "负责人", phone: "电话", subject: "事项" };
      for (const d of mark) {
        const lo = d.ledgerOrder || {};
        const f = (d.fields && d.fields[0]) || {};
        rows.push([
          lo.rowIndex || "", d.orderId, f.header || FIELD_CN[f.name] || f.name || "",
          f.systemValue || "", f.ledgerValue || "", d.suggestion,
        ]);
      }
      sheets.push({ name: "忘标注-该更新", rows, widths: [10, 18, 14, 24, 24, 52] });
    }

    const doubt = result.diffs.filter((d) => d.kind === "ambiguous" || d.kind === "rename");
    if (doubt.length) {
      const rows = [["名称 / 工单号", "情况说明", "处理建议"]];
      for (const d of doubt) rows.push([d.orderId, d.message, d.suggestion]);
      sheets.push({ name: "存疑-待确认", rows, widths: [18, 62, 52] });
    }

    if (result.systemOrders && result.systemOrders.length) {
      let rows;
      let widths;
      if (sysHead.length) {
        rows = [sysHead.map(nameOf)];
        for (const x of result.systemOrders) rows.push(cellsOf(x, sysHead));
        widths = sysHead.map(() => 16);
      } else {
        rows = [["编号", "电话", "内容", "负责人", "状态"]];
        for (const x of result.systemOrders) {
          rows.push([x.orderId, x.phone || "", x.subject || "", x.owner || "", x.status || ""]);
        }
        widths = [18, 15, 42, 12, 12];
      }
      sheets.push({ name: "系统识别明细", rows, widths });
    }

    // 比对了哪几列、按什么配的：用户想复核工具的判断时看这张
    if (result.columnPairs && result.columnPairs.length) {
      const HOW = {
        同义列名: "列名同义",
        表头相同: "表头一字不差",
        表头相近: "表头相近",
        按内容推断: "列名不同、内容重叠",
      };
      const TYPE = {
        number: "数字", date: "日期", phone: "电话", code: "编码",
        short: "短文本", long: "长文本", empty: "空",
      };
      const rows = [["页面上的列", "台账里的列", "按什么配上的", "值类型"]];
      for (const p of result.columnPairs) {
        rows.push([p.sysName || "", p.ledName || "", HOW[p.how] || p.how || "", TYPE[p.type] || p.type || ""]);
      }
      const info = result.columnInfo || {};
      for (const c of info.sysOnly || []) rows.push([c.name || "", "（台账没有这一列）", "没配上，未比对", ""]);
      for (const c of info.ledOnly || []) rows.push(["（页面没有这一列）", c.name || "", "没配上，未比对", ""]);
      sheets.push({ name: "比对了哪些列", rows, widths: [24, 24, 22, 12] });
    }

    return sheets;
  }

  async function buildBytes(result, opts) {
    const sheets = buildSheets(result, opts);
    return await buildPackage(sheets);
  }

  /** 触发下载 */
  function download(result, opts) {
    const name = `核对报告_${stamp(new Date())}.xlsx`;
    return buildBytes(result, opts).then((bytes) => {
      const blob = new Blob([bytes], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        URL.revokeObjectURL(url);
        a.remove();
      }, 8000);
      return name;
    });
  }

  GD.report = { buildSheets, buildBytes, download, buildZip, crc32 };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.report;
})(typeof globalThis !== "undefined" ? globalThis : this);
