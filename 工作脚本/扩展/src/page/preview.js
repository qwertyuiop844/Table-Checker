/**
 * page/preview.js —— 采集预览界面
 *
 * 为什么单独开一个全屏浮层，而不是塞进 424px 的面板里：
 *   预览要干的事是"逐条看、逐条改"。一条记录可能有七八个字段，
 *   面板里一行只放得下两三个，用户就得反复横滑——看不清就谈不上确认。
 *
 * 它是一道闸门，不是一张报表：
 *   - 没确认之前，「进入核对」按不动；
 *   - 有记录识别不完整 / 内容重复时，按钮上方直接说清楚，不假装成功；
 *   - 每条都能看到"从哪一页、哪个区域、用什么方式读出来的、有多大把握"，
 *     把握不足的能一键定位回原页面看一眼。
 *
 * 这个文件只负责画和转发点击；状态怎么变由 core/preview.js 决定，
 * 这样"改了能不能被覆盖"这类规则才能在 Node 里测。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  // 与 main.js 的 DETECTOR_NAMES 保持同一套说法：用户看到的名字不该两处不一样
  const DETECTOR_NAMES = {
    table: "表格",
    aria: "ARIA 表格",
    repeat: "重复结构",
    grid: "重复列表",
    card: "卡片",
    kv: "键值区",
    form: "表单",
    manual: "手工补录",
    vision: "视觉识别",
  };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }

    .pop {
      position: fixed; inset: 0; margin: 0; padding: 0; border: 0;
      width: auto; height: auto; min-width: 0; min-height: 0;
      max-width: none; max-height: none;
      background: transparent; overflow: visible; color: inherit;
      pointer-events: none;
    }

    .wrap {
      position: fixed; inset: 0; pointer-events: none;
      z-index: 2147483646;
      font: 13px/1.6 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
      color: #1f2329;
      --brand: #1a5fb4;
      --brand-weak: #e8f3ff;
      --line: #e5e6eb;
      --weak: #f7f8fa;
      --muted: #646a73;
      --faint: #8a9099;
      --danger: #b3352f;
      --danger-weak: #fdeced;
      --warn: #b35c00;
      --warn-weak: #fff8e6;
      --ok: #1a7f43;
      --ok-weak: #eef7f0;
    }

    /* 遮罩：挡住页面，避免用户以为下面还能点 */
    .mask {
      position: fixed; inset: 0; background: rgba(20,24,30,.42);
      pointer-events: auto; display: none;
    }
    .mask.open { display: block; }

    .box {
      position: fixed; left: 50%; top: 50%; transform: translate(-50%,-50%);
      width: min(1120px, 94vw); height: min(760px, 88vh);
      background: #fff; border-radius: 12px;
      box-shadow: 0 18px 60px rgba(0,0,0,.28);
      display: none; flex-direction: column; overflow: hidden;
      pointer-events: auto;
    }
    .box.open { display: flex; }

    /* ---------------- 标题 ---------------- */
    .hd {
      display: flex; align-items: center; gap: 10px;
      padding: 13px 16px; border-bottom: 1px solid var(--line); flex: none;
      cursor: grab; user-select: none;
    }
    /* 拖动中的鼠标形态，顺便关掉文字选中，否则拖一下就把标题选中了 */
    .box.dragging, .box.dragging .hd { cursor: grabbing; }
    .hd .t { font-size: 15px; font-weight: 600; flex: none; }
    .hd .sub { font-size: 12px; color: var(--muted); flex: 1; min-width: 0;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .hd .x {
      width: 28px; height: 28px; border: 0; border-radius: 6px; background: transparent;
      color: var(--muted); font-size: 18px; line-height: 1; cursor: pointer; flex: none;
    }
    .hd .x:hover { background: var(--weak); }

    /* ---------------- 计数 ---------------- */
    .stats { display: flex; gap: 8px; padding: 12px 16px 4px; flex: none; flex-wrap: wrap; }
    .stat {
      flex: 1; min-width: 96px; border: 1px solid var(--line); border-radius: 8px;
      padding: 7px 10px; background: var(--weak);
    }
    .stat .n { font-size: 19px; font-weight: 600; line-height: 1.25; }
    .stat .l { font-size: 11.5px; color: var(--muted); }
    .stat.bad { background: var(--danger-weak); border-color: #f3cfd0; }
    .stat.bad .n { color: var(--danger); }
    .stat.warn { background: var(--warn-weak); border-color: #f2e0b8; }
    .stat.warn .n { color: var(--warn); }
    .stat.ok .n { color: var(--ok); }

    /* ---------------- 提示 ---------------- */
    .alerts { padding: 8px 16px 0; flex: none; max-height: 118px; overflow-y: auto; }
    .alert {
      font-size: 12px; border-radius: 7px; padding: 6px 9px; margin-bottom: 6px;
      line-height: 1.6; display: flex; gap: 6px; align-items: flex-start;
    }
    .alert .tag { flex: none; font-weight: 600; }
    .alert.warn { background: var(--warn-weak); border: 1px solid #f2e0b8; color: #8a5a00; }
    .alert.block { background: var(--danger-weak); border: 1px solid #f3cfd0; color: var(--danger); }
    .alert.info { background: var(--brand-weak); border: 1px solid #cfe2fb; color: #14508c; }

    /* ---------------- 工具条 ---------------- */
    .tools {
      display: flex; align-items: center; gap: 8px; padding: 10px 16px 8px; flex: none;
      border-bottom: 1px solid var(--line);
    }
    /* 「显示识别信息」开关：来源/识别/置信度这三列不是页面上的数据，默认不显示 */
    .metatog {
      display: flex; align-items: center; gap: 4px; font-size: 12px;
      color: var(--muted); cursor: pointer; flex: none; white-space: nowrap;
    }
    .metatog input { margin: 0; cursor: pointer; }

    /* 列头：名字 + 删这一列的 ×（鼠标移上去才出现，平时不干扰阅读） */
    .hcell { display: flex; align-items: center; gap: 2px; }
    .hcell .hn {
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0;
      cursor: text; border-radius: 3px; padding: 0 2px;
    }
    .hcell .hn:hover { background: var(--brand-weak); color: #14508c; }
    .hcell input.rename {
      width: 100%; min-width: 0; height: 20px; font-size: 12px; padding: 0 3px;
      border: 1px solid var(--brand); border-radius: 4px; background: #fff; color: #1f2329;
    }
    .hcell .colx {
      flex: none; width: 16px; height: 16px; line-height: 1; padding: 0;
      border: 0; border-radius: 4px; background: transparent; color: var(--faint);
      font-size: 14px; cursor: pointer; opacity: 0;
    }
    th:hover .hcell .colx { opacity: 1; }
    .hcell .colx:hover { background: var(--danger-weak); color: var(--danger); }
    .tabs { display: flex; gap: 4px; flex: 1; min-width: 0; overflow-x: auto; }
    .tab {
      border: 1px solid transparent; background: transparent; border-radius: 14px;
      height: 26px; padding: 0 10px; font-size: 12px; color: var(--muted);
      cursor: pointer; white-space: nowrap; flex: none;
    }
    .tab:hover { background: var(--weak); }
    .tab.on { background: var(--brand-weak); border-color: #cfe2fb; color: #14508c; font-weight: 600; }
    .tab .c { opacity: .75; margin-left: 3px; }
    .search {
      flex: none; width: 168px; height: 28px; border: 1px solid #c9cdd4; border-radius: 7px;
      padding: 0 8px; font-size: 12px; color: #1f2329; background: #fff;
    }
    .search:focus { outline: none; border-color: var(--brand); }

    /* ---------------- 表格 ---------------- */
    .scroll { flex: 1; min-height: 0; overflow: auto; }
    .scroll::-webkit-scrollbar { width: 9px; height: 9px; }
    .scroll::-webkit-scrollbar-thumb { background: #d5d8dd; border-radius: 5px; }

    table { border-collapse: separate; border-spacing: 0; width: 100%; table-layout: fixed; }
    th, td {
      text-align: left; padding: 6px 8px; border-bottom: 1px solid #f0f1f3;
      font-size: 12.5px; vertical-align: top; word-break: break-all;
    }
    thead th {
      position: sticky; top: 0; z-index: 2; background: #fafbfc;
      font-size: 11.5px; font-weight: 600; color: var(--muted);
      border-bottom: 1px solid var(--line); white-space: nowrap;
    }
    thead th.key::after { content: " 键"; color: var(--brand); font-size: 10px; }

    tr.row { cursor: pointer; }
    tr.row:hover td { background: #fbfcfe; }
    tr.row.sel td { background: #f4f9ff; }
    tr.row.gone td { background: #fafafa; color: var(--faint); }
    tr.row.gone .val { text-decoration: line-through; }
    /* 左边缘的状态条：一眼看出哪几条要处理 */
    tr.row td.mk { position: relative; padding-left: 10px; }
    tr.row td.mk::before {
      content: ""; position: absolute; left: 0; top: 4px; bottom: 4px; width: 3px;
      border-radius: 2px; background: transparent;
    }
    tr.row.t-bad td.mk::before { background: #d14343; }
    tr.row.t-warn td.mk::before { background: #e08a2e; }
    tr.row.t-manual td.mk::before { background: #2f9e6b; }
    tr.row.t-edit td.mk::before { background: #5c86c4; }

    .val { display: block; max-height: 38px; overflow: hidden; }
    .val.empty { color: #c0c4cc; }
    .val.key { font-family: Consolas, "Courier New", monospace; font-weight: 600; }
    .val.edited { background: #fffbe6; box-shadow: 0 0 0 2px #fffbe6; border-radius: 2px; }

    .num { color: var(--faint); font-size: 11.5px; text-align: right; }
    .src { font-size: 11.5px; color: var(--muted); white-space: nowrap; }
    .src b { color: #1f2329; font-weight: 600; }
    .conf { font-size: 11.5px; font-variant-numeric: tabular-nums; }
    .conf.low { color: var(--danger); font-weight: 600; }
    .conf.mid { color: var(--warn); }
    .conf.high { color: var(--muted); }

    .badges { display: flex; flex-wrap: wrap; gap: 3px; margin-top: 2px; }
    /* 关掉「识别信息」时这些标记挪到操作列，需要在按钮上方留一点距离 */
    .badges.inop { margin: 0 0 3px; }
    .bd { font-size: 10px; padding: 0 5px; border-radius: 3px; line-height: 16px; }
    .bd.edit { background: #e8f3ff; color: #14508c; }
    .bd.manual { background: var(--ok-weak); color: var(--ok); }
    .bd.dup { background: var(--warn-weak); color: var(--warn); }
    .bd.ai { background: #fdf0d5; color: #8a5300; }
    .bd.bad { background: var(--danger-weak); color: var(--danger); }
    .bd.del { background: #f2f3f5; color: var(--muted); }

    .ops { display: flex; gap: 4px; justify-content: flex-end; }
    .op {
      border: 1px solid #d3d7dd; background: #fff; border-radius: 5px;
      height: 22px; padding: 0 7px; font-size: 11px; color: var(--muted);
      cursor: pointer; white-space: nowrap;
    }
    .op:hover { border-color: var(--brand); color: var(--brand); }
    .op.del:hover { border-color: var(--danger); color: var(--danger); }

    /* ---------------- 展开编辑 ---------------- */
    tr.detail > td { background: #fbfcfe; padding: 0; border-bottom: 1px solid var(--line); }
    .det { padding: 10px 14px 12px; }
    .det .hint {
      font-size: 11.5px; color: var(--muted); margin-bottom: 8px; line-height: 1.7;
      word-break: break-all;
    }
    .det .hint b { color: #1f2329; }
    .fields { display: grid; grid-template-columns: repeat(auto-fill, minmax(238px, 1fr)); gap: 8px; }
    .fld { display: flex; flex-direction: column; gap: 3px; }
    .fld label { font-size: 11px; color: var(--muted); }
    .fld label .was { color: var(--faint); }
    .fld input {
      height: 28px; border: 1px solid #c9cdd4; border-radius: 6px; padding: 0 8px;
      font-size: 12.5px; color: #1f2329; background: #fff; width: 100%;
      font-family: inherit;
    }
    .fld input:focus { outline: none; border-color: var(--brand); box-shadow: 0 0 0 2px #e8f3ff; }
    .fld input.changed { border-color: #e0a33a; background: #fffdf5; }
    .det .foot { display: flex; gap: 8px; margin-top: 10px; align-items: center; flex-wrap: wrap; }
    .det .foot .sp { flex: 1; }
    .ghost {
      height: 26px; padding: 0 10px; border-radius: 6px; font-size: 11.5px;
      border: 1px solid #c9cdd4; background: #fff; color: #1f2329; cursor: pointer;
    }
    .ghost:hover { border-color: var(--brand); color: var(--brand); }
    .ghost.danger { color: var(--danger); border-color: #e8c4c4; }
    .ghost.danger:hover { background: var(--danger-weak); }

    /* ---------------- 补录 ---------------- */
    .addbox {
      display: none; border-top: 1px solid var(--line); background: #fbfcfe;
      padding: 10px 16px 12px; flex: none; max-height: 42%; overflow-y: auto;
    }
    .addbox.open { display: block; }
    .addbox .t { font-size: 12.5px; font-weight: 600; margin-bottom: 8px; }
    .addbox .t .tip { font-weight: 400; color: var(--muted); font-size: 11.5px; margin-left: 6px; }
    .addbox .fields { grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); }
    .addbox .foot { display: flex; gap: 8px; margin-top: 10px; align-items: center; }
    .addbox .foot .sp { flex: 1; }

    /* ---------------- 底部 ---------------- */
    .ft {
      display: flex; align-items: center; gap: 10px; flex: none;
      padding: 11px 16px; border-top: 1px solid var(--line); background: #fff;
    }
    .ft .note { flex: 1; min-width: 0; font-size: 11.5px; color: var(--muted); line-height: 1.5; }
    .ft .note.bad { color: var(--danger); }
    .ft button {
      height: 32px; padding: 0 14px; border-radius: 7px; font-size: 12.5px;
      border: 1px solid #c9cdd4; background: #fff; color: #1f2329; cursor: pointer; flex: none;
    }
    .ft button:hover:not(:disabled) { border-color: var(--brand); color: var(--brand); }
    .ft button:disabled { opacity: .45; cursor: not-allowed; }
    .ft .go {
      background: var(--brand); border-color: var(--brand); color: #fff; font-weight: 500;
      min-width: 168px;
    }
    .ft .go:hover:not(:disabled) { background: #17539e; border-color: #17539e; color: #fff; }
    .ft .go.warn { background: #b35c00; border-color: #b35c00; }
    .ft .go.warn:hover:not(:disabled) { background: #8f4a00; border-color: #8f4a00; }

    .empty {
      text-align: center; color: var(--faint); font-size: 12.5px; padding: 42px 20px; line-height: 2;
    }
    .more { text-align: center; padding: 10px; }
    .more button {
      height: 28px; padding: 0 14px; border-radius: 6px; border: 1px solid #c9cdd4;
      background: #fff; font-size: 12px; color: var(--muted); cursor: pointer;
    }

    .toast {
      position: fixed; left: 50%; bottom: 40px; transform: translateX(-50%) translateY(8px);
      background: rgba(31,35,41,.92); color: #fff; font-size: 12.5px;
      padding: 8px 16px; border-radius: 20px; opacity: 0; pointer-events: none;
      transition: opacity .18s ease, transform .18s ease;
      max-width: 70vw; text-align: center;
    }
    .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  `;

  /** 一屏最多画这么多行，再多给"继续显示"——几万条一次性塞进 DOM 会卡住整页 */
  const PAGE_SIZE = 200;

  const FILTERS = [
    { k: "all", label: "全部" },
    { k: "bad", label: "待确认" },
    { k: "dup", label: "重复" },
    { k: "edit", label: "已改" },
    { k: "deleted", label: "已删" },
  ];

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function create(handlers) {
    const h = handlers || {};

    const host = el("div", "pv-host");
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CSS;
    shadow.appendChild(style);

    const wrap = el("div", "wrap");
    const mask = el("div", "mask");
    const box = el("div", "box");

    // 标题
    const hd = el("div", "hd");
    const title = el("div", "t", "采集预览");
    const sub = el("div", "sub", "");
    const btnX = el("button", "x", "×");
    btnX.title = "关闭预览（不确认，核对不会开始）";
    hd.append(title, sub, btnX);

    /**
     * 标题栏拖动。
     *
     * 浮层默认在屏幕正中，但它要盖住半张表——用户核对到某一行想回头看页面，
     * 或者「下一页」正好在浮层底下，就必须能把它挪开。
     * 用 pointer 事件而不是 mouse：触屏板/触控屏也能拖。
     */
    let drag = null;
    const endDrag = (e) => {
      if (!drag) return;
      drag = null;
      box.classList.remove("dragging");
      try {
        hd.releasePointerCapture(e.pointerId);
      } catch (_) {
        /* 指针已经释放过就算了 */
      }
    };
    hd.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest("button")) return;
      const r = box.getBoundingClientRect();
      // 先落成 left/top 的像素值：类里是 translate(-50%,-50%)，直接改 left 会打架
      box.style.transform = "none";
      box.style.left = r.left + "px";
      box.style.top = r.top + "px";
      box.classList.add("dragging");
      drag = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height };
      try {
        hd.setPointerCapture(e.pointerId);
      } catch (_) {
        /* 拿不到捕获也能拖，只是快速甩出窗口时会跟丢 */
      }
      e.preventDefault();
    });
    hd.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const maxL = Math.max(0, (global.innerWidth || 0) - drag.w);
      const maxT = Math.max(0, (global.innerHeight || 0) - drag.h);
      // 夹在视口里：拖出去就找不回来了，尤其窗口变小之后
      const l = Math.min(maxL, Math.max(0, drag.left + (e.clientX - drag.x)));
      const t = Math.min(maxT, Math.max(0, drag.top + (e.clientY - drag.y)));
      box.style.left = l + "px";
      box.style.top = t + "px";
    });
    hd.addEventListener("pointerup", endDrag);
    hd.addEventListener("pointercancel", endDrag);

    // 计数
    const statsBar = el("div", "stats");

    // 提示
    const alerts = el("div", "alerts");

    // 工具条
    const tools = el("div", "tools");
    const tabs = el("div", "tabs");
    const search = el("input", "search");
    search.type = "search";
    search.placeholder = "搜内容 / 工单号";
    const metaTog = el("label", "metatog");
    const metaChk = document.createElement("input");
    metaChk.type = "checkbox";
    metaTog.append(metaChk, document.createTextNode("识别信息"));
    metaTog.title =
      "显示「来源 / 识别方式 / 置信度」三列。这三列不是页面上的数据，核对时也用不到，默认不显示。";
    metaChk.addEventListener("change", () => {
      showMeta = metaChk.checked;
      renderTable();
    });
    tools.append(tabs, metaTog, search);

    // 表格
    const scroll = el("div", "scroll");
    const table = el("table");
    const thead = el("thead");
    const tbody = el("tbody");
    table.append(thead, tbody);
    scroll.appendChild(table);

    // 补录
    const addBox = el("div", "addbox");

    // 底部
    const ft = el("div", "ft");
    const btnAdd = el("button", null, "＋ 补一条漏掉的");
    const note = el("div", "note", "");
    const btnRecollect = el("button", null, "返回重新采集");
    const btnGo = el("button", "go", "确认采集并进入核对");
    ft.append(btnAdd, note, btnRecollect, btnGo);

    const toastEl = el("div", "toast");

    box.append(hd, statsBar, alerts, tools, scroll, addBox, ft);
    const pop = el("div", "pop");
    pop.setAttribute("popover", "manual");
    wrap.append(mask, box);
    shadow.append(pop);
    pop.append(wrap, toastEl);

    // ---------- 内部界面状态（不属于数据，重开时重置） ----------
    let filter = "all";
    let keyword = "";
    let expanded = new Set();
    let limit = PAGE_SIZE;
    let toastTimer = null;
    let open = false;
    // 「来源 / 识别 / 置信度」这三列默认不显示：它们不是页面上的数据，
    // 用户核对时只看表里的内容，多三列纯干扰（也是"屏幕上没有的指标"的来源）
    let showMeta = false;

    function getState() {
      return h.getState ? h.getState() : null;
    }

    function toast(msg) {
      toastEl.textContent = msg;
      toastEl.classList.add("show");
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2000);
    }

    function raiseToTop() {
      if (typeof pop.showPopover !== "function") {
        pop.removeAttribute("popover");
        return;
      }
      try {
        if (pop.matches(":popover-open")) return;
        const before = document.activeElement;
        pop.showPopover();
        if (!pop.matches(":popover-open")) {
          pop.removeAttribute("popover");
          return;
        }
        if (before && before !== document.body && typeof before.focus === "function") {
          before.focus({ preventScroll: true });
        }
      } catch (_) {
        pop.removeAttribute("popover");
      }
    }

    // ---------- 日志/工具 ----------
    function detectorName(d) {
      return DETECTOR_NAMES[d] || d || "未知";
    }

    function pct(conf) {
      const n = typeof conf === "number" ? conf : 1;
      return Math.round(n * 100) + "%";
    }

    function confClass(conf) {
      const n = typeof conf === "number" ? conf : 1;
      if (n < 0.5) return "low";
      if (n < 0.7) return "mid";
      return "high";
    }

    /** 一行记录属于哪种状态，决定左侧色条与标记 */
    function rowTone(r) {
      if (r.deleted) return "gone";
      if (GD.preview && GD.preview.isSuspect(r)) return "t-bad";
      if (r.dup) return "t-warn";
      if (r.state === "manual") return "t-manual";
      if (r.pinned) return "t-edit";
      return "";
    }

    function passFilter(r) {
      if (!r) return false;
      if (filter === "deleted") return !!r.deleted;
      if (r.deleted) return filter === "all";
      if (filter === "bad") return GD.preview ? GD.preview.isSuspect(r) : false;
      if (filter === "dup") return !!r.dup;
      if (filter === "edit") return !!r.pinned && r.state !== "manual";
      return true;
    }

    function passKeyword(r) {
      if (!keyword) return true;
      const k = keyword.toLowerCase();
      const id = (r.id && r.id.raw) || "";
      if (id.toLowerCase().indexOf(k) >= 0) return true;
      return (r.fields || []).some((f) => String(f.v || "").toLowerCase().indexOf(k) >= 0);
    }

    function visibleRows() {
      const pv = getState();
      if (!pv) return [];
      return (pv.records || []).filter((r) => passFilter(r) && passKeyword(r));
    }

    function countBy(kind) {
      const pv = getState();
      const all = (pv && pv.records) || [];
      if (kind === "all") return all.length;
      if (kind === "deleted") return all.filter((r) => r.deleted).length;
      if (kind === "bad") return all.filter((r) => !r.deleted && GD.preview && GD.preview.isSuspect(r)).length;
      if (kind === "dup") return all.filter((r) => !r.deleted && r.dup).length;
      if (kind === "edit") return all.filter((r) => !r.deleted && r.pinned && r.state !== "manual").length;
      return 0;
    }

    // ---------- 顶部 ----------
    function renderStats() {
      const pv = getState();
      const s = GD.preview.stats(pv);
      statsBar.innerHTML = "";
      const cell = (n, l, cls) => {
        const d = el("div", "stat" + (cls ? " " + cls : ""));
        d.append(el("div", "n", String(n)), el("div", "l", l));
        return d;
      };
      statsBar.append(
        cell(s.active, "条记录（可核对）", s.active ? "ok" : "bad"),
        cell(s.pages, "页已采集"),
        cell(s.fail, "条待确认", s.fail ? "bad" : ""),
        cell(s.dup, "条疑似重复", s.dup ? "warn" : ""),
        cell(s.edited + s.manual, `条人工修改（改 ${s.edited} / 补 ${s.manual}）`, s.edited + s.manual ? "" : ""),
        cell(s.anomalies, "条采集异常", s.alarms ? "bad" : s.anomalies ? "warn" : "")
      );
    }

    function renderAlerts() {
      const pv = getState();
      alerts.innerHTML = "";
      const list = GD.preview.issues(pv);
      // 只把真正需要人看的放上来；正常采集不占地方
      for (const it of list.slice(0, 6)) {
        const box = el("div", "alert " + (it.level === "block" ? "block" : "warn"));
        box.append(el("span", "tag", it.level === "block" ? "无法核对" : "注意"));
        box.append(el("span", null, it.text));
        alerts.appendChild(box);
      }
      // 采集过程的异常单独列，让"页面说 137 条、只采到 120 条"这类信息不至于被埋掉
      const anomalies = (pv.anomalies || []).filter((a) => a.level !== "alarm");
      for (const a of anomalies.slice(0, 3)) {
        const box = el("div", "alert info");
        box.append(el("span", "tag", "采集"));
        box.append(el("span", null, a.text + (a.hits > 1 ? `（出现 ${a.hits} 次）` : "")));
        alerts.appendChild(box);
      }
      alerts.style.display = alerts.children.length ? "" : "none";
    }

    function renderTabs() {
      tabs.innerHTML = "";
      for (const f of FILTERS) {
        const b = el("button", "tab" + (filter === f.k ? " on" : ""));
        const n = countBy(f.k);
        b.append(document.createTextNode(f.label));
        if (n) b.append(el("span", "c", String(n)));
        b.addEventListener("click", () => {
          filter = f.k;
          limit = PAGE_SIZE;
          renderTabs();
          renderTable();
        });
        tabs.appendChild(b);
      }
    }

    // ---------- 表头 ----------
    /** 一行有几个格子：# + 数据列 +（来源/识别/置信度）+ 操作 */
    function colCount(names) {
      return names.length + 2 + (showMeta ? 3 : 0);
    }

    /** 列名就地编辑：Enter/失焦提交，Esc 取消 */
    function startRename(cell, nameEl, oldName) {
      if (cell.querySelector("input.rename")) return;
      const input = el("input", "rename");
      input.value = oldName;
      cell.replaceChild(input, nameEl);
      input.focus();
      input.select();
      let done = false;
      const commit = (ok) => {
        if (done) return;
        done = true;
        const v = String(input.value || "").trim();
        if (ok && v && v !== oldName && h.onRenameColumn) h.onRenameColumn(oldName, v);
        else renderTable();
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); commit(true); }
        else if (e.key === "Escape") { e.preventDefault(); commit(false); }
      });
      input.addEventListener("blur", () => commit(true));
      input.addEventListener("click", (e) => e.stopPropagation());
    }

    function renderHead(names) {
      thead.innerHTML = "";
      const tr = el("tr");
      const th0 = el("th", null, "#");
      th0.style.width = "38px";
      tr.appendChild(th0);
      for (const name of names) {
        const th = el("th");
        th.style.width = "150px";
        th.title = name;
        const cell = el("div", "hcell");
        const nameEl = el("span", "hn", name);
        // 改列名：卡片页的数字列常常只有图标没有文字，程序只能先叫「数值 1」。
        // 用户知道那是"浏览人数"，点一下表头改成台账里的叫法，配对就能对上。
        nameEl.title = "点一下可以改列名（比如把「数值 1」改成「浏览人数」）";
        nameEl.addEventListener("click", (e) => {
          e.stopPropagation();
          startRename(cell, nameEl, name);
        });
        cell.appendChild(nameEl);
        // 删列：一列读错了（表头取错、或者是从别的页面串过来的），
        // 用户自己就能把它去掉，不必等改代码
        const x = el("button", "colx", "×");
        x.title = `删掉「${name}」这一列（只影响这一列，其余列不动；重新采集也不会再加回来）`;
        x.addEventListener("click", (e) => {
          e.stopPropagation();
          if (h.onDropColumn) h.onDropColumn(name);
        });
        cell.appendChild(x);
        th.appendChild(cell);
        tr.appendChild(th);
      }
      if (showMeta) {
        const thSrc = el("th", null, "来源");
        thSrc.style.width = "76px";
        const thHow = el("th", null, "识别");
        thHow.style.width = "72px";
        const thConf = el("th", null, "置信度");
        thConf.style.width = "62px";
        tr.append(thSrc, thHow, thConf);
      }
      const thOp = el("th", null, "");
      thOp.style.width = showMeta ? "92px" : "108px";
      tr.appendChild(thOp);
      thead.appendChild(tr);
    }

    // ---------- 单元格 ----------
    function valueCell(rec, name) {
      const idx = (rec.fields || []).findIndex((f) => f.k === name);
      const td = el("td");
      if (idx < 0) {
        td.appendChild(el("span", "val empty", "未识别"));
        return td;
      }
      const f = rec.fields[idx];
      const v = String(f.v || "");
      const unseen = f.observed === false;
      const span = el("span", "val" + ((v && !unseen) ? "" : " empty") + (f.role === "key" ? " key" : "") + (f.edited ? " edited" : ""));
      span.textContent = unseen ? "未识别" : (v || "—");
      span.title = unseen
        ? "这一格没有可靠读取，核对时不会当作空值判错"
        : (f.edited && f.raw !== f.v ? `原识别值：${f.raw || "（空）"}` : v);
      td.appendChild(span);
      return td;
    }

    function opCell(rec) {
      const td = el("td");
      const ops = el("div", "ops");
      if (rec.deleted) {
        const b = el("button", "op", "撤销");
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          if (h.onRestore) h.onRestore(rec.rid);
        });
        ops.appendChild(b);
      } else {
        const del = el("button", "op del", "删除");
        del.addEventListener("click", (e) => {
          e.stopPropagation();
          if (h.onDelete) h.onDelete(rec.rid);
        });
        ops.appendChild(del);
      }
      td.appendChild(ops);
      return td;
    }

    function badgesOf(rec) {
      const list = [];
      if (rec.deleted) list.push(["del", "已删"]);
      else {
        if (GD.preview && GD.preview.isSuspect(rec)) list.push(["bad", "待确认"]);
        if (rec.dup) list.push(["dup", "重复"]);
        if (rec.state === "manual") list.push(["manual", "补录"]);
        else if (rec.pinned) list.push(["edit", "已改"]);
        // 视觉模型读出来的行永远带这个标：不是本地 DOM 抄的，
        // 数字有没有被它"顺手改好看"人得自己看一眼
        if (rec.origin && rec.origin.detector === "vision") list.push(["ai", "需复核"]);
      }
      if (!list.length) return null;
      const box = el("div", "badges");
      for (const [cls, label] of list) box.appendChild(el("span", "bd " + cls, label));
      return box;
    }

    // ---------- 展开的详情 ----------
    function detailRow(rec, colCount) {
      const tr = el("tr", "detail");
      const td = el("td");
      td.colSpan = colCount;
      const det = el("div", "det");

      const o = rec.origin || {};
      const conf = typeof rec.conf === "number" ? rec.conf : 1;
      const hint = el("div", "hint");
      const bits = [
        `来源：第 <b>${o.page || 1}</b> 页 · ${detectorName(o.detector)}${o.region ? ` · ${o.region}` : ""}`,
        `置信度 <b>${pct(conf)}</b>`,
      ];
      if (o.url) bits.push(`页面 <b>${o.url}</b>`);
      if (o.path) bits.push(`位置 <b>${o.path}</b>`);
      if (rec.dup) bits.push(`与另一条内容完全相同（rid ${rec.dup}）`);
      if (rec.seen > 1) bits.push(`这一条被重复读到 <b>${rec.seen}</b> 次`);
      hint.innerHTML = bits.join("　·　");

      const fields = el("div", "fields");
      (rec.fields || []).forEach((f, ci) => {
        const wrap = el("div", "fld");
        const lab = el("label");
        lab.append(document.createTextNode(f.k + (f.role === "key" ? "（对齐键）" : "")));
        if (f.edited && f.raw !== f.v) {
          lab.append(el("span", "was", `  原值：${f.raw || "（空）"}`));
        }
        const inp = document.createElement("input");
        inp.type = "text";
        inp.value = String(f.v || "");
        inp.dataset.ci = String(ci);
        if (f.edited) inp.classList.add("changed");
        inp.addEventListener("change", () => {
          if (!h.onEdit) return;
          const res = h.onEdit(rec.rid, ci, inp.value);
          if (res && res.ok === false) {
            toast(res.why || "保存失败");
            inp.value = String(f.v || "");
            return;
          }
          if (res && res.changed) {
            inp.classList.add("changed");
            // 只刷新这一行的显示，不整表重绘：重绘会把用户正在看的展开区关掉
            refreshRow(rec.rid);
            renderStats();
            renderAlerts();
            renderTabs();
            renderFooter();
          }
        });
        wrap.append(lab, inp);
        fields.appendChild(wrap);
      });

      const foot = el("div", "foot");
      const btnLocate = el("button", "ghost", "定位到页面");
      btnLocate.title = "在当前页面上把这条记录对应的行高亮出来（翻过页的可能已经不在）";
      btnLocate.addEventListener("click", () => {
        if (h.onLocate) h.onLocate(rec.rid);
      });
      const btnDel = el("button", "ghost danger", rec.deleted ? "撤销删除" : "删除这条");
      btnDel.addEventListener("click", () => {
        if (rec.deleted) {
          if (h.onRestore) h.onRestore(rec.rid);
        } else if (h.onDelete) h.onDelete(rec.rid);
      });
      const sp = el("div", "sp");
      foot.append(btnLocate, btnDel, sp);
      if (rec.auto) {
        const b = el("button", "ghost", "看自动识别的原值");
        b.title = (rec.auto.fields || []).map((f) => `${f.k}：${f.v || "（空）"}`).join("\n");
        b.addEventListener("click", () => {
          toast((rec.auto.fields || []).map((f) => `${f.k}：${f.v || "（空）"}`).join("；"));
        });
        foot.appendChild(b);
      }

      det.append(hint, fields, foot);
      td.appendChild(det);
      tr.appendChild(td);
      return tr;
    }

    // ---------- 行 ----------
    function buildRow(rec, i, names) {
      const tr = el("tr", "row " + rowTone(rec));
      tr.dataset.rid = rec.rid;
      if (rec.deleted) tr.classList.add("gone");
      if (expanded.has(rec.rid)) tr.classList.add("sel");

      const tdNum = el("td", "mk");
      tdNum.appendChild(el("div", "num", String(i + 1)));
      tr.appendChild(tdNum);

      for (const name of names) tr.appendChild(valueCell(rec, name));

      if (showMeta) {
        const tdSrc = el("td");
        const src = el("div", "src");
        if (rec.state === "manual") {
          src.innerHTML = `<b>手工</b>`;
        } else {
          const p = (rec.origin && rec.origin.page) || 1;
          src.innerHTML = `第 <b>${p}</b> 页`;
          src.title = `${(rec.origin && rec.origin.url) || ""}\n${(rec.origin && rec.origin.path) || ""}`;
        }
        tdSrc.appendChild(src);
        if (rec.dup) tdSrc.appendChild(el("div", "src", "内容重复"));
        tr.appendChild(tdSrc);

        const tdHow = el("td");
        const how = el("div", "src", detectorName(rec.origin && rec.origin.detector));
        how.title = (rec.origin && rec.origin.region) || "";
        tdHow.appendChild(how);
        const bd = badgesOf(rec);
        if (bd) tdHow.appendChild(bd);
        tr.appendChild(tdHow);

        const tdConf = el("td");
        const c = el("div", "conf " + confClass(rec.conf), pct(rec.conf));
        c.title = `这一条所在区域的识别把握：${pct(rec.conf)}`;
        tdConf.appendChild(c);
        tr.appendChild(tdConf);
      }

      // 关掉「识别信息」时，把「待确认 / 重复 / 补录」这些标记挪到操作列上——
      // 它们不是页面数据，但必须一直看得见，否则用户不知道哪几条要人看一眼
      const tdOp = opCell(rec);
      if (!showMeta) {
        const bd = badgesOf(rec);
        if (bd) {
          bd.classList.add("inop");
          tdOp.insertBefore(bd, tdOp.firstChild);
        }
      }
      tr.appendChild(tdOp);

      tr.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        if (expanded.has(rec.rid)) expanded.delete(rec.rid);
        else expanded.add(rec.rid);
        renderTable();
      });

      return tr;
    }

    function detailRowFor(rec, names) {
      return detailRow(rec, colCount(names));
    }

    // ---------- 表格 ----------
    function renderTable() {
      const pv = getState();
      const names = GD.preview.fieldNames(pv);
      renderHead(names);

      const rows = visibleRows();
      tbody.innerHTML = "";

      if (!rows.length) {
        const tr = el("tr");
        const td = el("td");
        td.colSpan = colCount(names);
        const empty = el("div", "empty");
        if (!pv || !pv.records.length) {
          empty.innerHTML = "还没有采集到记录。<br>关掉预览，在页面上点「采集本页」，或翻页让工具自动接着采。";
        } else if (keyword) {
          empty.textContent = `没有包含「${keyword}」的记录`;
        } else {
          empty.textContent = filter === "all" ? "没有记录" : "这个分类下暂时没有记录";
        }
        td.appendChild(empty);
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
      }

      const shown = rows.slice(0, limit);
      shown.forEach((rec, i) => {
        tbody.appendChild(buildRow(rec, i, names));
        if (expanded.has(rec.rid)) tbody.appendChild(detailRowFor(rec, names));
      });

      if (rows.length > shown.length) {
        const tr = el("tr");
        const td = el("td");
        td.colSpan = names.length + 5;
        const more = el("div", "more");
        const b = el("button", null, `还有 ${rows.length - shown.length} 条，继续显示`);
        b.addEventListener("click", () => {
          limit += PAGE_SIZE;
          renderTable();
        });
        more.appendChild(b);
        td.appendChild(more);
        tr.appendChild(td);
        tbody.appendChild(tr);
      }
    }

    /** 改完一个字段只刷新对应那一行，避免整表重绘把展开状态和滚动位置弄丢 */
    function refreshRow(rid) {
      const pv = getState();
      const rec = GD.preview.find(pv, rid);
      if (!rec) return;
      const points = tbody.querySelectorAll(`tr.row[data-rid="${rid}"]`);
      if (!points.length) return;
      const names = GD.preview.fieldNames(pv);
      const idx = visibleRows().findIndex((r) => r.rid === rid);
      for (const old of points) {
        const next = buildRow(rec, idx < 0 ? 0 : idx, names);
        old.replaceWith(next);
      }
    }

    // ---------- 底部 ----------
    function renderFooter() {
      const pv = getState();
      const s = GD.preview.stats(pv);
      const issues = GD.preview.issues(pv);
      const block = issues.find((i) => i.level === "block");
      const warns = issues.filter((i) => i.level === "warn");

      if (block) {
        btnGo.disabled = true;
        btnGo.textContent = "确认采集并进入核对";
        btnGo.classList.remove("warn");
        note.textContent = block.text;
        note.classList.add("bad");
        return;
      }

      btnGo.disabled = false;
      note.classList.remove("bad");
      if (warns.length) {
        btnGo.classList.add("warn");
        btnGo.textContent = `仍有 ${warns.length} 项要留意，仍然进入核对`;
        note.textContent = "这些不影响核对，但结论里可能出现对应的假差异。";
      } else {
        btnGo.classList.remove("warn");
        btnGo.textContent = "确认采集并进入核对";
        note.textContent = `将用这 ${s.active} 条（${s.pages} 页）去比对台账。确认后进入核对，返回可以再改。`;
      }
    }

    // ---------- 补录 ----------
    function renderAddBox() {
      const pv = getState();
      const names = GD.preview.fieldNames(pv);
      const useNames = names.length ? names : ["工单编号", "事项", "状态"];
      addBox.innerHTML = "";
      const t = el("div", "t", "补一条漏掉的记录");
      t.appendChild(el("span", "tip", "第一格是对齐键（工单号），必须填"));
      const fields = el("div", "fields");
      useNames.forEach((name, i) => {
        const w = el("div", "fld");
        const lab = el("label", null, name + (i === 0 ? "（对齐键）" : ""));
        const inp = document.createElement("input");
        inp.type = "text";
        inp.dataset.name = name;
        inp.placeholder = i === 0 ? "必填" : "";
        w.append(lab, inp);
        fields.appendChild(w);
      });
      const foot = el("div", "foot");
      const btnOk = el("button", "ghost", "加入");
      const btnCancel = el("button", "ghost", "取消");
      const sp = el("div", "sp");
      foot.append(btnOk, btnCancel, sp);

      btnCancel.addEventListener("click", () => {
        addBox.classList.remove("open");
      });
      btnOk.addEventListener("click", () => {
        const list = Array.from(fields.querySelectorAll("input")).map((inp, i) => ({
          k: inp.dataset.name,
          v: inp.value,
        }));
        if (!h.onAdd) return;
        const res = h.onAdd({ fields: list, keyCi: 0 });
        if (!res || res.ok === false) {
          toast((res && res.why) || "补录失败");
          return;
        }
        addBox.classList.remove("open");
        filter = "all";
        keyword = "";
        search.value = "";
        limit = PAGE_SIZE;
        renderAll();
        // 补的那条在最后，滚到底让用户看到它确实进去了
        scroll.scrollTop = scroll.scrollHeight;
        toast("已加入 1 条，记得核对内容");
      });

      addBox.append(t, fields, foot);
    }

    function renderAll() {
      renderStats();
      renderAlerts();
      renderTabs();
      renderTable();
      renderFooter();
      const pv = getState();
      const s = GD.preview.stats(pv);
      const when = pv && pv.startedAt ? new Date(pv.startedAt) : null;
      const clock = when
        ? `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`
        : "";
      sub.textContent = pv
        ? `共 ${s.active} 条 · 已采 ${s.pages} 页${clock ? ` · ${clock} 开始采集` : ""}${s.confirmed ? " · 已确认" : ""}`
        : "";
      box.classList.toggle("open", open);
      mask.classList.toggle("open", open);
      // 上次拖到过右边、这次窗口变小了：拉回可视区，别让浮层露半个在外面
      if (open && box.style.left) {
        const w = box.offsetWidth || 0;
        const h = box.offsetHeight || 0;
        const maxL = Math.max(0, (global.innerWidth || 0) - w);
        const maxT = Math.max(0, (global.innerHeight || 0) - h);
        const l = Math.min(maxL, Math.max(0, parseFloat(box.style.left) || 0));
        const t = Math.min(maxT, Math.max(0, parseFloat(box.style.top) || 0));
        box.style.left = l + "px";
        box.style.top = t + "px";
      }
    }

    // ---------- 事件 ----------
    btnX.addEventListener("click", () => api.close());
    mask.addEventListener("click", () => api.close());
    btnGo.addEventListener("click", () => {
      if (h.onConfirm) h.onConfirm();
    });
    btnRecollect.addEventListener("click", () => {
      if (h.onRecollect) h.onRecollect();
    });
    btnAdd.addEventListener("click", () => {
      if (addBox.classList.contains("open")) {
        addBox.classList.remove("open");
        return;
      }
      renderAddBox();
      addBox.classList.add("open");
      const first = addBox.querySelector("input");
      if (first) first.focus();
    });
    search.addEventListener("input", () => {
      keyword = search.value.trim();
      limit = PAGE_SIZE;
      renderTable();
    });
    document.addEventListener("keydown", (e) => {
      if (!open) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        api.close();
      }
    }, true);

    const api = {
      host,

      mount() {
        if (!host.isConnected) document.documentElement.appendChild(host);
      },

      open() {
        api.mount();
        // 只有真正打开时才进 top layer。一直占着的话，它会在页面上方
        // 留一层看不见的 popover，把用户对面板的点击吞掉——开预览前
        // 用户还要点「选择台账」这些按钮，不能被自己挡住。
        raiseToTop();
        open = true;
        limit = PAGE_SIZE;
        renderAll();
        renderAddBox();
        addBox.classList.remove("open");
      },

      close() {
        open = false;
        box.classList.remove("open");
        mask.classList.remove("open");
        // 收起时把 popover 关掉：留着会让页面上的点击落进一个不可见的层
        try {
          if (pop.matches(":popover-open")) pop.hidePopover();
        } catch (_) {
          /* 忽略 */
        }
        if (h.onClose) h.onClose();
      },

      isOpen: () => open,

      /** 状态变了之后重画。轻量调用：只刷表格与计数，不动输入框焦点 */
      refresh() {
        if (!open) return;
        renderAll();
      },

      toast,
    };

    api.mount();
    return api;
  }

  GD.previewUI = { create, DETECTOR_NAMES };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.previewUI;
})(typeof globalThis !== "undefined" ? globalThis : this);
