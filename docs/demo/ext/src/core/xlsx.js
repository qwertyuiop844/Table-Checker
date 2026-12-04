/**
 * xlsx.js —— 在浏览器里读 .xlsx，零依赖
 *
 * 为什么不用 SheetJS：
 *   1. 扩展要能离线用，不能依赖 CDN；
 *   2. 为了读一张台账引入近 1MB 的库，加载和审核都不划算；
 *   3. .xlsx 本质是 ZIP + 几个 XML，浏览器自带的 DecompressionStream
 *      就能解开，剩下的是取数，不需要完整的表格库。
 *
 * 只做"读"：不写、不保存、不碰用户的原文件。
 *
 * 用法：
 *   const wb = await GD.xlsx.read(arrayBuffer);
 *   wb.sheets[0].rows      // string[][]  用于比较的值（日期已转成 YYYY-MM-DD）
 *   wb.sheets[0].display   // string[][]  单元格在 Excel 里看到的样子（金额带符号/千分位）
 *   wb.sheets[0].cells     // Map "r,c" → {formula, comment, merged, hiddenCol, numFmt, raw}
 *
 * 关于"用来比较的值"和"看到的样子"为什么要分开：
 *   金额 1234.5 在 Excel 里显示成「¥1,234.50」。如果比较时也用它，
 *   1234.567 就会被显示成 1,234.57，跟 1,234.57 判等 —— 假一致。
 *   所以比较用原始数值字符串，display 只在"证据"里给人看。
 *
 *   但日期和百分比必须换算：Excel 里日期存的是 45678 这种序列号，
 *   百分比存的是 0.0645。不换算就不是同一个东西，比出来全是假差异。
 *   百分比换算后不再按显示位数取整（6.451% 仍是 6.451%），
 *   否则 6.451 和 6.455 会被四舍五入成同一个值。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const SIG_EOCD = 0x06054b50;
  const SIG_CD = 0x02014b50;
  const SIG_LOCAL = 0x04034b50;

  const decoder = new TextDecoder("utf-8");

  /** deflate-raw 解压（ZIP 里 method=8 用的就是它） */
  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("当前浏览器版本过低，无法解压 xlsx。请升级到 Edge 116 以上。");
    }
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const reader = ds.readable.getReader();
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

  /** 读 ZIP 中央目录，返回能按名字取内容的读取器 */
  async function openZip(buffer) {
    const u8 = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const len = u8.length;

    if (len < 22 || view.getUint32(0, true) !== SIG_LOCAL) {
      throw new Error("这个文件不是 .xlsx（可能是 .xls 旧格式，请在 Excel 里另存为 .xlsx）");
    }

    // 从尾部往前找 EOCD（注释最长 65535）
    let eocd = -1;
    const floor = Math.max(0, len - 22 - 65535);
    for (let i = len - 22; i >= floor; i--) {
      if (view.getUint32(i, true) === SIG_EOCD) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("文件已损坏或不完整（找不到 ZIP 结束标记）");

    const count = view.getUint16(eocd + 10, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    const entries = new Map();
    let p = cdOffset;

    for (let i = 0; i < count; i++) {
      if (p + 46 > len || view.getUint32(p, true) !== SIG_CD) break;
      const method = view.getUint16(p + 10, true);
      const compSize = view.getUint32(p + 20, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const localOffset = view.getUint32(p + 42, true);
      const name = decoder.decode(u8.subarray(p + 46, p + 46 + nameLen));
      entries.set(name, { method, compSize, localOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }

    return {
      names: () => Array.from(entries.keys()),
      has: (name) => entries.has(name),
      async read(name) {
        const e = entries.get(name);
        if (!e) return null;
        const lh = e.localOffset;
        if (view.getUint32(lh, true) !== SIG_LOCAL) {
          throw new Error(`压缩包内条目损坏：${name}`);
        }
        const start = lh + 30 + view.getUint16(lh + 26, true) + view.getUint16(lh + 28, true);
        const data = u8.subarray(start, start + e.compSize);
        if (e.method === 0) return data;
        if (e.method === 8) return await inflateRaw(data);
        throw new Error(`不支持的压缩方式（method=${e.method}），请用 Excel 重新另存`);
      },
      async readText(name) {
        const bytes = await this.read(name);
        return bytes ? decoder.decode(bytes) : null;
      },
    };
  }

  function unescapeXml(s) {
    return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (all, e) => {
      switch (e) {
        case "lt": return "<";
        case "gt": return ">";
        case "amp": return "&";
        case "quot": return '"';
        case "apos": return "'";
        default: {
          const code = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : all;
        }
      }
    });
  }

  /** 取一段 XML 里所有 <t> 文本拼起来（富文本会被拆成多个 <t>） */
  function collectT(xml) {
    let out = "";
    const re = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let m;
    while ((m = re.exec(xml))) out += unescapeXml(m[1]);
    return out;
  }

  function parseSharedStrings(xml) {
    const list = [];
    if (!xml) return list;
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(xml))) {
      // <rPh> 是日文注音，不属于单元格内容，去掉再取文字
      list.push(collectT(m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, "")));
    }
    return list;
  }

  function colToIndex(letters) {
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }

  // ------------------------------------------------------------ 数字格式
  /**
   * 内置格式号。只列会影响"值长什么样"的那些，其余按 General 处理。
   * 27~36、50~58 是各国日期格式（含中文），Excel 里很常见。
   */
  const BUILTIN_FMT = {
    0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00",
    9: "0%", 10: "0.00%", 11: "0.00E+00", 12: "# ?/?", 13: "# ??/??",
    14: "yyyy-mm-dd", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy",
    18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss",
    22: "yyyy-mm-dd h:mm",
    37: "#,##0 ;(#,##0)", 38: "#,##0 ;[Red](#,##0)",
    39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;[Red](#,##0.00)",
    45: "mm:ss", 46: "[h]:mm:ss", 47: "mmss.0", 48: "##0.0E+0", 49: "@",
  };
  for (let i = 27; i <= 36; i++) BUILTIN_FMT[i] = "yyyy-mm-dd";
  for (let i = 50; i <= 58; i++) BUILTIN_FMT[i] = "yyyy-mm-dd";

  /**
   * 把格式串归类。返回 {kind, dec, group, symbol}
   *   kind: general / number / percent / currency / date / datetime / time / text
   *
   * 分类只看"会影响值含义"的部分：日期、百分比、货币符号。
   * 小数位和千分位只影响显示，不影响比较（比较用原始数值）。
   */
  function classifyFormat(code) {
    let s = String(code == null ? "" : code).trim();
    if (!s || /^general$/i.test(s) || s === "@") {
      return { kind: s === "@" ? "text" : "general", dec: 0, group: false, symbol: "" };
    }

    // 去掉字面量、转义、占位符、条件色：这些是显示用的，不是语义
    const literals = [];
    s = s
      .replace(/"([^"]*)"/g, (all, t) => {
        literals.push(t);
        return "";
      })
      .replace(/\\./g, "")
      .replace(/_.|\*./g, "")
      .replace(/\[(?!h\]|m\]|s\])[^\]]*\]/gi, ""); // 保留 [h] [m] [s]

    const rawLower = String(code).toLowerCase();
    const hasPercent = s.indexOf("%") >= 0;
    // 日期/时间的判据：有 y 或 d，或同时有 m 和 h/s（m 单用可能是月，也可能是分钟）
    const hasY = /y/.test(s);
    const hasD = /d/.test(s);
    const hasH = /h/.test(s);
    const hasS = /s/.test(s);
    const hasM = /m/.test(s);
    const isDate = hasY || hasD;
    const isTime = hasH || hasS || /\[h\]|\[m\]|\[s\]/i.test(rawLower);

    const symMatch = String(code).match(/[¥￥$€£]/) || String(code).match(/\[\$([^-\]]+)/);
    const symbol = symMatch ? symMatch[1] || symMatch[0] : "";
    const group = /#,#|#,##/.test(s) || /,#/.test(s);
    const decMatch = s.match(/\.(0+)/);
    const dec = decMatch ? decMatch[1].length : 0;

    if (hasPercent) return { kind: "percent", dec, group, symbol: "" };
    if (isDate && isTime) return { kind: "datetime", dec: 0, group: false, symbol: "" };
    if (isDate) return { kind: "date", dec: 0, group: false, symbol: "" };
    if (isTime && hasM) return { kind: "time", dec: 0, group: false, symbol: "" };
    if (symbol || /\[\$/.test(String(code))) {
      return { kind: "currency", dec: dec || 2, group: true, symbol: symbol || "¥" };
    }
    if (/^(0|#|,|\?)+$/.test(s.replace(/[^0#?,]/g, "")) && s.replace(/[^0#?,]/g, "")) {
      return { kind: "number", dec, group, symbol: "" };
    }
    return { kind: "number", dec, group, symbol: "" };
  }

  /** 解析 styles.xml：拿到"样式下标 → 数字格式"的映射 */
  function parseStyles(xml) {
    const out = { byIndex: [] };
    if (!xml) return out;

    const custom = new Map();
    const fmtRe = /<numFmt\b([^>]*)\/?>/g;
    let m;
    while ((m = fmtRe.exec(xml))) {
      const a = m[1];
      const id = Number((a.match(/\bnumFmtId="(\d+)"/) || [])[1]);
      const code = unescapeXml((a.match(/\bformatCode="([^"]*)"/) || [])[1] || "");
      if (Number.isFinite(id)) custom.set(id, code);
    }

    const xfsBlock = xml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
    if (!xfsBlock) return out;
    const xfRe = /<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g;
    while ((m = xfRe.exec(xfsBlock[1]))) {
      const a = m[1];
      const fmtId = Number((a.match(/\bnumFmtId="(\d+)"/) || [])[1] || 0);
      const code = custom.has(fmtId) ? custom.get(fmtId) : BUILTIN_FMT[fmtId] || "General";
      const cls = classifyFormat(code);
      out.byIndex.push(Object.assign({ fmtId, code }, cls));
    }
    return out;
  }

  // -------------------------------------------------------------- 日期序列号
  const pad2 = (n) => String(n).padStart(2, "0");

  /**
   * Excel 日期序列号 → 日期各部分。
   *
   * 两套纪元：
   *   1900 系统（默认）：序列 1 = 1900-01-01。Excel 认为 1900 年是闰年，
   *     凭空多了一个 1900-02-29（序列 60）。所以序列 <=59 从 1899-12-31 起算，
   *     >=61 从 1899-12-30 起算。序列 60 本身是个不存在的日期，按 02-28 处理。
   *   1904 系统（老 Mac）：序列 0 = 1904-01-01。
   */
  function serialToParts(serial, date1904) {
    const n = Number(serial);
    if (!Number.isFinite(n)) return null;

    let base;
    if (date1904) base = Date.UTC(1904, 0, 1);
    else base = n >= 61 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31);

    const dayPart = Math.floor(n);
    const frac = n - dayPart;
    // 用 UTC 计算，避免本地时区把日期挪一天
    const ms = base + dayPart * 86400000 + Math.round(frac * 86400000);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    if (d.getUTCFullYear() < 1900 || d.getUTCFullYear() > 2200) return null;

    let totalSec = Math.round(frac * 86400);
    // 浮点误差可能把 23:59:59.999 进位到 24:00:00
    if (totalSec >= 86400) totalSec = 86399;
    return {
      y: d.getUTCFullYear(),
      mo: d.getUTCMonth() + 1,
      d: d.getUTCDate(),
      h: Math.floor(totalSec / 3600),
      mi: Math.floor((totalSec % 3600) / 60),
      s: totalSec % 60,
      serial: n,
    };
  }

  function partsToText(p, kind) {
    if (!p) return "";
    const day = `${p.y}-${pad2(p.mo)}-${pad2(p.d)}`;
    const hms = `${pad2(p.h)}:${pad2(p.mi)}`;
    if (kind === "time") return p.s ? `${hms}:${pad2(p.s)}` : hms;
    if (kind === "datetime") return `${day} ${p.s ? `${hms}:${pad2(p.s)}` : hms}`;
    return day;
  }

  /** 百分比：0.0645 → "6.45%"。不按格式位数取整，避免 6.451 与 6.455 被抹平 */
  function percentText(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return String(raw);
    const v = n * 100;
    const s = Math.abs(v) < 1e-12 ? "0" : String(Number(v.toFixed(6)));
    return s + "%";
  }

  /** 金额/数字的"看到的样子"：¥ + 千分位 + 固定小数（只用于证据展示） */
  function numberDisplay(raw, cls) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return String(raw);
    let s = n.toFixed(cls.dec || 0);
    if (cls.group) {
      const [i, f] = s.split(".");
      s = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (f ? "." + f : "");
    }
    return (cls.symbol || "") + s;
  }

  // ---------------------------------------------------------------- 工作表
  const ROW_RE = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  const CELL_RE = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

  /**
   * 解析一张 sheet。
   * @returns {{rows, display, cells, merges, hiddenRows, hiddenCols, comments, warnings}}
   */
  function parseSheet(xml, shared, styles, opts) {
    const o = opts || {};
    const date1904 = Boolean(o.date1904);
    const byIndex = (styles && styles.byIndex) || [];
    const cells = new Map();
    const merges = [];
    const hiddenRows = [];
    const hiddenCols = [];
    const comments = Object.assign({}, o.comments || {});
    const warnings = [];

    if (!xml) return { rows: [], display: [], cells, merges, hiddenRows, hiddenCols, comments, warnings };

    // ---- 隐藏列：<col min max hidden="1"> ----
    const colsBlock = xml.match(/<cols>([\s\S]*?)<\/cols>/);
    if (colsBlock) {
      const colRe = /<col\b([^>]*?)\/?>/g;
      let cm;
      while ((cm = colRe.exec(colsBlock[1]))) {
        const a = cm[1];
        if (!/\bhidden="(1|true)"/.test(a)) continue;
        const min = Number((a.match(/\bmin="(\d+)"/) || [])[1]);
        const max = Number((a.match(/\bmax="(\d+)"/) || [])[1]);
        if (!Number.isFinite(min)) continue;
        for (let c = min; c <= (Number.isFinite(max) ? max : min); c++) hiddenCols.push(c - 1);
      }
    }

    // ---- 合并单元格 ----
    const mergeBlock = xml.match(/<mergeCells\b[^>]*>([\s\S]*?)<\/mergeCells>/);
    if (mergeBlock) {
      const mRe = /<mergeCell\b[^>]*ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/g;
      let mm;
      while ((mm = mRe.exec(mergeBlock[1]))) {
        merges.push({
          r1: Number(mm[2]) - 1, c1: colToIndex(mm[1]),
          r2: Number(mm[4]) - 1, c2: colToIndex(mm[3]),
        });
      }
    }

    let maxR = -1;
    let maxC = -1;
    ROW_RE.lastIndex = 0;
    let rm;
    while ((rm = ROW_RE.exec(xml))) {
      const rowAttrs = rm[1] || "";
      const rowBody = rm[2] || "";
      const rowNo = parseInt((rowAttrs.match(/\br="(\d+)"/) || [])[1], 10);
      if (!Number.isFinite(rowNo)) continue;
      const r = rowNo - 1;
      if (/\bhidden="(1|true)"/.test(rowAttrs)) hiddenRows.push(r);
      if (r > maxR) maxR = r;

      CELL_RE.lastIndex = 0;
      let cm;
      while ((cm = CELL_RE.exec(rowBody))) {
        const attrs = cm[1] || "";
        const body = cm[2] || "";
        const ref = (attrs.match(/\br="([A-Z]+)(\d+)"/) || [])[1];
        if (!ref) continue;
        const c = colToIndex(ref);
        if (c > maxC) maxC = c;
        const type = (attrs.match(/\bt="([^"]*)"/) || [])[1] || "";
        const sIdx = Number((attrs.match(/\bs="(\d+)"/) || [])[1] || 0);
        const cls = byIndex[sIdx] || { kind: "general", dec: 0, group: false, symbol: "" };

        const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const rawV = vm ? unescapeXml(vm[1]) : "";
        const fm = body.match(/<f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/);
        const formula = fm
          ? (fm[2] ? unescapeXml(fm[2]) : `<共享公式 ${(fm[1].match(/\bsi="(\d+)"/) || [])[1] || ""}>`)
          : "";

        let value = "";
        let display = "";
        let kind = "text";

        if (type === "s") {
          const idx = parseInt(rawV, 10);
          value = Number.isFinite(idx) && shared[idx] !== undefined ? shared[idx] : "";
          display = value;
        } else if (type === "inlineStr") {
          value = collectT(body);
          display = value;
        } else if (type === "str") {
          value = rawV;
          display = value;
        } else if (type === "b") {
          value = rawV.trim() === "1" ? "TRUE" : "FALSE";
          display = value;
        } else if (type === "e") {
          value = rawV || "#ERR";
          display = value;
        } else if (type === "d") {
          value = rawV.replace(/T00:00:00(\.0+)?Z?$/, "").replace(/T/, " ");
          display = value;
        } else {
          // 数值：按格式决定怎么读
          kind = cls.kind;
          if (rawV === "") {
            value = "";
          } else if (cls.kind === "date" || cls.kind === "datetime" || cls.kind === "time") {
            value = partsToText(serialToParts(rawV, date1904), cls.kind);
            display = value;
          } else if (cls.kind === "percent") {
            value = percentText(rawV);
            display = value;
          } else {
            value = rawV;
            display = cls.kind === "general" || cls.kind === "text"
              ? rawV
              : numberDisplay(rawV, cls);
          }
          if (value === "") display = "";
        }

        if (value === "" && !formula) continue;

        cells.set(`${r},${c}`, {
          r, c, value, display, type, kind,
          raw: rawV,
          formula,
          numFmt: cls.code || "",
          merged: false,
          hiddenCol: false,
          hiddenRow: false,
        });
      }
    }

    // ---- 合并单元格展开 ----
    // 纵向合并（部门一栏跨 5 行）在数据里就是"这 5 行都是这个值"，必须填下去，
    // 否则 4 行读出来是空，跟页面对比时会凭空多出"Excel 漏填"。
    // 横向合并（标题跨 7 列）不填：填了会让同一段文字在 7 个列名里重复。
    for (const m of merges) {
      const anchor = cells.get(`${m.r1},${m.c1}`);
      if (!anchor) continue;
      for (let r = m.r1; r <= m.r2; r++) {
        for (let c = m.c1; c <= m.c2; c++) {
          if (r === m.r1 && c === m.c1) continue;
          if (r !== m.r1) {
            // 纵向：只在空位上补
            if (!cells.has(`${r},${c}`)) {
              cells.set(`${r},${c}`, Object.assign({}, anchor, {
                r, c, merged: true, formula: "", raw: anchor.raw,
              }));
            }
          }
        }
      }
      if (m.r2 > m.r1) maxR = Math.max(maxR, m.r2);
      if (m.c2 > m.c1) maxC = Math.max(maxC, m.c2);
    }

    // ---- 批注：只作为证据，绝不进数据 ----
    for (const key of Object.keys(comments)) {
      const cell = cells.get(keyToRC(key, 0));
      if (cell) cell.comment = comments[key].text;
    }

    // ---- 拍平 ----
    const height = maxR + 1;
    const width = maxC + 1;
    const rows = [];
    const displayRows = [];
    for (let r = 0; r < height; r++) {
      const row = new Array(width).fill("");
      const disp = new Array(width).fill("");
      for (let c = 0; c < width; c++) {
        const cell = cells.get(`${r},${c}`);
        if (!cell) continue;
        row[c] = String(cell.value == null ? "" : cell.value);
        disp[c] = String(cell.display == null ? cell.value : cell.display);
        if (hiddenRows.indexOf(r) >= 0) cell.hiddenRow = true;
        if (hiddenCols.indexOf(c) >= 0) cell.hiddenCol = true;
      }
      rows.push(row);
      displayRows.push(disp);
    }

    if (hiddenCols.length) {
      warnings.push(`有 ${new Set(hiddenCols).size} 列是隐藏的，默认不参与核对（可在字段映射里打开）`);
    }
    if (hiddenRows.length) {
      warnings.push(`有 ${hiddenRows.length} 行是隐藏的（可能是筛选掉的），核对时仍会算进来`);
    }

    return { rows, display: displayRows, cells, merges, hiddenRows, hiddenCols, comments, warnings };
  }

  /** "B3" → "2,1"（0 基），用于把批注挂回单元格 */
  function keyToRC(ref, rowOffset) {
    const m = String(ref || "").match(/^([A-Z]+)(\d+)$/);
    if (!m) return "";
    return `${Number(m[2]) - 1 + (rowOffset || 0)},${colToIndex(m[1])}`;
  }

  // ---------------------------------------------------------------- 批注
  function parseComments(xml) {
    const out = {};
    if (!xml) return out;
    const authors = [];
    const aBlock = xml.match(/<authors>([\s\S]*?)<\/authors>/);
    if (aBlock) {
      const aRe = /<author>([\s\S]*?)<\/author>/g;
      let am;
      while ((am = aRe.exec(aBlock[1]))) authors.push(unescapeXml(am[1]));
    }
    const cRe = /<comment\b([^>]*?)>([\s\S]*?)<\/comment>/g;
    let m;
    while ((m = cRe.exec(xml))) {
      const ref = (m[1].match(/\bref="([A-Z]+\d+)"/) || [])[1];
      const authorId = Number((m[1].match(/\bauthorId="(\d+)"/) || [])[1] || 0);
      const text = collectT(m[2]);
      if (ref && text) out[ref] = { text, author: authors[authorId] || "" };
    }
    return out;
  }

  function parseThreadedComments(xml) {
    const out = {};
    if (!xml) return out;
    const re = /<threadedComment\b([^>]*?)>([\s\S]*?)<\/threadedComment>/g;
    let m;
    while ((m = re.exec(xml))) {
      const ref = (m[1].match(/\bref="([A-Z]+\d+)"/) || [])[1];
      const text = collectT(m[2]);
      if (ref && text) out[ref] = { text, author: "" };
    }
    return out;
  }

  /** 相对路径归一化：xl/worksheets/ + ../comments1.xml → xl/comments1.xml */
  function resolvePath(baseDir, target) {
    const raw = target.startsWith("/") ? target.slice(1) : baseDir + target;
    const out = [];
    for (const part of raw.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    return out.join("/");
  }

  /** 从工作表的 rels 里找批注文件 */
  async function commentsFor(zip, sheetPath) {
    const dir = sheetPath.replace(/[^/]*$/, "");
    const relsPath = `${dir}_rels/${sheetPath.split("/").pop()}.rels`;
    const relsXml = await zip.readText(relsPath);
    if (!relsXml) return {};
    const base = dir;
    let legacy = null;
    let threaded = null;
    const relRe = /<Relationship\b([^>]*?)\/?>/g;
    let m;
    while ((m = relRe.exec(relsXml))) {
      const type = (m[1].match(/\bType="([^"]*)"/) || [])[1] || "";
      const target = (m[1].match(/\bTarget="([^"]*)"/) || [])[1];
      if (!target) continue;
      if (/\/comments$/.test(type)) legacy = resolvePath(base, target);
      else if (/threadedComment$/.test(type)) threaded = resolvePath(base, target);
    }
    const out = {};
    if (legacy) Object.assign(out, parseComments(await zip.readText(legacy)));
    if (threaded) Object.assign(out, parseThreadedComments(await zip.readText(threaded)));
    return out;
  }

  /** 从 workbook.xml 里读出工作表列表（保持 Excel 里的顺序），含隐藏状态与纪元 */
  async function readWorkbookInfo(zip) {
    const wbXml = (await zip.readText("xl/workbook.xml")) || "";
    const relsXml = (await zip.readText("xl/_rels/workbook.xml.rels")) || "";
    const out = { sheets: [], date1904: false };

    const pr = wbXml.match(/<workbookPr\b([^>]*?)\/?>/);
    if (pr && /date1904="(1|true)"/.test(pr[1])) out.date1904 = true;

    if (wbXml && relsXml) {
      const relMap = new Map();
      const relRe = /<Relationship\b([^>]*?)\/?>/g;
      let m;
      while ((m = relRe.exec(relsXml))) {
        const id = (m[1].match(/\bId="([^"]*)"/) || [])[1];
        const target = (m[1].match(/\bTarget="([^"]*)"/) || [])[1];
        if (!id || !target) continue;
        relMap.set(id, resolvePath("xl/", target));
      }

      const sheetRe = /<sheet\b([^>]*?)\/?>/g;
      while ((m = sheetRe.exec(wbXml))) {
        const attrs = m[1];
        const name = unescapeXml((attrs.match(/\bname="([^"]*)"/) || [])[1] || "");
        const rid = (attrs.match(/\br:id="([^"]*)"/) || attrs.match(/\bid="([^"]*)"/) || [])[1];
        const state = (attrs.match(/\bstate="([^"]*)"/) || [])[1] || "visible";
        const path = relMap.get(rid);
        if (path) out.sheets.push({ name: name || path.split("/").pop(), path, state });
      }
    }

    if (out.sheets.length === 0) {
      const names = zip.names()
        .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
        .sort((a, b) => {
          const na = parseInt(a.match(/(\d+)\.xml$/)[1], 10);
          const nb = parseInt(b.match(/(\d+)\.xml$/)[1], 10);
          return na - nb;
        });
      for (const n of names) {
        out.sheets.push({ name: n.split("/").pop().replace(".xml", ""), path: n, state: "visible" });
      }
    }
    return out;
  }

  /**
   * 读取整个工作簿（含样式/合并/隐藏/批注）。
   * @returns {Promise<{sheets: Array<object>, date1904: boolean}>}
   */
  async function read(buffer) {
    const zip = await openZip(buffer);
    const shared = parseSharedStrings(await zip.readText("xl/sharedStrings.xml"));
    const styles = parseStyles(await zip.readText("xl/styles.xml"));
    const info = await readWorkbookInfo(zip);
    if (!info.sheets.length) throw new Error("这个文件里没有找到工作表");

    const sheets = [];
    for (let i = 0; i < info.sheets.length; i++) {
      const meta = info.sheets[i];
      const xml = await zip.readText(meta.path);
      let comments = {};
      try {
        comments = await commentsFor(zip, meta.path);
      } catch (e) {
        // 批注读不出来不影响读数据
      }
      const parsed = parseSheet(xml, shared, styles, { date1904: info.date1904, comments });
      sheets.push(Object.assign({
        index: i,
        name: meta.name,
        state: meta.state,
        path: meta.path,
      }, parsed));
    }
    return { sheets, date1904: info.date1904 };
  }

  GD.xlsx = {
    read,
    // 给测试用的纯函数
    _parseSheet: (xml, shared) => parseSheet(xml, shared, null, {}),
    _openZip: openZip,
    parseStyles,
    classifyFormat,
    serialToParts,
    parseComments,
    resolvePath,
    BUILTIN_FMT,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.xlsx;
})(typeof globalThis !== "undefined" ? globalThis : this);
