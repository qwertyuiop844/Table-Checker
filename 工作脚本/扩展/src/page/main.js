/**
 * main.js —— 把扫描、核对、面板串起来
 *
 * 工作方式（对应用户的真实动作）：
 *   1. 用户在系统里正常操作、正常翻页，工具不替他点任何按钮；
 *   2. 用户点「识别并核对」，工具读一次当前页；
 *   3. 用户翻页后页面表格变了，工具监听到变化自动再读一次，
 *      按工单号并进本轮集合（同一单、重叠行都不会重复计）；
 *   4. 用户点「都翻完了」，才用累积出的全集判定「忘删」。
 *
 * 第 4 步为什么必须有：只看到第一页就判忘删，会把后几页的工单全报成
 * "该删没删"。那正是用户最怕的假差异，被坑两次就不会再打开这个工具了。
 */

(function (global) {
  "use strict";

  if (global.__GONGDAN_ASSIST) return;

  const GD = global.__GD;
  const nz = GD.norm;

  const STORE_KEY = "ledger_file";
  const POS_KEY = "panel_pos";
  const BALL_KEY = "ball_pos";
  const HINT_KEY = "hint_drag_shown";
  const MUTATION_DEBOUNCE_MS = 700;
  const MAP_KEY = "field_mappings";   // 字段映射（按"台账列名 + 页面列名"存档）

  const state = {
    ui: null,
    ledger: null,        // {name, orders, sheet, headerIndex}
    session: new Map(),  // 本轮累积的记录（键由 session.js 生成，兼容重复编号/软键）
    rounds: 0,
    finalized: false,
    lastPageSig: "",
    result: null,
    pairsInfo: null,     // 累积表格与台账的列配对结果
    sysHeaders: [],      // 累积表头（导出报告时按它出列）
    sysMeta: [],         // 累积列的元信息（横向滑动后也不会丢列）
    sysKey: -1,          // 累积表里的对齐键列，配对时排除
    layoutMeta: [],       // 当前表的规范列布局
    tableEl: null,         // 本轮锁定的表格元素，翻页/横滑时优先继续读它
    tableHeaders: [],      // 本轮锁定表的表头，元素被重绘时按表头找回同一张表
    // ---- 统一记录（S2 起旁路运行，S3 的采集预览开始读它）
    records: [],          // 本屏记录的统一表示（record.js 的 UDR）
    pageNo: 1,            // 逻辑页号：翻页才加，横向滑动不加
    pageInfo: null,       // 上一屏的分页文字与编号集合，用来判"换页了没有"
    recordStats: null,    // 本屏记录数 / 页号 / 换页判定依据（调试与提示用）
    sysSig: "",          // 页面列名指纹：换了表就作废手动配对
    forcedPairs: null,   // 旧版手动配对（保留字段，S5 起由 mapping 取代）
    // ---- 字段映射（S5）：网页字段 ↔ 台账列，可保存复用
    mapping: null,
    savedMaps: {},       // chrome.storage 里读出来的历史映射
    allSheets: [],       // 台账文件里所有能读出数据的工作表
    pageWarnings: [],    // 上一次扫描的提示，手动重算时要一并带上
    busy: false,
    userPicked: false,   // 用户手动选过台账之后，就不再让「恢复上次」插一脚
    watch: false,        // 用户用过一次之后才开始监听页面变化
    observer: null,
    debounceTimer: null,
    // ---- 采集稳定性（stability.js）
    guard: null,         // 静默窗口 / 次数上限 / 超时 / 急停
    pagerInfo: null,     // 分页控件识别结果（只认不点）
    coverage: null,      // 最近一次漏采体检
    detectors: null,     // 上一屏各类探测器各出了多少块
    // ---- 采集预览（S4）：核对之前必须先在这里确认
    pv: null,            // 累积的预览状态（core/preview.js）
    previewUI: null,     // 预览浮层
    lastScanAt: 0,
  };

  // ------------------------------------------------------------ 小工具
  function abToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToAb(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function toast(msg) {
    if (state.ui) state.ui.toast(msg);
  }

  // ------------------------------------------------------------ 台账
  /** 模型 → state.ledger 需要的形状（老代码还按 columnMeta/orders 取值） */
  function makeLedger(name, model) {
    const keyCi = (model.keyGuess && model.keyGuess.fields) || [];
    return {
      name,
      model,
      sheet: model.name,
      headerIndex: model.headerIndex,
      keyColumn: keyCi[0] != null ? keyCi[0] : -1,
      keyColumnName: (model.keyGuess && model.keyGuess.name) || "",
      columnMeta: model.columns || [],
      // 老接口的浅垫片：还有几处代码按 orders 取行号/单元格
      orders: (model.records || []).map((r) => ({
        orderId: String(r.cells[keyCi[0] != null ? keyCi[0] : 0] || ""),
        cells: r.cells,
        rowIndex: r.rowIndex,
        source: "ledger",
      })),
      warnings: model.warnings,
    };
  }

  /** 台账读进来之后：挑工作表、建模型、清掉上一轮的核对状态 */
  async function loadLedgerBuffer(buffer, name, opts) {
    const o = opts || {};
    const wb = await GD.xlsx.read(buffer);
    if (!wb.sheets.length) throw new Error("这个文件里没有工作表");

    // 解析是异步的，这中间用户很可能已经自己选了台账。
    // 恢复旧台账是"锦上添花"，用户的手动选择永远优先，这里直接把结果丢掉。
    if (o.fromRestore && state.userPicked) return;

    // 一个工作簿常常有好几张表（封面、汇总、说明、真正的数据）。
    // 不猜"第一张就是数据"，每张都试一遍，取能读出最多记录的那张；
    // 用户指定过工作表就优先它（在同一个文件里换表）。
    const cands = GD.workbook.candidates(wb);
    const usable = cands.filter((c) => c.model && c.orderCount > 0);
    if (!usable.length) {
      const first = (cands.find((c) => c.model && c.model.warnings.length) || {}).model;
      const detail = first ? first.warnings.slice(0, 2).join("；") : "";
      throw new Error(
        detail ||
          "这份表里没读到数据。请确认表头行下面有内容，且有一列每行都不同（编号 / 单号 / 序号）。"
      );
    }
    const wanted = o.sheetName || (state.ledger && state.ledger.name === name ? state.ledger.sheet : "");
    const pick = usable.find((c) => c.sheet.name === wanted) || usable[0];
    const model = pick.model;

    state.allSheets = usable.map((c) => ({ name: c.sheet.name, count: c.orderCount }));
    // 换文件才清空映射；同一个文件里换工作表按新表的签名重新取映射
    if (!state.ledger || state.ledger.name !== name) state.mapping = null;

    state.ledgerBuffer = buffer;   // 换工作表时还要重新解一遍，留着原件
    state.ledger = makeLedger(name, model);

    state.session.clear();
    state.rounds = 0;
    state.finalized = false;
    state.lastPageSig = "";
    state.layoutMeta = [];
    state.tableEl = null;
    state.tableHeaders = [];
    state.result = null;
    state.forcedPairs = null;
    state.sysSig = "";
    state.sysMeta = [];
    state.sysHeaders = [];
    state.sysKey = -1;
    state.pageWarnings = [];
    state.records = [];
    state.pageNo = 1;
    state.pageInfo = null;
    state.recordStats = null;
    state.pv = GD.preview ? GD.preview.create() : null;

    state.ui.setLedger(name, model.orderCount, model.keyGuess ? model.keyGuess.name : "");
    state.ui.setSession({ count: 0 });
    state.ui.renderResult(null);
    state.ui.setPage("尚未识别", "empty");
    state.ui.setCompare("待识别", "empty");
    state.ui.closePairEditor();
    state.ui.setPairEditor(null);

    // 顺手先跟当前页配一次，让用户马上看到"它打算比哪几列"
    try {
      const probe = GD.scan.readPage();
      if (probe.ok) buildPairs(probe.info);
    } catch (e) {
      // 映射只是预告，失败不影响稍后的核对
    }

    const sheetNote =
      wb.sheets.length > 1
        ? `这个文件有 ${usable.length} 张能用的表，当前用「${model.name}」`
        : "";
    const warn = model.warnings[0] || sheetNote;
    if (warn) state.ui.toast(warn);
    else {
      const by = model.keyGuess && model.keyGuess.name ? `，按「${model.keyGuess.name}」匹配` : "";
      state.ui.toast(`已读入 ${model.orderCount} 条${by}`);
    }
  }

  /**
   * 在同一个文件里换工作表。
   * 采集到的网页记录不动（它跟台账没关系），只换比对基准并重算。
   */
  async function switchSheet(name) {
    if (!state.ledger || !state.ledgerBuffer || !name) return;
    if (state.ledger.sheet === name) return;
    try {
      const wb = await GD.xlsx.read(state.ledgerBuffer);
      const hit = GD.workbook.candidates(wb).find(
        (c) => c.sheet.name === name && c.model && c.orderCount > 0
      );
      if (!hit) {
        toast(`「${name}」里没读到数据行`);
        return;
      }
      state.ledger = makeLedger(state.ledger.name, hit.model);
      // 换了表 → 列全变了，映射必须重建（存过的映射会按新签名自动找回来）
      state.mapping = null;
      state.ui.setLedger(state.ledger.name, hit.model.orderCount, hit.model.keyGuess.name);
      refreshPairs();
      if (state.result) runEngine({ quiet: true });
      toast(`换成「${name}」，读到 ${hit.model.orderCount} 条`);
    } catch (e) {
      toast("换工作表失败：" + ((e && e.message) || ""));
    }
  }

  async function loadSavedMaps() {
    try {
      const got = await chrome.storage.local.get(MAP_KEY);
      state.savedMaps = (got && got[MAP_KEY]) || {};
    } catch (e) {
      state.savedMaps = {};
    }
  }

  /** 把当前映射存下来，下次打开同一份台账自动套用 */
  async function persistMapping() {
    const m = ensureMapping();
    if (!m || !state.ledger) {
      toast("现在还没有可保存的映射");
      return;
    }
    const key = mappingKey(state.ledger.model);
    const all = Object.assign({}, state.savedMaps || {});
    all[key] = GD.mapping.serialize(m);

    // 只留最近 20 份：storage 有配额，映射再多也用不上，
    // 但用户可能长期维护好几张不同的表，所以不能只留一份。
    const keys = Object.keys(all);
    if (keys.length > 20) {
      keys.sort((a, b) => (all[a].savedAt || 0) - (all[b].savedAt || 0));
      for (const k of keys.slice(0, keys.length - 20)) delete all[k];
    }
    state.savedMaps = all;
    try {
      await chrome.storage.local.set({ [MAP_KEY]: all });
      toast("字段映射已保存，下次打开这份台账自动套用");
    } catch (e) {
      toast("映射没存下来（本地存储可能已满）");
    }
  }

  function pickLedger() {
    state.userPicked = true;

    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".xlsx,.xlsm";
    input.style.display = "none";
    // 放在 shadow 里，避免被页面样式干扰
    state.ui.host.shadowRoot.appendChild(input);

    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      input.remove();
      if (!file) return;

      try {
        state.ui.setPage("正在读台账…", "");
        const buffer = await file.arrayBuffer();
        await loadLedgerBuffer(buffer, file.name);

        // 记住这份台账，下次打开同一系统不用再选
        try {
          await chrome.storage.local.set({
            [STORE_KEY]: { name: file.name, data: abToBase64(buffer), savedAt: Date.now() },
          });
        } catch (e) {
          // 文件太大可能超配额，不影响本次使用
          console.warn("[表格核对助手] 台账未能记住：", e && e.message);
        }
      } catch (err) {
        state.ui.setPage("台账读取失败", "empty");
        state.ui.toast((err && err.message) || "台账读取失败");
      }
    });

    input.click();
  }

  async function restoreLedger() {
    try {
      const got = await chrome.storage.local.get(STORE_KEY);
      // 读存储是异步的，这中间用户可能已经自己选了台账。
      // 那以用户为准，别拿上次的旧台账把人家刚选的覆盖掉。
      if (state.userPicked || state.ledger) return;
      const saved = got && got[STORE_KEY];
      if (!saved || !saved.data) return;
      await loadLedgerBuffer(base64ToAb(saved.data), saved.name, { fromRestore: true });
      state.ui.toast(`已自动载入上次的台账：${saved.name}`);
    } catch (e) {
      console.warn("[表格核对助手] 恢复台账失败：", e && e.message);
    }
  }

  // ------------------------------------------------------------ 面板位置
  // 面板默认贴在右上角，但政务系统的「下一页」常在右下角，挡上了就得能挪。
  // 位置存在本机，下次打开还在原处。
  function savePos(key, pos) {
    if (!pos) return;
    try {
      chrome.storage.local.set({ [key]: pos });
    } catch (e) {
      // 存位置失败不影响核对，最多下次回到默认位置
    }
  }

  async function restorePositions() {
    try {
      const got = await chrome.storage.local.get([POS_KEY, BALL_KEY]);
      if (got && got[POS_KEY]) state.ui.setPosition(got[POS_KEY]);
      if (got && got[BALL_KEY]) state.ui.setBallPosition(got[BALL_KEY]);
    } catch (e) {
      console.warn("[表格核对助手] 恢复面板位置失败：", e && e.message);
    }
  }

  // 「面板能拖」这件事光靠光标形状提示没用，第一次打开说一句，之后不再打扰
  async function maybeShowDragHint() {
    try {
      const got = await chrome.storage.local.get(HINT_KEY);
      if (got && got[HINT_KEY]) return;
      chrome.storage.local.set({ [HINT_KEY]: 1 });
      state.ui.toast("面板可以拖：按住标题栏移动，点「—」收成一条");
    } catch (e) {
      // 提示失败无所谓
    }
  }

  // ------------------------------------------------------------ 扫描
  function mergeWarnings(dst, src) {
    for (const w of src || []) {
      if (w && !dst.includes(w)) dst.push(w);
    }
    return dst;
  }

  // ------------------------------------------------------------ 采集预览（S4）
  // 核对之前必须经过这里。它不是一个"顺带看看"的列表页，而是唯一的放行口：
  // 采到的东西对不对，只有用户自己判断得了，工具替不了。
  // 规则本身在 core/preview.js，这里只负责把界面动作接到规则上。
  function ensurePv() {
    if (!GD.preview) return null;
    if (!state.pv) state.pv = GD.preview.create();
    return state.pv;
  }

  function previewSessionInfo() {
    const s = GD.preview.stats(ensurePv());
    return {
      count: s.active,
      rounds: state.rounds,
      finalized: state.finalized,
      pages: (state.pagerInfo && state.pagerInfo.pages) || undefined,
    };
  }

  /** 主按钮文字跟着状态走：用户点之前就知道会发生什么 */
  function refreshPrimary() {
    if (!state.ui || !GD.preview) return;
    const pv = ensurePv();
    const s = GD.preview.stats(pv);
    if (!s.total) {
      state.ui.setPrimary("采集本页并预览", false);
      return;
    }
    if (!pv.confirmed || GD.preview.needsReconfirm(pv)) {
      state.ui.setPrimary(`查看采集结果（${s.active} 条）`, false);
      return;
    }
    state.ui.setPrimary("进入核对", false);
  }

  /** 把这一屏的告警、漏采体检、未参与比对的结构记进预览的异常清单 */
  function recordAnomalies(page) {
    const pv = ensurePv();
    if (!GD.preview || !pv || !page) return;
    const info = page.info || {};
    for (const w of info.warnings || []) {
      GD.preview.addAnomaly(pv, "warn", w, state.pageNo);
    }
    if (state.coverage && state.coverage.level !== "ok") {
      for (const m of state.coverage.messages || []) {
        GD.preview.addAnomaly(pv, state.coverage.level, m, state.pageNo);
      }
    }
    const det = info.detectors || {};
    const aux = Object.keys(det).filter((k) => k !== info.kind && det[k] > 0);
    if (aux.length) {
      const brief = aux.map((k) => `${DETECTOR_NAMES[k] || k} ${det[k]} 块`).join("、");
      GD.preview.addAnomaly(pv, "info", `页面上另有 ${brief}，同一屏只取最主要的那个结构，这些没有参与比对`, state.pageNo);
    }
  }

  function openPreview() {
    if (!state.previewUI) return;
    // 打开预览就代表"开始采集"：从这里起页面变化都要继续累积，
    // 否则用户确认前翻页，后几页根本不会进来。
    state.watch = true;
    const pv = ensurePv();
    // 还没采到东西时先采这一屏：否则用户点开看到空列表，会以为工具坏了
    if (!GD.preview.stats(pv).total) {
      const scanned = scanCurrentPage();
      if (!scanned) {
        toast("这一页没读到记录：确认页面上有数据，或先滚到表格出现的位置");
        return;
      }
      recordAnomalies(scanned.page);
    }
    state.ui.hide();
    state.previewUI.open();
  }

  /** 用户点「确认采集并进入核对」 */
  function confirmPreview() {
    const pv = ensurePv();
    const res = GD.preview.confirm(pv);
    if (!res.ok) {
      state.previewUI.refresh();
      toast(res.why || "还有问题没处理");
      return;
    }
    state.finalized = true;
    state.ui.setSession(previewSessionInfo());
    // 关掉预览，onClose 会把面板叫回来
    state.previewUI.close();
    runReconcile();
  }

  /**
   * 重新采集。
   * 关键在"保留"两个字：人工改过的、手工补的、刻意删掉的全部留下，
   * 只清机器采的。用户辛苦修半小时，不能因为换了个筛选条件就归零。
   */
  function recollectPreview() {
    const pv = ensurePv();
    const r = GD.preview.recollect(pv);

    state.finalized = false;
    state.result = null;
    state.session.clear();
    state.rounds = 0;
    state.lastPageSig = "";
    state.pageNo = 1;
    state.pageInfo = null;
    state.tableEl = null;
    state.tableHeaders = [];
    state.layoutMeta = [];
    state.sysMeta = [];
    state.sysHeaders = [];
    state.sysKey = -1;
    state.sysSig = "";
    state.forcedPairs = null;
    state.mapping = null;
    state.pageWarnings = [];
    if (state.guard) state.guard.reset();
    state.ui.setStopped(false);
    state.ui.renderResult(null);
    state.ui.setPage("尚未识别", "empty");
    state.ui.setScanInfo("", "empty", "");
    state.ui.setSession(previewSessionInfo());

    state.previewUI.refresh();
    state.previewUI.toast(`已清空 ${r.dropped} 条自动采集，保留 ${r.kept} 条人工结果`);
    refreshPrimary();

    // 重采从当前这一屏开始，用户马上能看到数据在进来
    const scanned = scanCurrentPage();
    if (scanned) {
      recordAnomalies(scanned.page);
      state.previewUI.refresh();
    }
  }

  /** elPath 的反向解析：把 "div:2>table:0" 变成能 querySelector 的写法 */
  function resolvePath(path) {
    if (!path) return null;
    try {
      const sel = path.split(">").map((seg) => {
        const cut = seg.lastIndexOf(":");
        if (cut < 0) return seg;
        const tag = seg.slice(0, cut);
        const n = Number(seg.slice(cut + 1));
        if (!Number.isFinite(n)) return tag;
        return `${tag}:nth-child(${n + 1})`;
      }).join(" > ");
      return document.querySelector(sel);
    } catch (_) {
      return null;
    }
  }

  /** 临时高亮：用完必须还原，别把人家的页面改坏 */
  function flashEl(node) {
    if (!node || !node.style) return;
    const prevOutline = node.style.outline;
    const prevOffset = node.style.outlineOffset;
    node.style.outline = "3px solid #1a5fb4";
    node.style.outlineOffset = "-2px";
    setTimeout(() => {
      node.style.outline = prevOutline;
      node.style.outlineOffset = prevOffset;
    }, 1700);
  }

  /**
   * 「定位到页面」：能定位就滚过去高亮，定位不到就老实说找不到。
   * 翻过页的 DOM 早被换掉了，这时候硬说"已定位"比不定位更糟。
   */
  function locateRecord(rid) {
    const rec = GD.preview.find(ensurePv(), rid);
    if (!rec) return;
    const o = rec.origin || {};
    const node = resolvePath(o.path);
    if (!node || !node.isConnected) {
      toast(`这条来自第 ${o.page || 1} 页，当前页面上已经找不到它了（翻过页或页面已刷新）`);
      return;
    }
    let target = node;
    if (node.tagName === "TABLE" && o.row) {
      const body = node.tBodies && node.tBodies[0];
      const rows = body ? Array.from(body.rows) : Array.from(node.rows || []);
      target = rows[o.row - 1] || node;
    }
    try {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    } catch (_) {
      target.scrollIntoView();
    }
    flashEl(target);
    toast("已定位，蓝色框就是这条记录");
  }

  // ------------------------------------------------------------ 统一记录（UDR）
  // 把表格元素压成一条简短路径。它不要求唯一到像素级，
  // 只要"同一张表在重绘后仍然得到同一串"就够用——身份判定靠它。
  function elPath(el) {
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 6) {
      const parent = node.parentElement;
      let i = 0;
      if (parent) {
        for (const c of parent.children) {
          if (c === node) break;
          i++;
        }
      }
      parts.unshift(`${node.tagName.toLowerCase()}:${i}`);
      node = parent;
      depth++;
    }
    return parts.join(">");
  }

  /**
   * 每屏扫描结束后，把这一屏的记录整理成统一记录，放在 state.records 里。
   *
   * 本阶段（S2）它只被测试读，界面还没用到——但页号、身份、重复标记
   * 从这里开始累积，S3 的采集预览直接读这份数据，后面几阶段不用再回头改核对代码。
   *
   * 这里刻意不碰 state.session：比对逻辑一行不动，出问题随时可以只关掉这条旁路。
   */
  function syncRecords(page, alignedOrders) {
    if (!GD.record || !GD.identity) return null;
    const path = elPath(state.tableEl);
    const ids = alignedOrders.map((o) => String((o && o.orderId) || ""));
    const pagination = (page.pagination && page.pagination.raw) || "";

    const boundary = GD.identity.pageBoundary(state.pageInfo, { pagination, ids });
    if (boundary.isNew) state.pageNo = (state.pageNo || 1) + 1;
    state.pageNo = state.pageNo || 1;
    state.pageInfo = { pagination, ids };

    const headers = state.layoutMeta.map((c) => c.name);
    const roles = state.layoutMeta.map((c) => c.role || "");

    /**
     * 识别置信度：探测器自己报的把握（表格 1.0、卡片 0.6~0.8、键值区约 0.7），
     * 再按"这一条本身读得全不全"往下调。它只用来在预览里提醒用户哪几条要人看一眼，
     * 不参与核对判定——把识别把握混进差异置信度，会让正常差异全掉进「疑似」区。
     */
    const baseConf = page.info && typeof page.info.conf === "number" ? page.info.conf : 1;
    const confOf = (o) => {
      let c = baseConf;
      if (!String((o && o.orderId) || "").trim()) c = Math.min(c, 0.4);
      const cells = (o && o.cells) || [];
      const filled = cells.filter((x) => String(x == null ? "" : x).trim()).length;
      if (cells.length && filled / cells.length < 0.5) c = Math.min(c, 0.6);
      return Math.round(c * 100) / 100;
    };

    const records = GD.record.fromOrders(alignedOrders, {
      headers,
      roles,
      keyCols: state.sysKey,
      conf: confOf,
      origin: {
        detector: (page.info && page.info.kind) || "table",
        source: "system",
        path,
        region: (page.info && page.info.region) || "主表",
        page: state.pageNo,
        scan: state.rounds + 1,
        url: (global.location && global.location.href) || "",
        at: Date.now(),
      },
    });

    GD.identity.assignRids(records, { source: "system", path, page: state.pageNo });
    const dupCount = GD.identity.markDuplicates(records);

    state.records = records;
    state.recordStats = {
      count: records.length,
      page: state.pageNo,
      dup: dupCount,
      boundary: boundary.reasons,
      bad: records.filter((r) => GD.record.validate(r).length > 0).length,
    };

    // 并入预览的累积结果。人工改过的记录不会被覆盖（规则在 core/preview.js 里）。
    try {
      const pv = ensurePv();
      if (pv) {
        state.recordStats.merge = GD.preview.upsert(pv, records, {
          page: state.pageNo,
          url: (global.location && global.location.href) || "",
          detector: (page.info && page.info.kind) || "table",
          region: (page.info && page.info.region) || "主表",
        });
      }
    } catch (e) {
      if (global.console && console.warn) console.warn("[采集预览] 合并本屏失败：", e);
    }
    return state.recordStats;
  }

  function scanCurrentPage() {
    const page = GD.scan.readPage({ preferEl: state.tableEl, preferHeaders: state.tableHeaders });
    if (!page.ok) {
      state.ui.setPage(page.info.warnings[0] || "没有识别到数据行", "empty");
      state.ui.setScanInfo("没读到数据", "warn", (page.info.warnings || []).join("\n"));
      if (page.info.tableChanged) toast("当前屏找不到刚才那张表，本屏没有累计");
      return null;
    }
    if (!GD.session) throw new Error("记录累积模块没有加载");

    // 页面数据先并入“规范列布局”。左右滑动时 DOM 可能只给出一部分列，
    // 同名列会回到原位置，新列追加到右边；同一条记录的不同列因此能拼回一行。
    const pageMeta = page.info.columnMeta || [];
    // 横向滚动后如果表头没有读进来，页面会把第一条数据当表头，
    // 列名就会变成「1347.78亿」这种数值。此时宁可本屏不累计，
    // 也不能把同一张表错位后再加一遍。
    const suspiciousCols = pageMeta.filter((c) => GD.ledger.isSuspiciousHeaderCell(c.name));
    if (suspiciousCols.length >= 2) {
      const msg = "这一屏没有读到可靠表头（列名像数据值）。请滚到看得见列名的位置再识别；这一屏没有计入。";
      state.ui.setPage("表头不可靠，本次未累计", "empty");
      toast(msg);
      return null;
    }
    state.tableEl = page.info.el || state.tableEl;
    state.tableHeaders = pageMeta.map((c) => c.name).filter(Boolean);
    const layout = GD.session.mergeLayout(state.layoutMeta, pageMeta);
    state.layoutMeta = layout.meta;
    const alignedOrders = page.orders.map((o) =>
      GD.session.alignOrder(o, pageMeta, layout.map, state.layoutMeta.length)
    );

    // 指纹包含表头与每个单元格内容：同一批编号但状态变了、或横向滚出更多列，
    // 也必须重新核对，不能只看工单号就判定“已看过”。
    const sig = GD.session.pageSignature(alignedOrders, state.layoutMeta);
    const sameAsLast = sig === state.lastPageSig;
    state.lastPageSig = sig;

    const merged = GD.session.addPage(state.session, alignedOrders);
    const added = merged.added;
    if (!sameAsLast) {
      state.rounds++;
      // 只要页面变了，之前“都翻完了”的结论就作废。
      state.finalized = false;
    }

    state.sysMeta = state.layoutMeta;
    state.sysHeaders = state.layoutMeta.map((c) => ({ ci: c.ci, name: c.name }));
    state.sysKey = GD.session.remapKey(page.info.keyColumn, layout.map);
    // 旁路：整理本屏的统一记录（不改动上面的任何判断）
    // 包一层 try：新层万一在某个页面结构上抛错，也绝不能把已经跑通的识别带崩。
    try {
      syncRecords(page, alignedOrders);
    } catch (e) {
      state.records = [];
      state.recordStats = null;
      if (global.console && console.warn) console.warn("[统一记录] 本屏未生成记录：", e);
    }
    state.pageWarnings = mergeWarnings(state.pageWarnings, page.info.warnings);

    const pg = page.pagination;
    let pageText = `本页 ${page.orders.length} 条`;
    if (added > 0) pageText += `，新增 ${added}`;
    else if (merged.updated > 0 && !sameAsLast) pageText += `，更新 ${merged.updated}`;
    else if (sameAsLast) pageText += `，已看过`;
    else pageText += `，没有新单`;
    if (pg) {
      const bits = [];
      if (pg.page && pg.pages) bits.push(`第${pg.page}/${pg.pages}页`);
      else if (pg.pages) bits.push(`共${pg.pages}页`);
      if (pg.total) bits.push(`共${pg.total}条`);
      if (bits.length) pageText += ` · ${bits.join(" · ")}`;
    }
    state.ui.setPage(pageText, "");

    state.ui.setSession(previewSessionInfo());

    updateScanInfo(page);
    // 异常要等 updateScanInfo 算完漏采体检才有内容
    recordAnomalies(page);
    refreshPrimary();

    return { page, pageMeta, alignedOrders, added, updated: merged.updated, sameAsLast };
  }

  // ------------------------------------------------------------ 采集体检
  const DETECTOR_NAMES = {
    table: "表格",
    aria: "ARIA 表格",
    repeat: "重复结构",
    grid: "重复列表",
    card: "卡片",
    kv: "键值区",
    form: "表单",
  };

  /**
   * 采集行的内容：这一屏是谁读出来的、还看到了什么、有没有漏。
   *
   * 两件事必须同时做：告诉用户"我用哪种方式读的"（推断必须可见），
   * 以及"还有哪些结构我没用在比对里"（否则用户以为卡片也参与了）。
   */
  function updateScanInfo(page) {
    if (!state.ui) return;
    const info = (page && page.info) || {};
    const det = info.detectors || {};

    const bits = [];
    bits.push(DETECTOR_NAMES[info.kind] || info.kind || "表格");
    if (info.region) bits.push(info.region);
    bits.push(`${(page.orders || []).length} 条`);

    // 同时被识别出来、但因为已有主表而没参与比对的结构
    const auxKinds = Object.keys(det).filter((k) => k !== info.kind && det[k] > 0 && k !== "table" && k !== "aria");
    if (auxKinds.length) {
      bits.push("另见 " + auxKinds.map((k) => `${DETECTOR_NAMES[k] || k} ${det[k]} 块`).join("、") + "（未比对）");
    }
    if (info.mergedExtra) bits.push(`续表接回 ${info.mergedExtra} 行`);

    // 分页控件只认不点：认出"下一页"就说明白，让用户自己翻。
    // 每秒最多查一次——它要扫全页的可点元素，跟着每次重扫跑太费。
    let pagerText = "";
    try {
      const now = Date.now();
      if (!state.pagerAt || now - state.pagerAt > 1500 || !state.pagerInfo) {
        state.pagerInfo = GD.pager ? GD.pager.detect() : null;
        state.pagerAt = now;
      }
      if (state.pagerInfo) pagerText = GD.pager.describe(state.pagerInfo);
    } catch (_) {
      state.pagerInfo = null;
    }

    // 漏采体检
    let cover = null;
    if (GD.coverage) {
      try {
        cover = GD.coverage.check({
          parsed: (page.orders || []).length,
          expected: info.expected || 0,
          pagination: state.pagerInfo || page.pagination,
          collected: GD.preview ? GD.preview.stats(ensurePv()).active : 0,
          pagesScanned: state.pageNo,
          dupCount: state.recordStats ? state.recordStats.dup : 0,
        });
      } catch (_) {
        cover = null;
      }
    }
    state.coverage = cover;

    let tone = "";
    let text = bits.join(" · ");
    if (cover && cover.level !== "ok") {
      tone = cover.level;
      text = bits.join(" · ") + "  ⚠ " + cover.messages[0];
    } else if (pagerText) {
      text = bits.join(" · ") + "  ·  " + pagerText;
    }

    const title = [bits.join(" · "), pagerText, cover ? cover.messages.join("\n") : ""]
      .filter(Boolean)
      .join("\n");
    state.ui.setScanInfo(text, tone, title);
  }

  // ------------------------------------------------------------ 列配对
  /**
   * 页面上的列 ↔ 台账的列。
   *
   * 这一步决定"比哪些列"，是整个通用化的关键：不再假设有电话/事项/负责人/状态，
   * 而是两边能对上几列就比几列。配对结果必须显示出来——推断就可能推错，
   * 用户得能一眼发现"它把金额配到单价上了"，然后把列改名或换个表头。
   */
  /**
   * 建/补字段映射。
   *
   * 懒建立的原因：先选台账、后扫页面，页面列要等第一屏采到才知道。
   * 每次扫页都会调到这里，所以这里必须"幂等"：已有的映射不能被打乱。
   */
  function ensureMapping() {
    if (!state.ledger || !state.sysMeta.length) return null;
    const model = state.ledger.model;

    if (state.mapping) {
      // 横向滑动只会在右边追加新列：给新列补一条"没对上"，不动已有映射
      const known = new Set(state.mapping.fields.map((f) => f.sysCi));
      for (const c of state.sysMeta) {
        if (!c.name || known.has(c.ci)) continue;
        state.mapping.fields.push({
          sysCi: c.ci,
          sysName: c.name,
          sysType: c.type || "",
          ledCi: null,
          ledName: "",
          ledType: "",
          role: null,
          how: "",
          isKey: false,
          enabled: false,
        });
      }
      return state.mapping;
    }

    // 1) 上次保存过同一份表（台账列名 + 页面列名都一样）→ 直接套用
    const saved = state.savedMaps && state.savedMaps[mappingKey(model)];
    const applied = saved ? GD.mapping.apply(saved, state.sysMeta, model) : null;
    if (applied) {
      state.mapping = applied;
      toast("已套用上次保存的字段映射");
      return state.mapping;
    }

    // 2) 没存过 → 自动推断
    const guess = model.keyGuess || {};
    state.mapping = GD.mapping.infer(state.sysMeta, model, {
      sysKeyCi: state.sysKey,
      ledKeyCi: (guess.fields || [])[0],
    });
    return state.mapping;
  }

  /** 保存/套用映射用的指纹：台账列名 + 页面列名，两边都对上才算"同一张表" */
  function mappingKey(model) {
    return `v1::${GD.mapping.ledgerSig(model)}::${GD.mapping.sysSig(state.sysMeta)}`;
  }

  function buildPairs(pageInfo, opts) {
    if (!GD.columns || !state.ledger) return null;

    // 从台账预览开始，还没有扫过页面：先把当前页布局立起来。
    if (!state.sysMeta.length && pageInfo && (pageInfo.columnMeta || []).length) {
      const layout = GD.session.mergeLayout([], pageInfo.columnMeta);
      state.layoutMeta = layout.meta;
      state.sysMeta = layout.meta;
      state.sysHeaders = layout.meta.map((c) => ({ ci: c.ci, name: c.name }));
      state.sysKey = GD.session.remapKey(pageInfo.keyColumn, layout.map);
    }
    if (!state.sysMeta.length) return null;

    const names = state.sysMeta.map((c) => c.name);
    const sig = names.join("\u0001");

    // 横向滚动只会在右边追加新列，旧列号不变，映射仍然有效。
    // 只有列被删除/重排时才重建，避免安静地比错列。
    const prev = state.sysSig ? state.sysSig.split("\u0001") : [];
    const appendOnly = names.length >= prev.length && prev.every((n, i) => n === names[i]);
    if (state.sysSig && state.sysSig !== sig && !appendOnly) {
      state.mapping = null;
      toast("页面上的表换了，字段映射已按新表重建");
    }
    state.sysSig = sig;

    refreshPairs(Boolean(opts && opts.recompute));
    return state.mapping;
  }

  /**
   * 重画"比哪几列"。用户勾选、改映射、换表、恢复自动都走这里，
   * 保证「面板显示什么」和「实际比什么」永远同一份数据。
   */
  function refreshPairs(recompute) {
    const m = ensureMapping();
    if (!m) return;
    const model = state.ledger.model;
    const v = GD.mapping.validate(m, model);

    updateCompareLine(m, v);
    state.ui.setPairEditor({
      sysCols: state.sysMeta.filter((c) => c.name).map((c) => ({ ci: c.ci, name: c.name })),
      ledCols: model.columns
        .filter((c) => c.name)
        .map((c) => ({ ci: c.ci, name: c.name, kind: c.kind, hidden: c.hidden })),
      pairs: m.fields.map((f) => ({
        sysCi: f.sysCi,
        ledCi: f.ledCi,
        how: f.how,
        enabled: f.enabled,
        isKey: f.isKey,
      })),
      sheets: state.allSheets,
      sheet: state.ledger.sheet,
      errors: v.errors,
    });
    if (recompute) recomputeWithPairs();
  }

  /** 用已有数据重算一次，不重新扫页 —— 改映射不该让用户再翻一遍 */
  function recomputeWithPairs() {
    if (!state.result || !state.ledger) return;
    runEngine({ quiet: true });
  }

  function updateCompareLine(m, v) {
    if (!state.ui) return;
    if (!m) {
      state.ui.setCompare("这一页没读出列信息", "empty");
      return;
    }
    if (v && v.errors.length) {
      state.ui.setCompare(v.errors[0], "warn", v.errors.join("\n"));
      return;
    }
    const cmp = GD.mapping.compareFields(m);
    const keys = GD.mapping.keyFields(m);
    if (!cmp.length) {
      state.ui.setCompare("没有勾选要核对的列", "empty",
        "只能判断哪条有、哪条没有，没法比内容。点「调整」勾选要核对的列");
      return;
    }
    const brief = cmp.slice(0, 4).map((f) => `${f.sysName}↔${f.ledName}`).join("、");
    const more = cmp.length > 4 ? ` 等 ${cmp.length} 列` : "";
    const title = m.fields
      .map((f) => {
        const tail = f.isKey ? "（匹配键）" : f.enabled ? "" : "（不核对）";
        return `${f.sysName} → ${f.ledName || "（未映射）"}${tail}`;
      })
      .join("\n");
    const keyText = keys.length ? keys.map((f) => f.ledName).join(" + ") : "未指定";
    state.ui.setCompare(`按「${keyText}」匹配；核对 ${cmp.length} 列：${brief}${more}`, "", title);
  }

  // ------------------------------------------------------------ 核对
  /**
   * 核对入口。S4 起它只剩一件事：检查预览确认过没有。
   *
   * 为什么把闸设在这里而不是按钮上：按钮文案会变、别的路径（自动识别、
   * 改列重算）也可能进来，闸设在唯一的入口才拦得干净。
   */
  function runCheck(opts) {
    const o = opts || {};
    if (state.busy) return;
    if (!state.ledger) {
      toast("请先选择你的台账 Excel");
      return;
    }
    const pv = ensurePv();
    if (!pv || !pv.confirmed || GD.preview.needsReconfirm(pv)) {
      if (o.silent) return;
      openPreview();
      if (GD.preview.stats(pv).total) toast("请先在采集预览里确认采到的数据");
      return;
    }
    runReconcile(o);
  }

  /**
   * 真正跑核对（S5 引擎）。
   *
   * 数据源是预览里确认过的记录：用户删掉的行不参与，手工补的行必须参与，
   * 改过的值用改后的值。字段映射决定"比哪几列"，匹配引擎决定"谁和谁是同一条"。
   */
  function runEngine(opts) {
    const o = opts || {};
    if (!state.ledger) return null;
    const pv = ensurePv();
    const active = (pv.records || []).filter((r) => !r.deleted);
    if (!active.length) {
      toast("预览里没有可核对的记录");
      return null;
    }

    const m = ensureMapping();
    if (!m) {
      toast("先在预览里确认采集结果，读到页面上的列之后才能核对");
      return null;
    }
    const v = GD.mapping.validate(m, state.ledger.model);
    if (v.errors.length) {
      state.ui.openPairEditor();
      toast(v.errors[0]);
      return null;
    }

    try {
      const result = GD.engine.run({
        records: active,
        sysCols: state.sysMeta,
        ledModel: state.ledger.model,
        mapping: m,
        opts: {
          ledgerPath: state.ledger.name,
          deferMissing: !state.finalized,
        },
      });

      // 采集阶段的问题（漏采、有结构没参与比对）要跟着结论一起交出去，
      // 否则报告上写着"全部对得上"，其实是只采了一半。
      for (const a of pv.anomalies || []) {
        if (a.level === "info") continue;
        if (!result.warnings.includes(a.text)) result.warnings.push(a.text);
      }

      state.result = result;
      state.ui.renderResult(result, { finalized: state.finalized });
      if (!o.quiet && o.toast !== false) {
        const n = result.diffs.length;
        toast(n ? `核对完成，${n} 条差异（${result.stats.needReview} 条需复核）` : "核对完成，没有发现差异");
      }
      return result;
    } catch (err) {
      console.error("[表格核对助手] 核对失败：", err);
      toast((err && err.message) || "核对失败");
      return null;
    }
  }

  function runReconcile(opts) {
    const o = opts || {};
    if (state.busy) return;
    if (!state.ledger) {
      toast("请先选择你的台账 Excel");
      return;
    }
    if (!GD.preview.stats(ensurePv()).active) {
      toast("预览里没有可核对的记录");
      return;
    }

    state.busy = true;
    state.ui.setBusy(true);
    try {
      state.watch = true; // 用过一次之后开始盯页面变化
      // 每次核对前重画一次映射，保证"面板显示比哪几列"和"实际比哪几列"是同一份
      refreshPairs();
      runEngine(o);
    } finally {
      state.busy = false;
      state.ui.setBusy(false);
      refreshPrimary();
    }
  }

  /** 用户点「都翻完了」：先去预览确认，确认之后才出最终结论 */
  function finalizeSession() {
    if (!state.ledger) {
      toast("请先选择台账");
      return;
    }
    if (!GD.preview.stats(ensurePv()).active) {
      toast("还没识别到任何记录");
      return;
    }
    openPreview();
  }

  /** 清空本轮识别记录，但保留已选台账；换筛选、换表或翻错页时用 */
  function resetCollected(showToast) {
    state.session.clear();
    state.rounds = 0;
    state.finalized = false;
    state.lastPageSig = "";
    state.result = null;
    state.pairsInfo = null;
    state.sysMeta = [];
    state.sysHeaders = [];
    state.sysKey = -1;
    state.sysSig = "";
    state.forcedPairs = null;
    state.mapping = null;
    state.layoutMeta = [];
    state.tableEl = null;
    state.tableHeaders = [];
    state.pageWarnings = [];
    state.records = [];
    state.pageNo = 1;
    state.pageInfo = null;
    state.recordStats = null;
    // 这里的「清空」是彻底重来：预览里的记录、人工改的、手工补的一起清掉。
    // 想保留人工结果只清机器采集，用预览里的「返回重新采集」——两个动作后果不同，别混。
    state.pv = GD.preview ? GD.preview.create() : null;

    if (state.ui) {
      state.ui.setSession({ count: 0 });
      state.ui.renderResult(null);
      state.ui.closePairEditor();
      state.ui.setPage("尚未识别", "empty");
      state.ui.setCompare("待识别", "empty");
      state.ui.setScanInfo("", "empty", "");
      // 清空等于重开一轮：次数上限、超时、停止状态都归零
      if (state.guard) state.guard.reset();
      state.ui.setStopped(false);
      state.coverage = null;
      state.pagerInfo = null;
      state.ui.setPrimary("采集本页并预览", false);
    }
    // 重新探一眼当前表，让「比对」行尽早显示准备比哪些列。
    try {
      const probe = GD.scan.readPage();
      if (probe.ok && state.ledger) buildPairs(probe.info);
    } catch (_) {
      /* 只是预告，失败不影响重置 */
    }
    if (showToast) toast("已清空本轮识别，可以重新开始翻页");
  }

  // ------------------------------------------------------------ 页面监听
  /**
   * 自动识别到新内容之后做什么。
   *
   * S4 起不再当场核对：核对必须等用户在预览里确认过。
   * 之前确认过的结论因为来了新数据已经不完整，就地作废——留着它，
   * 用户会拿着一个"少看了几页"的结论去改台账。
   */
  function afterCollect(scanned) {
    if (!scanned) return;
    const pv = ensurePv();
    if (pv && GD.preview.needsReconfirm(pv)) {
      if (state.result) {
        state.result = null;
        state.ui.renderResult(null);
        toast("采到新内容，刚才的确认已失效，需要重新确认");
      }
      state.finalized = false;
    }
    refreshPrimary();
    if (state.previewUI && state.previewUI.isOpen()) state.previewUI.refresh();
  }

  function ensureGuard() {
    if (!state.guard && GD.stability) state.guard = GD.stability.create();
    return state.guard;
  }

  /** 停止自动识别：页面再变也不再重扫，直到用户手动点「重新识别」 */
  function stopWatching(reason) {
    const g = ensureGuard();    if (g) g.stop(reason || "已停止自动识别");
    if (state.ui) state.ui.setStopped(true);
  }

  function startWatching() {
    if (state.observer) return;

    const guard = ensureGuard();
    const host = state.ui.host;
    const isOwnNode = (node) => {
      if (!node) return false;
      if (node === host || host.contains(node)) return true;
      if (node.getRootNode && node.getRootNode() === host.shadowRoot) return true;
      if (node.nodeType === 1 && node.closest && node.closest(".host")) return true;
      return false;
    };

    function scheduleAutoCheck(retry = 1) {
      if (!state.watch) return;
      const can = guard ? guard.canScan() : { ok: true };
      if (!can.ok) {
        if (state.ui) state.ui.setScanInfo(can.reason, "warn", can.reason);
        stopWatching(can.reason);
        return;
      }

      const fire = () => {
        // 采集本身不需要台账：先让用户把页面采完、看预览，核对时再要求选台账。
        // 反过来要求"必须先选台账才肯采集"，会让只想看看工具读到什么的人卡在第一步。
        if (!state.watch) return;
        // 正在核对时页面又变了：稍后再试，不能把这次变化永久吞掉。
        if (state.busy) {
          scheduleAutoCheck();
          return;
        }
        if (guard) guard.countScan();
        const scanned = scanCurrentPage();
        if (!scanned) {
          // 横滑/翻页时 DOM 可能先渲染出半张表，稍后再给一次机会。
          if (retry > 0) scheduleAutoCheck(retry - 1);
          return;
        }
        if (guard) guard.countPage(state.pageNo);
        // 只有页面指纹真变了才重算。分页器文字变化、行高变化不会被当成新一页。
        if (scanned.sameAsLast && scanned.added === 0) return;
        afterCollect(scanned);
      };

      if (guard) {
        guard.schedule(fire);
      } else {
        // 没加载稳定性模块时退回原来的防抖，行为保持一致
        clearTimeout(state.debounceTimer);
        state.debounceTimer = setTimeout(fire, MUTATION_DEBOUNCE_MS);
      }
    }

    state.observer = new MutationObserver((records) => {
      // 自己面板的 DOM 变化不算页面翻页，否则会自己触发自己
      for (const r of records) {
        if (!isOwnNode(r.target)) {
          scheduleAutoCheck();
          return;
        }
      }
    });

    state.observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    // 上下无限滚动、左右滑动表格时，DOM 不一定有 childList 变化。
    // 用捕获阶段监听所有滚动容器，滚动停止后再读一次；虚拟列表/虚拟列也能接住。
    window.addEventListener("scroll", (e) => {
      if (!isOwnNode(e.target)) scheduleAutoCheck();
    }, true);
  }

  // ------------------------------------------------------------ 导出
  function exportReport() {
    if (!state.result || !state.result.diffs.length) {
      toast("没有差异，不需要导出");
      return;
    }
    try {
      GD.report.download(state.result, {
        ledgerName: state.ledger ? state.ledger.name : "",
      });
      toast("报告已开始下载");
    } catch (err) {
      console.error("[表格核对助手] 导出失败：", err);
      toast("导出失败：" + ((err && err.message) || "未知错误"));
    }
  }

  // ------------------------------------------------------------ 启动
  function start() {
    if (!state.ui) {
      state.ui = GD.ui.create({
        onPickLedger: pickLedger,
        // 手动「重新识别」时如果之前停过，先把停止状态解开——用户点它就是要继续
        onRescan: () => {
          if (state.guard && state.guard.status().stopped) {
            state.guard.reset();
            state.ui.setStopped(false);
          }
          runCheck();
        },
        onReset: () => resetCollected(true),
        onStop: () => {
          stopWatching("已停止自动识别，点「重新识别」可继续");
          toast("已停止自动识别");
        },
        // 主按钮：没采过就采一屏并开预览；采过没确认就开预览；确认过才核对
        onRun: () => {
          const pv = ensurePv();
          const s = GD.preview.stats(pv);
          if (!s.total) {
            openPreview();
            return;
          }
          if (!pv.confirmed || GD.preview.needsReconfirm(pv)) {
            openPreview();
            return;
          }
          if (state.result) {
            state.ui.renderResult(state.result, { finalized: state.finalized });
            return;
          }
          runReconcile();
        },
        onFinalize: finalizeSession,
        onExport: exportReport,
        onClose: () => {},
        onMoved: (pos) => savePos(POS_KEY, pos),
        onBallMoved: (pos) => savePos(BALL_KEY, pos),
        // 用户改了映射：勾选/取消、换列、设置匹配键
        onPairsChange: (pairs) => {
          const m = state.mapping;
          if (!m) return;
          const seen = new Set();
          for (const p of pairs || []) {
            const f = GD.mapping.findField(m, p.sysCi);
            if (!f) continue;
            seen.add(p.sysCi);
            if (f.ledCi !== p.ledCi) GD.mapping.setPair(m, p.sysCi, p.ledCi, state.ledger.model);
            GD.mapping.setKey(m, p.sysCi, p.isKey);
            const cur = GD.mapping.findField(m, p.sysCi);
            if (cur && !p.isKey) cur.enabled = Boolean(p.enabled);
          }
          // 没出现在列表里 = 两边没选全或被清空 → 解绑，别留着旧映射偷偷比
          for (const f of m.fields) {
            if (seen.has(f.sysCi)) continue;
            f.ledCi = null;
            f.ledName = "";
            f.ledType = "";
            f.enabled = false;
            f.isKey = false;
          }
          refreshPairs(true);
        },
        onPairsReset: () => {
          state.mapping = null;
          refreshPairs(true);
          toast("已恢复自动映射");
        },
        onSheetChange: switchSheet,
        onMappingSave: persistMapping,
      });
      // 预览浮层。所有编辑/删除/补录先落到 core/preview 的规则上，界面只负责重画——
      // "改了会不会被重扫覆盖"这种判断不能写在界面里。
      if (GD.previewUI && GD.preview) {
        state.previewUI = GD.previewUI.create({
          getState: () => ensurePv(),
          onEdit: (rid, ci, v) => {
            const res = GD.preview.editField(ensurePv(), rid, ci, v);
            if (res.ok) {
              state.ui.setSession(previewSessionInfo());
              refreshPrimary();
            }
            return res;
          },
          onDelete: (rid) => {
            GD.preview.deleteRecord(ensurePv(), rid);
            state.ui.setSession(previewSessionInfo());
            refreshPrimary();
            state.previewUI.refresh();
          },
          onRestore: (rid) => {
            GD.preview.restoreRecord(ensurePv(), rid);
            state.ui.setSession(previewSessionInfo());
            refreshPrimary();
            state.previewUI.refresh();
          },
          onAdd: (data) => {
            const res = GD.preview.addManual(ensurePv(), data);
            if (res.ok) {
              state.ui.setSession(previewSessionInfo());
              refreshPrimary();
            }
            return res;
          },
          onLocate: locateRecord,
          onConfirm: confirmPreview,
          onRecollect: recollectPreview,
          // 关掉预览（不管是确认、重采还是点 ×）之后把面板还回来，
          // 否则用户关掉浮层就找不到入口了。
          onClose: () => {
            state.ui.show();
            refreshPrimary();
          },
        });
      }

      restorePositions();
      loadSavedMaps().then(() => restoreLedger()).then(() => {
        // 先探一眼页面，让用户知道工具确实读到了东西
        const page = GD.scan.readPage();
        if (page.ok) {
          state.ui.setPage(`本页 ${page.orders.length} 条（点「采集本页并预览」开始）`, "");
        } else {
          state.ui.setPage(page.info.warnings[0] || "这一页没找到工单表格", "empty");
        }
        state.ui.setPrimary("采集本页并预览", false);
        startWatching();
      });
    }
    state.ui.show();
    maybeShowDragHint();
  }

  function toggle() {
    if (!state.ui) {
      start();
      return;
    }
    state.ui.toggle();
  }

  global.__GONGDAN_ASSIST = {
    start,
    toggle,
    _state: state,
    _runCheck: runCheck,
    _reconcile: runReconcile,
    _scan: scanCurrentPage,
    _finalize: finalizeSession,
    _reset: resetCollected,
    _pv: ensurePv,
    _openPreview: openPreview,
    _confirmPreview: confirmPreview,
    _recollect: recollectPreview,
    _locate: locateRecord,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
