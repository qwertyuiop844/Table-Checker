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
  // 滚动中的定速采样间隔。为什么要单独一条：静默窗口（700ms）在连续慢慢滑的时候
  // 永远等不到——每隔一百多毫秒就有一次 scroll，计时器一直被打回，整段滑动一次都不读，
  // 用户看到的就是"我一点点往下滑，它还是读不全"。这里不等静默，按固定节奏采。
  const SAMPLE_GAP_MS = 320;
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
    sampleTimer: null,   // 滚动定速采样的尾随定时器
    lastSampleAt: 0,     // 上一次定速采样的时刻
    sweeping: false,     // 正在自动滚读整张表（这期间不吃静态采样）
    seqTimer: null,      // 序号连续性检查的尾随定时器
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

  /**
   * 跨页面保留已采集的记录。
   *
   * 为什么需要：豆瓣、政务系统这类"点下一页就整页刷新"的站，新页面一加载，
   * 上几页采到的东西全在内存里，跟着页面一起没了 —— 用户翻到第 3 页，
   * 预览里只剩第 3 页的 20 条，前 40 条白采。
   *
   * 存的范围刻意只到 **源 + 路径**，不含查询串：豆瓣翻页就是 start=20，
   * 带着查询串存等于每页一个新批次。超过 2 小时的批次自动作废，
   * 免得昨天采的残留混进今天。
   */
  const BATCH_KEY = "collected_batch";
  const BATCH_TTL = 2 * 60 * 60 * 1000;
  let saveTimer = null;

  function batchScope() {
    try {
      /**
       * hash 必须算进去。
       *
       * vxe 这类文档站是 hash 路由：`#/toolbar/api`、`#/button/api` 的
       * pathname 全都一样（`/v3/`）。只按 origin + pathname 存批次的话，
       * 切一个组件就把上一个组件采的数据带过来——预览里于是冒出
       * 「name / 按钮名称 / string | number」这种屏幕上根本没有的列，
       * 而且原表的每一格都显示「—」。
       *
       * query 仍然不参与（那是分页参数：豆瓣 ?start=20 每页都换，
       * 参与进去就变成"一页一个批次"，跨页累计全废）。
       */
      const h = String(location.hash || "").split("?")[0];
      return location.origin + location.pathname + h;
    } catch (_) {
      return "";
    }
  }

  function scheduleSaveBatch() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveBatchNow, 600);
  }

  /**
   * 用户点「下一页」时页面会整页卸载，600ms 的防抖往往还没到就跳走了，
   * 那一屏就白采了。这里在卸载前把没落盘的立刻写一次。
   */
  function flushBatchOnHide() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveBatchNow();
  }

  function saveBatchNow() {
    saveTimer = null;
    const pv = state.pv;
    if (!pv || !pv.records || !pv.records.length) return;
    try {
      chrome.storage.local.set({
        [BATCH_KEY]: {
          scope: batchScope(),
          at: Date.now(),
          sysMeta: state.layoutMeta || [],
          records: pv.records,
          seq: pv.seq || 0,
          // 用户删掉的列要跟着存，否则刷新页面后那些列又冒出来
          droppedCols: pv.droppedCols || [],
        },
      });
    } catch (_) {
      /* 存不进去不影响本次使用 */
    }
  }

  async function restoreBatch() {
    let got = null;
    try {
      got = (await chrome.storage.local.get(BATCH_KEY))[BATCH_KEY];
    } catch (_) {
      return 0;
    }
    if (!got || !got.records || !got.records.length) return 0;
    if (got.scope !== batchScope()) return 0;
    if (!got.at || Date.now() - got.at > BATCH_TTL) return 0;
    const pv = ensurePv();
    if (!pv) return 0;
    // 已经采过东西就不再往里倒，避免同一批数据叠两遍
    if (pv.records.length) return 0;
    for (const r of got.records) pv.records.push(r);
    pv.seq = Math.max(pv.seq || 0, got.seq || 0);
    if (Array.isArray(got.droppedCols) && got.droppedCols.length) {
      pv.droppedCols = got.droppedCols.slice();
    }
    if (Array.isArray(got.sysMeta) && got.sysMeta.length && !(state.layoutMeta || []).length) {
      state.layoutMeta = got.sysMeta;
      state.sysMeta = got.sysMeta;
    }
    return pv.records.length;
  }

  /**
   * 恢复回来的批次可能是别的页面留下的。
   *
   * hash 路由的站点（vxe 文档、很多后台）不同页面用同一个 pathname，
   * 批次是按 scope 存的，升级前存下的老批次、或者用户从别处切回来，
   * 都可能把另一张表的数据带进来。表现是预览里冒出屏幕上没有的列，
   * 而真表的每一格都是「—」。
   *
   * 判据：同一张表跨页采，至少会有编号/名称这类固定列重合。
   * 本屏列名跟批次里已有的列名**一个都对不上**，就不是同一张表，整批丢掉。
   * 只在本轮第一屏判一次，之后列结构已经对齐，不再重复判。
   */
  function normColName(s) {
    return String(s == null ? "" : s).trim().toLowerCase().replace(/[\s\u3000]+/g, "");
  }

  function dropAlienBatch(pageMeta) {
    if (state.batchChecked) return 0;
    state.batchChecked = true;
    const pv = state.pv;
    if (!pv || !pv.records || !pv.records.length) return 0;
    const now = new Set((pageMeta || []).map((c) => normColName(c && c.name)).filter(Boolean));
    if (now.size < 2) return 0;
    const old = new Set();
    for (const r of pv.records) {
      for (const f of r.fields || []) {
        const k = normColName(f && f.k);
        if (k) old.add(k);
      }
    }
    if (!old.size) return 0;
    let hit = 0;
    for (const n of now) if (old.has(n)) hit++;
    if (hit > 0) return 0;

    const n = pv.records.length;
    pv.records.length = 0;
    pv.pages = {};
    pv.anomalies = [];
    pv.seq = 0;
    pv.revision++;
    // 列布局和累积表也要一起清：不清的话，旧列会在 mergeLayout 里留下来，
    // 预览照样会显示那些"屏幕上没有的列"
    state.layoutMeta = [];
    state.sysMeta = [];
    state.records = [];
    state.session = new Map();
    state.rounds = 0;
    state.lastPageSig = "";
    return n;
  }

  function previewSessionInfo() {    const s = GD.preview.stats(ensurePv());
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

  // ------------------------------------------------------------ 视觉通道（后台自动）
  /**
   * 用不用视觉，由采集流程自己判断，面板上一个按钮都没有：
   *   · 本地 DOM 一条都没读出来（卡片 / 列表页的典型症状）→ 自动把这一屏交给视觉；
   *   · 本地读到了 → 永远不联网。
   *
   * 为什么不让视觉当主通道：
   *   本地读到的是确定的字符串，每条差异都能指回"页面上哪个格、台账哪个格"；
   *   模型给的是它的转述，数字读错也不报错。所以这里的结果一律低置信度、
   *   标「视觉识别·需复核」，必须人看过才能进结论。
   *
   * 也不给"是否使用 AI"的开关：用户不知道哪一屏本地读不出来。
   * 想彻底不联网，清空设置里的 Key —— 那时这条通道一次都不会触发。
   */
  let visionCfg = null;
  let visionBusy = false;
  let visionLastAt = 0;
  let visionLastSig = "";
  let visionMiss = 0; // 连着几屏本地没读到
  const VISION_COOLDOWN = 5000; // 两次自动尝试的最小间隔：滚动时别连发截图
  const VISION_AFTER_MISS = 2; // 连续 2 屏本地都空，才认定"这不是表格页"

  function visionHint() {
    const bits = ["这是网页上的列表 / 卡片区域，请按条目逐行抄录"];
    const t = (global.document && global.document.title || "").trim();
    if (t) bits.push(`页面标题：${t.slice(0, 60)}`);
    return bits.join("；");
  }

  /** 这一屏的文字指纹：内容没变就不重复花钱 */
  function screenSig() {
    try {
      const root = document.querySelector("main") || document.body;
      const t = String((root && root.innerText) || "").replace(/\s+/g, " ").trim();
      let h = 5381;
      const s = t.slice(0, 1200) + t.slice(-800);
      for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
      return `${(global.location && location.href) || ""}|${t.length}|${(h >>> 0).toString(36)}`;
    } catch (_) {
      return "";
    }
  }

  /** 配置只问后台要一次，之后本地缓存；没填 Key 就永远静默 */
  async function visionInfo() {
    if (visionCfg && visionCfg.ready) return visionCfg;
    if (!GD.vision) return null;
    visionCfg = await GD.vision.config();
    return visionCfg;
  }

  function applyVision(res) {
    const pv = ensurePv();
    if (!pv) return false;
    const page = state.pageNo || 1;
    const headers = res.headers || [];
    const records = GD.vision.toRecords(res, { page, scan: state.rounds + 1 });
    if (!records.length) return false;

    // 让字段映射能对上：这一屏的列 = 视觉读到的列
    state.layoutMeta = GD.vision.toColumnMeta(headers);
    state.sysMeta = state.layoutMeta;
    state.sysHeaders = state.layoutMeta.map((c) => ({ ci: c.ci, name: c.name }));
    state.sysKey = [];
    state.tableHeaders = headers.slice();
    state.records = records;

    try {
      GD.preview.upsert(pv, records, {
        page,
        url: (global.location && global.location.href) || "",
        detector: "vision",
        region: "视觉识别",
      });
      // 新记录进来了，之前"已确认"的结论就作废，必须再看一眼
      pv.confirmed = false;
    } catch (e) {
      if (global.console && console.warn) console.warn("[视觉] 并入预览失败：", e);
      return false;
    }

    const bad = (res.agree || []).filter((a) => a === false).length;
    let warn = `本屏 ${records.length} 条是视觉模型读出来的（已标「视觉识别·需复核」）。`;
    if (res.passes === 2) {
      warn += bad
        ? `两遍互校有 ${bad} 条对不上，已降到疑似区，请重点看。`
        : "两遍互校结果一致。";
    } else {
      warn += "只跑了一遍，没做互校，数字建议人工扫一眼。";
    }
    GD.preview.addAnomaly(pv, "warn", warn, page);

    state.ui.setPage(`视觉识别 ${records.length} 条`, "");
    state.ui.setScanInfo(`视觉识别 · ${headers.length} 列${res.passes === 2 ? " · 两遍互校" : ""}`, bad ? "warn" : "");
    refreshPrimary();
    return true;
  }

  /**
   * 真的去要一次识别。
   * @param {{silent?:boolean}} opts silent=true 表示自动触发：没配好、失败都不弹窗。
   */
  async function harvestVision(opts) {
    const o = opts || {};
    if (visionBusy || state.busy) return null;
    if (!GD.vision) return null;

    const info = await visionInfo();
    if (!info || !info.ready) {
      if (!o.silent) {
        toast(`${(info && info.text) || "视觉通道没配置"} —— 在扩展的「选项」里填一下 Key`);
      }
      return null;
    }

    visionBusy = true;
    state.busy = true;
    if (state.ui) state.ui.setScanInfo(resPassText(info), "");

    let res = null;
    try {
      res = await GD.vision.harvest({ hint: visionHint() });
    } catch (e) {
      res = { ok: false, error: String((e && e.message) || e) };
    } finally {
      visionBusy = false;
      state.busy = false;
    }

    if (!res || !res.ok) {
      const why = (res && res.error) || "没有读出内容";
      if (state.ui) state.ui.setScanInfo("这一屏没读出来：" + why, "warn", why);
      return null;
    }
    return applyVision(res) ? res : null;
  }

  /**
   * 本地读不到时自动接一手。三件事一起管住，免得用户在卡片页滚一下就发一张图：
   *   1. 连续两屏本地为空才算"这不是表格页"；
   *   2. 两次之间至少隔 5 秒；
   *   3. 这一屏的文字没变化就不再问。
   */
  async function visionFallback() {
    if (!GD.vision || visionBusy || state.busy) return null;
    const info = await visionInfo();
    if (!info || !info.ready) return null;

    const now = Date.now();
    if (now - visionLastAt < VISION_COOLDOWN) return null;
    const sig = screenSig();
    if (sig && sig === visionLastSig) return null;

    visionLastAt = now;
    visionLastSig = sig;
    return harvestVision({ silent: true });
  }

  function resPassText(info) {
    return info && info.verify ? "正在视觉识别（两遍互校，约 10 秒）…" : "正在视觉识别…";
  }

  async function openPreview() {
    if (!state.previewUI) return;
    // 打开预览就代表"开始采集"：从这里起页面变化都要继续累积，
    // 否则用户确认前翻页，后几页根本不会进来。
    state.watch = true;
    const pv = ensurePv();
    // 还没采到东西时先采这一屏：否则用户点开看到空列表，会以为工具坏了
    if (!GD.preview.stats(pv).total) {
      const scanned = scanCurrentPage();
      if (!scanned) {
        // 本地一条都读不到 —— 卡片 / 列表页的典型症状。
        // 采不到证据就不必纠结"要不要用 AI"，直接让后台接一手；没配 Key 时它静默返回。
        const got = await visionFallback();
        if (!got) {
          const info = await visionInfo();
          toast(
            info && !info.ready
              ? "这一页没读到记录：确认页面上有数据；卡片页需要先在扩展的「选项」里填视觉 Key"
              : "这一页没读到记录：确认页面上有数据，或先滚到表格出现的位置"
          );
          return;
        }
      } else {
        recordAnomalies(scanned.page);
      }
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
    // 重新采一遍，列要对新的一屏重新判一次"是不是同一张表"
    state.batchChecked = false;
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
        scheduleSaveBatch();
      }
    } catch (e) {
      if (global.console && console.warn) console.warn("[采集预览] 合并本屏失败：", e);
    }
    return state.recordStats;
  }

  function scanCurrentPage() {
    /**
     * 页面自己换了（hash 路由最常见：vxe 文档、很多后台系统都是
     * 同一个 pathname 换 hash），DOM 里的表已经换成另一个了。
     *
     * 这时上一页采到的记录必须清掉：不刷新页面就不会重新走 restoreBatch，
     * 旧记录会一直挂在预览里，新表的数据并进来以后列就成了两套表的并集，
     * 屏幕上看着就是一排排「—」外加几个"根本没有的列"。
     */
    try {
      const scope = batchScope();
      if (state.routeScope && state.routeScope !== scope) {
        resetCollected(false);
        toast("页面已经换了，上一页采到的记录已清掉（避免两张表的数据混在一起）");
      }
      state.routeScope = scope;
    } catch (_) {
      /* 判断失败不影响正常采集 */
    }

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
    // 恢复的批次要是跟这一屏的列完全对不上，先丢掉再往下走，
    // 否则旧列会跟着 mergeLayout 一起留在预览里
    try {
      const alien = dropAlienBatch(pageMeta);
      if (alien) {
        toast(`这一页的列和之前采到的对不上，已清掉旧的 ${alien} 条（不是同一张表的数据）`);
        state.ui.setScanInfo("已清掉串页的旧数据", "warn");
      }
    } catch (e) {
      if (global.console && console.warn) console.warn("[采集] 清理串页批次失败：", e);
    }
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
    // 行标签已经是「本页」，正文别再重复一遍
    let pageText = `${page.orders.length} 条`;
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
    // 序号体检排在这里而不是 afterCollect：手动点「采集」直接走的就是这个函数，
    // 不经 afterCollect，挂在那边等于手动采集永远不查号。
    scheduleSeqCheck();

    return { page, pageMeta, alignedOrders, added, updated: merged.updated, sameAsLast };
  }

  // ------------------------------------------------------------ 采集体检
  const DETECTOR_NAMES = {
    table: "表格",
    aria: "ARIA 表格",
    repeat: "重复结构",
    grid: "重复列表",
    card: "卡片",
    cards: "卡片列表",
    kv: "键值区",
    form: "表单",
    vision: "视觉识别",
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
    // 区域名有时跟结构类型是同一个词（卡片列表的 region 就叫「卡片列表」），
    // 拼出来变成「卡片列表 · 卡片列表」，看着像是重复了
    if (info.region && info.region !== bits[0]) bits.push(info.region);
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
    //    但"沿用上次"要是连一列都比不了（上次存的时候压根没配上列），
    //    套它只会让结果一直是"0 列参与核对"，还不如重新推断一遍。
    const saved = state.savedMaps && state.savedMaps[mappingKey(model)];
    const applied = saved ? GD.mapping.apply(saved, state.sysMeta, model) : null;
    if (applied && GD.mapping.compareFields(applied).length) {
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
    return `v${GD.mapping.VERSION}::${GD.mapping.ledgerSig(model)}::${GD.mapping.sysSig(state.sysMeta)}`;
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
    const orphans = GD.mapping.orphanColumns(m, model).map((c) =>
      Object.assign({}, c, { rule: GD.mapping.ruleFor(m, c.name, "ledger") })
    );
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
      orphans,
    });
    if (recompute) recomputeWithPairs();
  }

  /** 用已有数据重算一次，不重新扫页 —— 改映射不该让用户再翻一遍 */
  function recomputeWithPairs() {
    if (!state.result || !state.ledger) return;
    runEngine({ quiet: true });
  }

  async function explainColumnRule(name, note) {
    if (!state.ledger || !state.mapping) return { ok: false, error: "还没有可用的字段映射" };
    const model = state.ledger.model;
    const target = (model.columns || []).find((c) => c.name === name);
    if (!target) return { ok: false, error: "台账里找不到这一列" };
    if (!GD.vision || !GD.vision.planRule) return { ok: false, error: "规则建议模块未加载" };
    const ctx = {
      target: name,
      userNote: String(note || "").slice(0, 1000),
      targetDetails: {
        name,
        type: target.type,
        samples: (target.samples || []).slice(0, 5),
        formulaSamples: (target.formulaSamples || []).slice(0, 3),
        commentSamples: (target.commentSamples || []).slice(0, 3),
        formulaCount: target.formulaCount || 0,
        commentCount: target.commentCount || 0,
      },
      pageColumns: (state.sysMeta || []).map((c) => ({
        name: c.name,
        type: c.type,
        samples: (c.samples || []).slice(0, 3),
      })),
      ledgerColumns: (model.columns || [])
        .filter((c) => c && c.name)
        .map((c) => ({
          name: c.name,
          type: c.type,
          samples: (c.samples || []).slice(0, 3),
          formulaSamples: (c.formulaSamples || []).slice(0, 2),
        })),
    };
    const res = await GD.vision.planRule(ctx);
    if (!res || !res.ok) return res || { ok: false, error: "没有返回规则" };
    res.rule.target = name;
    res.rule.side = "ledger";
    if (note) res.rule.userNote = String(note).slice(0, 1000);
    const check = GD.formula.validateRule(res.rule, model);
    if (!check.ok) {
      return { ok: false, error: check.errors.join("；"), rule: res.rule };
    }
    return res;
  }

  function acceptColumnRule(rule) {
    if (!state.mapping || !state.ledger || !rule || !rule.target) return;
    const check = GD.formula.validateRule(rule, state.ledger.model);
    if (!check.ok) {
      toast("规则没有启用：" + check.errors.join("；"));
      return;
    }
    GD.mapping.setRule(state.mapping, rule);
    refreshPairs(true);
    toast(
      `已启用「${rule.target}」的` +
        (rule.action === "derived" ? "派生公式" :
          rule.action === "ignore" ? "忽略规则" : "人工处理规则")
    );
  }

  function removeColumnRule(name) {
    if (!state.mapping) return;
    const n = GD.mapping.removeRule(state.mapping, name, "ledger");
    if (!n) return;
    refreshPairs(true);
    toast(`已删除「${name}」的规则`);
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
        const hint = !f.isKey && !f.enabled && f.suggested ? "（弱匹配建议，需手动启用）" : tail;
        return `${f.sysName} → ${f.ledName || "（未映射）"}${hint}`;
      })
      .join("\n");
    const keyText = keys.length ? keys.map((f) => f.ledName).join(" + ") : "未指定";
    // 不再重复"按「书名」匹配"——上面台账那行已经写过了。
    // 一行只留最有用的一句：这次比了哪几列。完整对照放进 title。
    state.ui.setCompare(`核对 ${cmp.length} 列：${brief}${more}`, "", 
      `按「${keyText}」匹配\n` + title);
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
      // 核对之前再算一次：用户可能刚删了几行、补录了几条，旧结论已经过期
      runSeqCheck({ toast: false });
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
        const noCols = result.stats.compareColumns === 0;
        if (noCols) {
          toast("核对完成：只对上了行，没有列参与比对");
        } else {
          toast(n ? `核对完成，${n} 条差异（${result.stats.needReview} 条需复核）` : "核对完成，没有发现差异");
        }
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
    // 清空时连"跨页保留的那一批"一起清，否则用户点重来以后，
    // 下次刷页面又把上上批的记录倒回来。
    try {
      chrome.storage.local.remove(BATCH_KEY);
    } catch (_) {
      /* 清不掉也不影响本次 */
    }
    state.rounds = 0;
    state.finalized = false;
    state.lastPageSig = "";
    state.batchChecked = false;
    state.lastSampleAt = 0;
    clearTimeout(state.sampleTimer);
    state.sampleTimer = null;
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
  /**
   * 序号连续性体检。
   *
   * 虚拟列表漏读一屏，页面不报错、我们也不报错——只是少几条记录，
   * 核对时全变成「漏录」，用户得一条条手工去对。所以读完看一眼：
   * 连号的那一列，号有没有断。断了就是有一屏没读全。
   *
   * 判不出序号列（卡片页、价格表）时一声不吭，绝不硬凑一条警告出来。
   */
  function runSeqCheck(opts) {
    const o = opts || {};
    if (!GD.seqcheck) return null;
    const pv = ensurePv();
    const before = pv.seqSig || "";
    let rep = null;
    try {
      rep = GD.seqcheck.apply(pv);
    } catch (e) {
      if (global.console && console.warn) console.warn("[表格核对助手] 序号检查失败：", e);
      return null;
    }
    if (!rep || !rep.gaps || !rep.gaps.length) return rep;
    // 同一个缺口只提示一次：每采一屏都弹一遍，用户会被刷屏
    if (o.toast !== false && rep.sig && rep.sig !== before && state.ui) {
      toast(rep.text);
    }
    return rep;
  }

  /** 停手 500ms 后再算序号：滚动读取时每屏都算太费，也没必要 */
  function scheduleSeqCheck() {
    clearTimeout(state.seqTimer);
    state.seqTimer = setTimeout(() => {
      state.seqTimer = null;
      // 自动滚读期间不抢：它自己滚完会算一次，中途算出来的缺口是"还没读到那屏"
      if (state.sweeping) return;
      runSeqCheck();
    }, 500);
  }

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
    // 手动滚着读的时候也要体检：漏没漏跟"是谁在滚"没关系
    scheduleSeqCheck();
    if (state.previewUI && state.previewUI.isOpen()) state.previewUI.refresh();
  }

  function ensureGuard() {
    if (!state.guard && GD.stability) state.guard = GD.stability.create();
    return state.guard;
  }

  /**
   * 自动把整张表读一遍。
   *
   * 前面试过让用户自己滚、我们再找空隙采样，结论是这条路走不通：
   * 读到多少取决于手滑多快、恰好落在哪一帧，调多少参数都给不了确定性。
   * 这里改成程序自己按固定步长滚、每滚一屏读一屏，滚完复原。
   * 漏不漏只跟步长有关（65% 屏，宁可重叠不跨行），跟手的快慢无关。
   */
  async function sweepAll() {
    if (state.sweeping) {
      toast("正在读，稍等");
      return;
    }
    if (!state.ui) return;
    if (!GD.sweep) {
      toast("自动读取模块没加载");
      return;
    }
    // 上一次"停止"还按着的话先解开，用户点这个按钮就是想继续读
    const g = ensureGuard();
    if (g && g.status().stopped) {
      g.reset();
      state.ui.setStopped(false);
    }

    state.sweeping = true;
    state.ui.setSweeping(true);
    // 还没读过这一页时先读一屏：一来定住是哪张表（滚动容器要靠它往上找），
    // 二来用户能立刻看到"它认得对不对"，读错了就别往下滚了
    if (!state.tableEl) scanCurrentPage();
    // 自己滚的时候别再让静态那套采样插一脚，两拨同时解析会把同一屏读花
    clearTimeout(state.sampleTimer);
    state.sampleTimer = null;
    clearTimeout(state.debounceTimer);

    const before = GD.preview.stats(ensurePv()).total;
    let last = 0;
    try {
      const res = await GD.sweep.run({
        el: state.tableEl,
        isStopped: () => {
          if (!state.sweeping) return true;
          const st = g ? g.status() : { stopped: false };
          return Boolean(st.stopped);
        },
        onStep: (p) => {
          const scanned = scanCurrentPage();
          last = GD.preview.stats(ensurePv()).total;
          state.ui.setPage(`自动读取 ${p.step} 屏 · 已 ${last} 条`, scanned ? "" : "warn");
          return { added: scanned ? scanned.added : 0 };
        },
        onProgress: (p) => {
          state.ui.setScanInfo(
            `自动读取中 ${p.step} 屏 · 已 ${last} 条`,
            "",
            "正在替你按屏滚动读取，中途你自己滚一下就会停下"
          );
        },
      });

      afterCollect(true);
      const grown = last - before;
      // 滚完了看一眼号有没有断：断了就是刚才有一屏没读全，这时候说最有用
      const seq = runSeqCheck({ toast: false });
      const seqTail =
        seq && seq.gaps && seq.gaps.length
          ? `；但「${seq.col}」断了 ${seq.gaps.length} 处，缺 ${seq.missing} 条，建议再读一遍`
          : "";
      toast(
        `${res.reason}，共 ${res.steps} 屏，本轮新增 ${grown > 0 ? grown : 0} 条，合计 ${last} 条${seqTail}`
      );
      if (res.ok && !(state.previewUI && state.previewUI.isOpen())) {
        // 读完了直接把预览打开：读到的全不全，用户得能一眼看见
        openPreview();
      }
    } catch (err) {
      console.error("[表格核对助手] 自动读取失败：", err);
      toast("自动读取中断：" + ((err && err.message) || "未知错误"));
    } finally {
      state.sweeping = false;
      state.ui.setSweeping(false);
      clearTimeout(state.sampleTimer);
      state.sampleTimer = null;
      state.lastSampleAt = Date.now();
      refreshPrimary();
    }
  }

  /** 停止自动识别：页面再变也不再重扫，直到用户手动点「重新识别」 */
  function stopWatching(reason) {
    const g = ensureGuard();
    if (g) g.stop(reason || "已停止自动识别");
    clearTimeout(state.sampleTimer);
    state.sampleTimer = null;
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

    /**
     * 真正读一次页面。两条触发路径共用：
     *   1. 页面安静下来之后（DOM 变化停了）读；
     *   2. 正在滚动时按固定节奏读（见 scheduleSample）。
     */
    function runScan(retry) {
      // 采集本身不需要台账：先让用户把页面采完、看预览，核对时再要求选台账。
      // 反过来要求"必须先选台账才肯采集"，会让只想看看工具读到什么的人卡在第一步。
      if (!state.watch) return;
      // 正在核对时页面又变了：稍后再试，不能把这次变化永久吞掉。
      if (state.busy) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = setTimeout(() => runScan(retry), SAMPLE_GAP_MS);
        return;
      }
      if (guard) guard.countScan();
      const scanned = scanCurrentPage();
      if (!scanned) {
        // 横滑/翻页时 DOM 可能先渲染出半张表，稍后再给一次机会。
        if (retry > 0) {
          clearTimeout(state.debounceTimer);
          state.debounceTimer = setTimeout(() => runScan(retry - 1), SAMPLE_GAP_MS);
          return;
        }
        // 连着两屏都读不到，就不是"还没渲染好"，而是这页本来就没有表格结构
        // （卡片 / 列表页）。这种页面没有别的办法，交给视觉通道，结果照样先进预览。
        visionMiss++;
        if (visionMiss >= VISION_AFTER_MISS) {
          visionMiss = 0;
          visionFallback();
        }
        return;
      }
      visionMiss = 0;
      if (guard) guard.countPage(state.pageNo);
      // 只有页面指纹真变了才重算。分页器文字变化、行高变化不会被当成新一页。
      if (scanned.sameAsLast && scanned.added === 0) return;
      afterCollect(scanned);
    }

    function scheduleAutoCheck(retry = 1) {
      if (!state.watch) return;
      const can = guard ? guard.canScan() : { ok: true };
      if (!can.ok) {
        if (state.ui) state.ui.setScanInfo(can.reason, "warn", can.reason);
        stopWatching(can.reason);
        return;
      }

      const fire = () => runScan(retry);

      if (guard) {
        guard.schedule(fire);
      } else {
        // 没加载稳定性模块时退回原来的防抖，行为保持一致
        clearTimeout(state.debounceTimer);
        state.debounceTimer = setTimeout(fire, MUTATION_DEBOUNCE_MS);
      }
    }

    /**
     * 滚动中的定速采样。
     *
     * 虚拟列表（vxe / el-table 这类）滚一格就换一批行，中间位置不读就永远没机会。
     * 光靠"静默 700ms 读一次"只能读到松手时那一屏，慢慢连续滑的整段路都没有采样点。
     * 这里改成不等静默，最多每 SAMPLE_GAP_MS 读一次，并且补一次尾随采样，
     * 保证停下来的位置也读得到。
     */
    function scheduleSample() {
      if (!state.watch) return;
      const wait = SAMPLE_GAP_MS - (Date.now() - state.lastSampleAt);
      if (wait > 0) {
        if (state.sampleTimer) return; // 已经排了一个，别叠加
        state.sampleTimer = setTimeout(() => {
          state.sampleTimer = null;
          scheduleSample();
        }, wait);
        return;
      }
      const can = guard ? guard.canScan() : { ok: true };
      if (!can.ok) {
        if (state.ui) state.ui.setScanInfo(can.reason, "warn", can.reason);
        stopWatching(can.reason);
        return;
      }
      state.lastSampleAt = Date.now();
      // 采样这一趟不做"读不到再试"：320ms 后还会再来一次，没必要叠重试。
      runScan(0);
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
    // 用捕获阶段监听所有滚动容器：一边按节奏采（管住连续慢滑），一边排一次静默读（管住停手）。
    window.addEventListener("scroll", (e) => {
      if (isOwnNode(e.target)) return;
      // 自动滚读期间，滚是我们自己发的：再叠一层采样会把同一屏读两遍、还会抢着改进度文字
      if (state.sweeping) return;
      scheduleSample();
      scheduleAutoCheck();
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
    // 只注册一次：整页卸载前把还没落盘的采集结果写进去（翻页站点靠它保住上一页）
    if (!start.__bound) {
      start.__bound = true;
      try {
        global.addEventListener("pagehide", flushBatchOnHide);
        global.addEventListener("beforeunload", flushBatchOnHide);
      } catch (_) {
        /* 有些环境没有 window，忽略 */
      }
    }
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
        // 「自动读全表」：读的过程中再点一下就是停止
        onSweep: () => {
          if (state.sweeping) {
            state.sweeping = false;
            toast("已停下");
            return;
          }
          sweepAll();
        },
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
        onRuleExplain: explainColumnRule,
        onRuleAccept: acceptColumnRule,
        onRuleRemove: removeColumnRule,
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
          /**
           * 删列。用户看到某一列明显不对（表头取错、或者是从别的页面串过来的），
           * 点列头上的 × 就能去掉，不用等改代码。
           *
           * 三件事一起做，缺一件这列就还会诈尸：
           *   1. 记录里标记 dropped（不删字段，位置不能挪，核对靠位置对齐）
           *   2. 记进 pv.droppedCols（下一屏采集再加回来也不显示）
           *   3. 从 layoutMeta 摘掉（否则核对时还拿它去跟台账配列）
           */
          onDropColumn: (name) => {
            const pv = ensurePv();
            if (!pv) return;
            const res = GD.preview.dropColumn(pv, name);
            if (!res.ok) {
              state.previewUI.toast(res.why || "删列失败");
              return;
            }
            const nk = String(name || "").trim();
            state.layoutMeta = (state.layoutMeta || []).filter((c) => String((c && c.name) || "").trim() !== nk);
            state.sysMeta = state.layoutMeta;
            state.sysHeaders = state.layoutMeta.map((c) => ({ ci: c.ci, name: c.name }));
            // 列变了，之前配好的"哪列对哪列"就作废，核对时重新配
            state.forcedPairs = null;
            state.mapping = null;
            state.result = null;
            scheduleSaveBatch();
            state.previewUI.toast(`已删掉「${nk}」这一列（${res.touched} 条记录）`);
            state.ui.setSession(previewSessionInfo());
            state.previewUI.refresh();
            refreshPrimary();
          },
          // 改列名：卡片页的数字列认不出名字时先叫「数值 1」，
          // 用户改成台账里的叫法（浏览人数），列配对就能对上。
          // 改了名，之前配好的"哪列对哪列"也要作废，否则还按旧名字找。
          onRenameColumn: (from, to) => {
            const pv = ensurePv();
            if (!pv) return;
            const oldK = String(from || "").trim();
            const newK = String(to || "").trim();
            const res = GD.preview.renameColumn(pv, oldK, newK);
            if (!res.ok) {
              state.previewUI.toast(res.why || "改名失败");
              state.previewUI.refresh();
              return;
            }
            for (const c of state.layoutMeta || []) {
              if (String((c && c.name) || "").trim() === oldK) c.name = newK;
            }
            state.sysMeta = state.layoutMeta;
            state.sysHeaders = (state.layoutMeta || []).map((c) => ({ ci: c.ci, name: c.name }));
            state.forcedPairs = null;
            state.mapping = null;
            state.result = null;
            scheduleSaveBatch();
            state.previewUI.toast(`「${oldK}」已改名为「${newK}」`);
            state.ui.setSession(previewSessionInfo());
            state.previewUI.refresh();
            refreshPrimary();
          },
          // 关掉预览（不管是确认、重采还是点 ×）之后把面板还回来，
          // 否则用户关掉浮层就找不到入口了。
          onClose: () => {
            state.ui.show();
            refreshPrimary();
          },
        });
      }

      restorePositions();
      loadSavedMaps().then(() => restoreLedger()).then(() => restoreBatch()).then((kept) => {
        // 视觉通道是可选件：只在后台默默问一句配置，不配置也不影响任何表格页
        visionInfo();
        // 先探一眼页面，让用户知道工具确实读到了东西
        const page = GD.scan.readPage();
        if (page.ok) {
          /**
           * 恢复回来的批次在这里先验一眼。
           *
           * 用户可能恢复完直接点开预览、一屏都不采——那样 scanCurrentPage
           * 里的校验根本轮不到跑，假列会一直挂在预览上。
           * 这里拿这次探测到的列名判一次，对不上就当场丢掉。
           */
          let alive = kept;
          try {
            const alien = dropAlienBatch(page.info.columnMeta || []);
            if (alien) {
              alive = 0;
              toast(`之前采的 ${alien} 条不是这一页的数据，已清掉`);
            }
          } catch (_) {
            /* 校验失败不影响正常使用 */
          }
          const extra = alive ? `，另有前几页采到的 ${alive} 条` : "";
          state.ui.setPage(`本页 ${page.orders.length} 条${extra}（点「采集本页并预览」开始）`, "");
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
    _vision: harvestVision,
    _sweep: sweepAll,
    _seqCheck: runSeqCheck,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
