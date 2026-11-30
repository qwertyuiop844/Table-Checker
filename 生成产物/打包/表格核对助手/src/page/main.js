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
  const AI_FEEDBACK_KEY = "ai_feedback_log";
  const MUTATION_DEBOUNCE_MS = 700;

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
    forcedPairs: null,   // 用户手动指定的 [{sysCi, ledCi}]，null = 全自动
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

  /** 给一次核对结果附加本地 AI 质量诊断，不发网络请求 */
  function attachDiagnosis(result) {
    if (!result || !GD.diagnose || !GD.diagnose.diagnose) return null;
    const diagnosis = GD.diagnose.diagnose(result, {
      session: state.session,
      systemMeta: state.sysMeta,
      warnings: state.pageWarnings,
      rounds: state.rounds,
      finalized: state.finalized,
      forcedPairs: Boolean(state.forcedPairs),
    });
    result.aiDiagnosis = diagnosis;
    return diagnosis;
  }

  /** 用户对 AI 诊断的“准确/误报”反馈只存本机，用于后续评估模型 */
  async function saveAiFeedback(payload) {
    if (!payload || !payload.diagnosis) return;
    const d = payload.diagnosis;
    const entry = {
      at: new Date().toISOString(),
      verdict: payload.verdict || "unknown",
      ledger: state.ledger ? state.ledger.name : "",
      score: d.score,
      level: d.level,
      reasonCodes: (d.reasons || []).map((x) => x.code),
      metrics: d.metrics,
      rounds: state.rounds,
      finalized: state.finalized,
    };
    try {
      const got = await chrome.storage.local.get(AI_FEEDBACK_KEY);
      const list = Array.isArray(got && got[AI_FEEDBACK_KEY]) ? got[AI_FEEDBACK_KEY] : [];
      list.push(entry);
      while (list.length > 100) list.shift();
      await chrome.storage.local.set({ [AI_FEEDBACK_KEY]: list });
      toast("已记录这次反馈，只保存在本机");
    } catch (e) {
      console.warn("[表格核对助手] AI 反馈保存失败：", e && e.message);
      toast("反馈保存失败，但不影响本次核对");
    }
  }

  // ------------------------------------------------------------ 台账
  async function loadLedgerBuffer(buffer, name, opts) {
    const o = opts || {};
    const wb = await GD.xlsx.read(buffer);
    if (!wb.sheets.length) throw new Error("这个文件里没有工作表");

    // 解析是异步的，这中间用户很可能已经自己选了台账。
    // 恢复旧台账是"锦上添花"，用户的手动选择永远优先，这里直接把结果丢掉。
    if (o.fromRestore && state.userPicked) return;

    // 一个工作簿常常有好几张表（封面、汇总、说明、真正的数据）。
    // 不猜"第一张就是数据"，每张都试一遍，取能读出最多记录的那张。
    let sheet = null;
    let parsed = null;
    for (const sh of wb.sheets) {
      const p = GD.ledger.parseRows(sh.rows, { source: "ledger" });
      if (!parsed || p.orders.length > parsed.orders.length) {
        sheet = sh;
        parsed = p;
      }
    }
    if (wb.sheets.length > 1) {
      parsed.warnings.push(`这个文件有 ${wb.sheets.length} 个工作表，用的是「${sheet.name}」`);
    }

    if (!parsed.orders.length) {
      // 把"到底为什么读不出来"说清楚：是没找到表头，还是找到了但没有能对齐的列
      const detail = (parsed.warnings || [])
        .filter((w) => w && !w.includes("不参与比对"))
        .slice(0, 2)
        .join("；");
      throw new Error(
        detail ||
          "这份表里没读到数据。请确认表头行下面有内容，且有一列每行都不同（编号 / 单号 / 序号）。"
      );
    }

    // 每列的名字/类型/样本值：跟页面上的列配对时要用
    const columnMeta = GD.columns ? GD.columns.columnMeta(sheet.rows, parsed.headerIndex) : [];

    state.ledger = {
      name,
      orders: parsed.orders,
      sheet: sheet.name,
      headerIndex: parsed.headerIndex,
      keyColumn: parsed.keyColumn,
      keyColumnName: parsed.keyColumnName || "",
      columnMeta,
      warnings: parsed.warnings,
    };

    state.session.clear();
    state.rounds = 0;
    state.finalized = false;
    state.lastPageSig = "";
    state.layoutMeta = [];
    state.tableEl = null;
    state.tableHeaders = [];
    state.result = null;
    // 换了台账 → 列号的含义全变了，手动配对必须作废，否则会安静地比错列
    state.forcedPairs = null;
    state.sysSig = "";
    state.sysMeta = [];
    state.sysKey = -1;
    state.pageWarnings = [];
    // 换了台账 = 新的一轮识别，统一记录也要从零开始
    state.records = [];
    state.pageNo = 1;
    state.pageInfo = null;
    state.recordStats = null;

    state.ui.setLedger(name, parsed.orders.length, parsed.keyColumnName);
    state.ui.setSession({ count: 0 });
    state.ui.renderResult(null);
    state.ui.setPage("尚未识别", "empty");
    state.ui.setCompare("待识别", "empty");
    state.ui.closePairEditor();
    state.ui.setPairEditor(null);

    // 顺手先跟当前页配一次列，让用户马上看到"它打算比哪几列"
    try {
      const probe = GD.scan.readPage();
      if (probe.ok) buildPairs(probe.info);
    } catch (e) {
      // 配对只是预告，失败不影响稍后的核对
    }

    if (parsed.warnings.length) {
      state.ui.toast(parsed.warnings[0]);
    } else {
      const by = parsed.keyColumnName ? `，按「${parsed.keyColumnName}」对齐` : "";
      state.ui.toast(`已读入 ${parsed.orders.length} 条${by}`);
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
    const records = GD.record.fromOrders(alignedOrders, {
      headers,
      roles,
      keyCols: state.sysKey,
      origin: {
        detector: (page.info && page.info.kind) || "table",
        source: "system",
        path,
        region: "主表",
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

    state.ui.setSession({
      count: state.session.size,
      rounds: state.rounds,
      finalized: state.finalized,
      pages: pg && pg.pages,
    });

    updateScanInfo(page);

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
          collected: state.session ? state.session.size : 0,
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

    // 横向滚动只会在右边追加新列，旧列号不变，手动配对仍然有效。
    // 只有列被删除/重排时才作废旧的手动配对，避免安静地比错列。
    const prev = state.sysSig ? state.sysSig.split("\u0001") : [];
    const appendOnly = names.length >= prev.length && prev.every((n, i) => n === names[i]);
    if (state.sysSig && state.sysSig !== sig && state.forcedPairs && !appendOnly) {
      state.forcedPairs = null;
      toast("页面上的表变了，手动配的列已还原成自动");
    }
    state.sysSig = sig;

    refreshPairs(Boolean(opts && opts.recompute));
    return state.pairsInfo;
  }

  /**
   * 重算配对。用户改一列、恢复自动、换台账都走这里，保证「面板显示什么」
   * 和「实际比什么」永远同一份数据 —— 两处各算一次迟早会不一致。
   */
  function refreshPairs(recompute) {
    if (!GD.columns || !state.ledger || !state.sysMeta.length) return;
    const info = GD.columns.pairColumns(state.sysMeta, state.ledger.columnMeta || [], {
      sysKeyCi: state.sysKey,
      ledKeyCi: state.ledger.keyColumn,
      forced: state.forcedPairs || undefined,
    });
    state.pairsInfo = info;

    // 下拉里不列"对齐键"那一列：它已经被拿去配对记录行了，选它也不会生效，
    // 列出来只会让用户以为自己改了（实际什么都没发生）。
    const keyCis = (k) => (k == null || k === -1 ? [] : Array.isArray(k) ? k : [k]);
    const sysKeys = keyCis(state.sysKey);
    const ledKeys = keyCis(state.ledger.keyColumn);
    const pick = (list, keys) =>
      (list || [])
        .filter((c) => c.name && keys.indexOf(c.ci) < 0)
        .map((c) => ({ ci: c.ci, name: c.name }));

    updateCompareLine(info);
    state.ui.setPairEditor({
      sysCols: pick(state.sysMeta, sysKeys),
      ledCols: pick(state.ledger.columnMeta, ledKeys),
      pairs: info.pairs,
    });
    if (recompute) recomputeWithPairs();
  }

  /** 用已有的会话数据重算一次，不重新扫页 —— 改列不该让用户再翻一遍 */
  function recomputeWithPairs() {
    if (!state.result || !state.ledger) return;
    const info = state.pairsInfo;
    const result = GD.reconcile.reconcile(Array.from(state.session.values()), state.ledger.orders, {
      ledgerPath: state.ledger.name,
      ledgerSheet: state.ledger.sheet,
      deferMissingInSystem: !state.finalized,
      columnPairs: info ? info.pairs : undefined,
      columnInfo: info ? { sysOnly: info.sysOnly, ledOnly: info.ledOnly } : undefined,
      systemHeaders: state.sysHeaders,
      ledgerHeaders: (state.ledger.columnMeta || []).map((c) => ({ ci: c.ci, name: c.name })),
    });
    for (const w of state.pageWarnings || []) {
      if (!result.warnings.includes(w)) result.warnings.push(w);
    }
    const diagnosis = attachDiagnosis(result);
    state.result = result;
    state.ui.renderResult(result, { finalized: state.finalized, diagnosis });
  }

  function updateCompareLine(info) {
    if (!state.ui) return;
    if (!info) {
      state.ui.setCompare("这一页没读出列信息", "empty");
      return;
    }
    const n = info.pairs.length;
    const manual = info.pairs.some((p) => p.how === "手动指定");
    if (!n) {
      state.ui.setCompare("两边没有能对上的列", "empty",
        "只能判断哪条有、哪条没有，没法比内容。点「调整」可以自己指定");
      return;
    }
    const brief = GD.columns.describePairs(info.pairs, 4);
    const title = info.pairs
      .map((p) => `${p.sysName} ↔ ${p.ledName}　（${p.how}）`)
      .join("\n");
    state.ui.setCompare(`比 ${n} 列${manual ? "（手动）" : ""}：${brief}`, "", title);
  }

  // ------------------------------------------------------------ 核对
  function runCheck(opts) {
    const o = opts || {};
    if (state.busy) return;
    if (!state.ledger) {
      toast("请先选择你的台账 Excel");
      return;
    }

    state.busy = true;
    state.ui.setBusy(true);

    try {
      const scanned = o.scanned || scanCurrentPage();
      if (!scanned) {
        state.busy = false;
        state.ui.setBusy(false);
        return;
      }
      const page = scanned.page;

      state.watch = true; // 用过一次之后开始盯页面变化

      // 表头/告警已由 scanCurrentPage() 按累积布局维护好，这里只负责配对和核对。
      const pairsInfo = buildPairs(page.info) || state.pairsInfo;
      const result = GD.reconcile.reconcile(Array.from(state.session.values()), state.ledger.orders, {
        ledgerPath: state.ledger.name,
        ledgerSheet: state.ledger.sheet,
        deferMissingInSystem: !state.finalized,
        columnPairs: pairsInfo ? pairsInfo.pairs : undefined,
        columnInfo: pairsInfo ? { sysOnly: pairsInfo.sysOnly, ledOnly: pairsInfo.ledOnly } : undefined,
        systemHeaders: state.sysHeaders,
        ledgerHeaders: (state.ledger.columnMeta || []).map((c) => ({ ci: c.ci, name: c.name })),
      });

      // 把扫描阶段的提示（列没认全等）并进去
      for (const w of page.info.warnings || []) {
        if (!result.warnings.includes(w)) result.warnings.push(w);
      }

      const diagnosis = attachDiagnosis(result);
      state.result = result;
      state.ui.renderResult(result, { finalized: state.finalized, diagnosis });
      if (o.toast !== false) {
        toast(`核对完成，发现 ${result.diffs.length} 处差异`);
      }
    } catch (err) {
      console.error("[表格核对助手] 核对失败：", err);
      toast((err && err.message) || "核对失败");
    } finally {
      state.busy = false;
      state.ui.setBusy(false);
    }
  }

  /** 用户点「都翻完了」：用累积全集重算，这次才真正判忘删 */
  function finalizeSession() {
    if (!state.ledger) {
      toast("请先选择台账");
      return;
    }
    if (state.session.size === 0) {
      toast("还没识别到任何工单");
      return;
    }
    state.finalized = true;
    state.ui.setSession({
      count: state.session.size,
      rounds: state.rounds,
      finalized: true,
    });

    const pairsInfo = state.pairsInfo;
    const result = GD.reconcile.reconcile(Array.from(state.session.values()), state.ledger.orders, {
      ledgerPath: state.ledger.name,
      ledgerSheet: state.ledger.sheet,
      deferMissingInSystem: false,
      columnPairs: pairsInfo ? pairsInfo.pairs : undefined,
      columnInfo: pairsInfo ? { sysOnly: pairsInfo.sysOnly, ledOnly: pairsInfo.ledOnly } : undefined,
      systemHeaders: state.sysHeaders || [],
      ledgerHeaders: (state.ledger.columnMeta || []).map((c) => ({ ci: c.ci, name: c.name })),
    });
    const diagnosis = attachDiagnosis(result);
    state.result = result;
    state.ui.renderResult(result, { finalized: true, diagnosis });
    toast(result.diffs.length ? `共 ${result.diffs.length} 处差异` : "全部对得上");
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
    state.layoutMeta = [];
    state.tableEl = null;
    state.tableHeaders = [];
    state.pageWarnings = [];
    state.records = [];
    state.pageNo = 1;
    state.pageInfo = null;
    state.recordStats = null;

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
  function ensureGuard() {
    if (!state.guard && GD.stability) state.guard = GD.stability.create();
    return state.guard;
  }

  /** 停止自动识别：页面再变也不再重扫，直到用户手动点「重新识别」 */
  function stopWatching(reason) {
    const g = ensureGuard();
    if (g) g.stop(reason || "已停止自动识别");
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
        if (!state.watch || !state.ledger) return;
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
        runCheck({ toast: false, scanned });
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
        onRun: () => runCheck(),
        onFinalize: finalizeSession,
        onExport: exportReport,
        onClose: () => {},
        onMoved: (pos) => savePos(POS_KEY, pos),
        onBallMoved: (pos) => savePos(BALL_KEY, pos),
        onPairsChange: (pairs) => {
          state.forcedPairs = pairs && pairs.length ? pairs : null;
          refreshPairs(true);
        },
        onAiFeedback: saveAiFeedback,
        onPairsReset: () => {
          state.forcedPairs = null;
          refreshPairs(true);
          toast("已恢复自动配对");
        },
      });
      restorePositions();
      restoreLedger().then(() => {
        // 先探一眼页面，让用户知道工具确实读到了东西
        const page = GD.scan.readPage();
        if (page.ok) {
          state.ui.setPage(`本页 ${page.orders.length} 条（点「识别并核对」开始）`, "");
        } else {
          state.ui.setPage(page.info.warnings[0] || "这一页没找到工单表格", "empty");
        }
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
    _scan: scanCurrentPage,
    _finalize: finalizeSession,
    _reset: resetCollected,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
