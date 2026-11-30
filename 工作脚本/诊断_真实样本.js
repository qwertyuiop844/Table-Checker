"use strict";
const fs = require("fs");
const path = require("path");
require("./扩展/src/core/normalize.js");
const xlsx = require("./扩展/src/core/xlsx.js");
const ledger = require("./扩展/src/core/ledger.js");
const columns = require("./扩展/src/core/columns.js");

const files = process.argv.slice(2);
(async () => {
  for (const file of files) {
    const buf = fs.readFileSync(file);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const wb = await xlsx.read(ab);
    console.log("\n=== " + path.basename(file) + " ===");
    for (const sh of wb.sheets) {
      const parsed = ledger.parseRows(sh.rows, { source: "ledger" });
      console.log(`sheet=${sh.name} rows=${sh.rows.length} orders=${parsed.orders.length} header=${parsed.headerIndex + 1} key=${parsed.keyColumnName || "(行序)"} soft=${parsed.softKey ? "yes" : "no"}`);
      console.log("  headers:", (sh.rows[parsed.headerIndex] || []).slice(0, 14).join(" | "));
      console.log("  first:", JSON.stringify((sh.rows[parsed.headerIndex + 1] || []).slice(0, 14)));
      for (const w of parsed.warnings.slice(0, 3)) console.log("  !", w);
    }
  }
})().catch((e) => { console.error(e); process.exit(1); });
