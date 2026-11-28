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
 *   const wb = await GD.xlsx.read(arrayBuffer);      // {sheets:[{name, rows}]}
 *   const rows = wb.sheets[0].rows;                  // string[][]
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
    while ((m = re.exec(xml))) list.push(collectT(m[1]));
    return list;
  }

  function colToIndex(letters) {
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }

  const ROW_RE = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  const CELL_RE = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

  /** 把一张 sheet 的 XML 解成 string[][]，第 0 行对应 Excel 第 1 行 */
  function parseSheet(xml, shared) {
    const grid = [];
    if (!xml) return grid;

    ROW_RE.lastIndex = 0;
    let rm;
    while ((rm = ROW_RE.exec(xml))) {
      const rowAttrs = rm[1] || "";
      const rowBody = rm[2] || "";
      const rowNo = parseInt((rowAttrs.match(/\br="(\d+)"/) || [])[1], 10);

      const cells = [];
      CELL_RE.lastIndex = 0;
      let cm;
      while ((cm = CELL_RE.exec(rowBody))) {
        const attrs = cm[1] || "";
        const body = cm[2] || "";
        const ref = (attrs.match(/\br="([A-Z]+)(\d+)"/) || [])[1];
        if (!ref) continue;
        const type = (attrs.match(/\bt="([^"]*)"/) || [])[1] || "";

        let value = "";
        if (type === "s") {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const idx = vm ? parseInt(unescapeXml(vm[1]), 10) : NaN;
          value = Number.isFinite(idx) && shared[idx] !== undefined ? shared[idx] : "";
        } else if (type === "inlineStr") {
          value = collectT(body);
        } else if (type === "str") {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          value = vm ? unescapeXml(vm[1]) : "";
        } else if (type === "b") {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          value = vm && vm[1].trim() === "1" ? "TRUE" : "FALSE";
        } else {
          const vm = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          value = vm ? unescapeXml(vm[1]) : "";
        }
        cells[colToIndex(ref)] = value;
      }

      // Excel 里可能有空行或行号跳跃，按真实行号落位
      const target = Number.isFinite(rowNo) && rowNo > 0 ? rowNo - 1 : grid.length;
      grid[target] = cells;
    }

    // 补齐稀疏位置，让每行等长，上层就不用到处判 undefined
    let width = 0;
    for (const r of grid) if (r && r.length > width) width = r.length;
    const out = [];
    for (let i = 0; i < grid.length; i++) {
      const row = grid[i] || [];
      const fixed = new Array(width);
      for (let c = 0; c < width; c++) fixed[c] = row[c] === undefined ? "" : String(row[c]);
      out.push(fixed);
    }
    return out;
  }

  /** 从 workbook.xml + rels 里读出「工作表名 → 包内路径」，保持 Excel 里的顺序 */
  async function listSheets(zip) {
    const wbXml = await zip.readText("xl/workbook.xml");
    const relsXml = await zip.readText("xl/_rels/workbook.xml.rels");
    const out = [];

    if (wbXml && relsXml) {
      const relMap = new Map();
      const relRe = /<Relationship\b([^>]*)\/?>/g;
      let m;
      while ((m = relRe.exec(relsXml))) {
        const attrs = m[1];
        const id = (attrs.match(/\bId="([^"]*)"/) || [])[1];
        const target = (attrs.match(/\bTarget="([^"]*)"/) || [])[1];
        if (!id || !target) continue;
        const path = target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "");
        relMap.set(id, path);
      }

      const sheetRe = /<sheet\b([^>]*)\/?>/g;
      while ((m = sheetRe.exec(wbXml))) {
        const attrs = m[1];
        const name = unescapeXml((attrs.match(/\bname="([^"]*)"/) || [])[1] || "");
        const rid = (attrs.match(/\br:id="([^"]*)"/) || attrs.match(/\bid="([^"]*)"/) || [])[1];
        const path = relMap.get(rid);
        if (path) out.push({ name: name || path.split("/").pop(), path });
      }
    }

    if (out.length === 0) {
      // 兜底：没有 workbook 信息时，按文件名顺序读 worksheets/
      const names = zip
        .names()
        .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
        .sort((a, b) => {
          const na = parseInt(a.match(/(\d+)\.xml$/)[1], 10);
          const nb = parseInt(b.match(/(\d+)\.xml$/)[1], 10);
          return na - nb;
        });
      for (const n of names) out.push({ name: n.split("/").pop().replace(".xml", ""), path: n });
    }
    return out;
  }

  /**
   * 读取整个工作簿。
   * @param {ArrayBuffer} buffer 文件二进制
   * @returns {Promise<{sheets: Array<{name: string, rows: string[][]}>}>}
   */
  async function read(buffer) {
    const zip = await openZip(buffer);
    const shared = parseSharedStrings(await zip.readText("xl/sharedStrings.xml"));
    const metas = await listSheets(zip);
    if (metas.length === 0) throw new Error("这个文件里没有找到工作表");

    const sheets = [];
    for (const meta of metas) {
      const xml = await zip.readText(meta.path);
      sheets.push({ name: meta.name, rows: parseSheet(xml, shared) });
    }
    return { sheets };
  }

  GD.xlsx = { read, _parseSheet: parseSheet, _openZip: openZip };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.xlsx;
})(typeof globalThis !== "undefined" ? globalThis : this);
