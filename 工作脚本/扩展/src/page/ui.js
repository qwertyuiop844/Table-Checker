/**
 * ui.js —— 页面内的悬浮球与核对面板
 *
 * 用 Shadow DOM 把面板和页面样式彻底隔开：政务系统的 CSS 千奇百怪，
 * 不隔离的话按钮会被改造成各种奇怪的样子，反过来也可能污染原页面。
 *
 * 宿主 div 铺满视口但 pointer-events:none，只有面板和球接收点击，
 * 所以面板出现时用户依然能正常操作下面的系统页面（该翻页翻页）。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }

    /*
     * 顶层面：带 popover 的元素会被浏览器放进 top layer，
     * 网页里表头/侧边栏就算把 z-index 写到 2147483647 也压不到我们上面。
     * 只要把 UA 给 popover 的默认样式（居中、边框、内边距、底色）逐条清掉，
     * 它就是一个全屏透明、不拦点击的容器。
     */
    .pop {
      position: fixed; inset: 0; margin: 0; padding: 0; border: 0;
      width: auto; height: auto; min-width: 0; min-height: 0;
      max-width: none; max-height: none;
      background: transparent; overflow: visible; color: inherit;
      pointer-events: none;
    }

    .host {
      position: fixed; inset: 0; pointer-events: none;
      z-index: 2147483600;
      font: 13px/1.6 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
      color: #1f2329;
      --brand: #1a5fb4;
      --brand-weak: #e8f3ff;
      --line: #e5e6eb;
      --weak: #f7f8fa;
      --muted: #646a73;
      --faint: #8a9099;
      --danger: #b3352f;
      --warn: #b35c00;
      --ok: #1a7f43;
    }

    /* ---------------- 悬浮球 ---------------- */
    .ball {
      position: fixed; right: 22px; bottom: 22px;
      width: 54px; height: 54px; border-radius: 50%;
      background: var(--brand); color: #fff;
      display: grid; place-items: center;
      box-shadow: 0 4px 14px rgba(26,95,180,.36);
      cursor: pointer; pointer-events: auto;
      user-select: none; transition: transform .12s ease;
    }
    .ball:hover { transform: scale(1.06); }
    .ball .mark { font-size: 15px; font-weight: 600; letter-spacing: .5px; }
    .ball .badge {
      position: absolute; top: -3px; right: -3px; min-width: 19px; height: 19px;
      padding: 0 5px; border-radius: 10px; background: #d14343; color: #fff;
      font-size: 11px; line-height: 19px; text-align: center; font-weight: 600;
      border: 2px solid #fff; display: none;
    }
    .ball.has-badge .badge { display: block; }
    .ball.busy { background: #5c86c4; cursor: progress; }
    .ball.busy .mark::after { content: "…"; }

    /* ---------------- 面板 ---------------- */
    .panel {
      position: fixed; top: 14px; right: 14px;
      width: 424px;
      /* 底下留出一截空白：右下角通常是系统的「下一页 / 保存」按钮，
         面板一旦贴到屏底就会把它们压住，用户点不到也就翻不了页。
         同时最多只占视口 70%，内容多了在面板内部滚动。 */
      max-height: min(720px, 70vh);
      background: #fff; border: 1px solid var(--line); border-radius: 12px;
      box-shadow: 0 10px 40px rgba(0,0,0,.16);
      display: none; flex-direction: column; overflow: hidden;
      pointer-events: auto;
    }
    .panel.open { display: flex; }
    /* 高度跟着内容走，不再强行占满一屏；收起后只剩标题栏，把下面的按钮让出来 */
    .panel.collapsed { width: 236px; }
    .panel.collapsed .body, .panel.collapsed .ft { display: none; }

    .hd {
      display: flex; align-items: center; gap: 8px;
      padding: 12px 12px 12px 14px; border-bottom: 1px solid var(--line);
      background: #fff; cursor: move; user-select: none;
    }
    .hd .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--brand); flex: none; }
    .hd h2 { margin: 0; font-size: 14px; font-weight: 600; flex: none; }
    .hd .ver { font-size: 11px; color: var(--faint); flex: none; }
    .hd .btn {
      width: 26px; height: 26px; border: 0; border-radius: 6px; flex: none;
      background: transparent; color: var(--muted); font-size: 15px; line-height: 1;
      cursor: pointer;
    }
    .hd .btn:hover { background: var(--weak); }
    .hd .btn.min { margin-left: auto; }
    .hd .btn.x { font-size: 17px; }

    .body { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 12px 14px 4px; }
    .body::-webkit-scrollbar { width: 8px; }
    .body::-webkit-scrollbar-thumb { background: #d5d8dd; border-radius: 4px; }
    .body::-webkit-scrollbar-track { background: transparent; }

    /* 台账行 */
    .row {
      display: flex; align-items: center; gap: 8px;
      padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px;
      background: var(--weak); margin-bottom: 8px;
    }
    .row .k { color: var(--faint); font-size: 12px; flex: none; }
    .row .v {
      flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
      white-space: nowrap; font-size: 12.5px;
    }
    .row .v.empty { color: var(--faint); }
    .row .v.warn { color: #b26a00; }
    .row .v.alarm { color: var(--danger, #d93026); font-weight: 600; }
    .mini-btn {
      flex: none; height: 26px; padding: 0 10px; border-radius: 6px;
      border: 1px solid #c9cdd4; background: #fff; color: #1f2329;
      font-size: 12px; cursor: pointer;
    }
    .mini-btn:hover { border-color: var(--brand); color: var(--brand); }
    .mini-btn.off { color: var(--faint); border-style: dashed; }

    /* 会话条（翻页累积） */
    .session {
      display: none; align-items: center; gap: 8px;
      padding: 8px 10px; border-radius: 8px; margin-bottom: 8px;
      background: var(--brand-weak); border: 1px solid #cfe2fb;
      color: #14508c; font-size: 12.5px;
    }
    .session.show { display: flex; }
    .session .txt { flex: 1; min-width: 0; }
    .session.done { background: #eef7f0; border-color: #cfe8d6; color: #1a7f43; }

    /* 主按钮 */
    .primary {
      width: 100%; height: 38px; border: 0; border-radius: 8px;
      background: var(--brand); color: #fff; font-size: 13.5px; font-weight: 500;
      cursor: pointer; margin-bottom: 10px;
    }
    .primary:hover { background: #17539e; }
    .primary:disabled { background: #b9c6d6; cursor: not-allowed; }

    /* AI 质量诊断卡 */
    .ai-box {
      border: 1px solid #d8e2ef; border-radius: 10px; padding: 10px 11px;
      margin-bottom: 10px; background: linear-gradient(135deg, #f7faff 0%, #eef5ff 100%);
    }
    .ai-box.high { border-color: #cbe4d5; background: linear-gradient(135deg, #f7fcf8 0%, #eef8f1 100%); }
    .ai-box.medium { border-color: #ead9b7; background: linear-gradient(135deg, #fffdf7 0%, #fff7e8 100%); }
    .ai-box.low { border-color: #edc7c7; background: linear-gradient(135deg, #fff9f9 0%, #fdeeee 100%); }
    .ai-top { display: flex; align-items: center; gap: 9px; }
    .ai-score { flex: none; width: 46px; height: 46px; border-radius: 50%; display: grid; place-items: center;
      background: #1a5fb4; color: #fff; font-size: 17px; font-weight: 700; box-shadow: 0 3px 10px rgba(26,95,180,.2); }
    .ai-box.high .ai-score { background: #1f8a4c; }
    .ai-box.medium .ai-score { background: #b7791f; }
    .ai-box.low .ai-score { background: #b3352f; }
    .ai-copy { min-width: 0; flex: 1; }
    .ai-copy .t { font-size: 12.5px; font-weight: 600; color: #1f2329; }
    .ai-copy .s { font-size: 11.5px; color: #646a73; margin-top: 2px; line-height: 1.45; }
    .ai-reasons { margin-top: 8px; display: grid; gap: 4px; }
    .ai-reason { font-size: 11.5px; line-height: 1.45; color: #4a5260; padding-left: 10px; position: relative; }
    .ai-reason::before { content: "•"; position: absolute; left: 0; color: #8a9099; }
    .ai-reason b { color: #1f2329; }
    .ai-actions { margin-top: 7px; border-top: 1px dashed rgba(100,106,115,.25); padding-top: 7px; display: grid; gap: 3px; }
    .ai-actions .a { font-size: 11.5px; color: #14508c; line-height: 1.45; }
    .ai-foot { margin-top: 7px; display: flex; align-items: center; gap: 6px; }
    .ai-foot .note { flex: 1; font-size: 10.5px; color: #8a9099; }
    .ai-foot button { height: 24px; padding: 0 8px; font-size: 11px; }

    /* 结果 */
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
    .chip {
      font-size: 11.5px; padding: 2px 9px; border-radius: 10px;
      background: var(--weak); color: var(--muted);
    }
    .chip.miss { background: #fdeced; color: #b3352f; }
    .chip.del  { background: #fff3e6; color: #b35c00; }
    .chip.mark { background: #e8f3ff; color: #14508c; }
    .chip.doubt{ background: #f2f3f5; color: #5c6370; }

    .group-title {
      font-size: 11.5px; color: var(--faint); margin: 10px 0 6px;
      letter-spacing: .3px;
    }
    .card {
      border: 1px solid var(--line); border-left: 3px solid #d0d3d6;
      border-radius: 8px; padding: 9px 10px; margin-bottom: 8px;
      background: #fff; cursor: pointer;
    }
    .card:hover { background: #fbfcfe; border-color: #c9d7ea; }
    .card.miss { border-left-color: #d14343; }
    .card.del  { border-left-color: #e08a2e; }
    .card.mark { border-left-color: #1a5fb4; }
    .card.doubt{ border-left-color: #b4b2a9; opacity: .92; }
    .card .top { display: flex; align-items: center; gap: 6px; margin-bottom: 3px; }
    .card .tag {
      font-size: 11px; padding: 1px 7px; border-radius: 4px; flex: none;
      background: var(--weak); color: var(--muted);
    }
    .card.miss .tag { background: #fdeced; color: #b3352f; }
    .card.del .tag  { background: #fff3e6; color: #b35c00; }
    .card.mark .tag { background: #e8f3ff; color: #14508c; }
    .card .oid {
      font-family: Consolas, "Courier New", monospace; font-size: 12px;
      color: #1f2329; font-weight: 600;
    }
    .card .msg { font-size: 12.5px; color: #1f2329; word-break: break-word; }
    .card .sug { font-size: 11.5px; color: var(--muted); margin-top: 3px; word-break: break-word; }

    .empty {
      text-align: center; color: var(--faint); font-size: 12.5px;
      padding: 26px 10px; line-height: 2;
    }
    .empty .big { font-size: 22px; color: #b9d3f0; display: block; margin-bottom: 6px; }

    .warnbox {
      background: #fff8e6; border: 1px solid #f5e0b0; color: #8a5a00;
      border-radius: 8px; padding: 7px 9px; font-size: 11.5px; margin-bottom: 8px;
      line-height: 1.7;
    }

    /* 底部 */
    .ft {
      border-top: 1px solid var(--line); padding: 9px 14px;
      display: flex; align-items: center; gap: 8px; background: #fff;
    }
    .ft .sum { flex: 1; min-width: 0; font-size: 12px; color: var(--muted); }
    .ft .sum.ok { color: var(--ok); }
    .ft button {
      height: 30px; padding: 0 12px; border-radius: 6px; font-size: 12px;
      border: 1px solid #c9cdd4; background: #fff; color: #1f2329; cursor: pointer;
      flex: none;
    }
    .ft button:hover:not(:disabled) { border-color: var(--brand); color: var(--brand); }
    .ft button:disabled { opacity: .45; cursor: not-allowed; }

    .toast {
      position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%) translateY(8px);
      background: rgba(31,35,41,.9); color: #fff; font-size: 12.5px;
      padding: 8px 16px; border-radius: 20px; opacity: 0;
      transition: opacity .18s ease, transform .18s ease; pointer-events: none;
      white-space: nowrap; max-width: 80vw; overflow: hidden; text-overflow: ellipsis;
    }
    .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

    /* ---------------- 手动调列 ---------------- */
    /* 自动配对是猜的，猜错必须有条"人说了算"的路。
       这块只在用户点「调整」时展开，平时不占地方。 */
    .pairbox {
      display: none; border: 1px solid var(--line); border-radius: 8px;
      padding: 8px; margin: -2px 0 8px; background: #fff;
    }
    .pairbox.open { display: block; }
    .pairbox .ph {
      display: flex; align-items: center; gap: 6px; margin-bottom: 6px;
      font-size: 12px; color: var(--muted);
    }
    .pairbox .ph .t { flex: 1; min-width: 0; }
    .pairbox .plist { max-height: 210px; overflow-y: auto; overflow-x: hidden; }
    .pairbox .plist::-webkit-scrollbar { width: 6px; }
    .pairbox .plist::-webkit-scrollbar-thumb { background: #d5d8dd; border-radius: 3px; }
    .pairbox .pr { display: flex; align-items: center; gap: 5px; margin-bottom: 5px; }
    .pairbox select {
      flex: 1; min-width: 0; height: 26px; padding: 0 4px;
      font-size: 12px; border: 1px solid #c9cdd4; border-radius: 6px;
      background: #fff; color: #1f2329;
    }
    .pairbox select:hover { border-color: var(--brand); }
    .pairbox .rm {
      flex: none; width: 22px; height: 26px; border: 0; background: transparent;
      color: var(--faint); font-size: 14px; line-height: 1; cursor: pointer;
    }
    .pairbox .rm:hover { color: var(--danger); }
    .pairbox .pf { display: flex; gap: 8px; margin-top: 2px; }
    .pairbox .note { font-size: 11.5px; color: var(--faint); line-height: 1.5; margin-top: 4px; }
    .pairbox .none { font-size: 12px; color: var(--faint); padding: 2px 0 4px; }
  `;

  const EMPTY_GUIDE = `
    <div class="empty">
      <span class="big">○</span>
      还没有核对结果<br>
      ① 选择你的台账 Excel<br>
      ② 点「识别并核对」<br>
      ③ 系统有下一页就翻页，工具会自动接着记<br>
      ④ 翻完点「都翻完了」出最终结论
    </div>`;

  const KIND_CLASS = {
    missing_in_ledger: "miss",
    missing_in_system: "del",
    field_mismatch: "mark",
    ambiguous: "doubt",
  };
  const KIND_LABEL = {
    missing_in_ledger: "漏录",
    missing_in_system: "忘删",
    field_mismatch: "忘标注",
    ambiguous: "存疑",
  };

  /** 低于这个置信度放进「疑似」区，不混进主列表 */
  const CONFIDENT_MIN = 0.7;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function create(handlers) {
    const h = handlers || {};

    const host = el("div", "host");
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = CSS;
    shadow.appendChild(style);

    // ---------- 悬浮球 ----------
    const ball = el("div", "ball");
    ball.title = "表格核对助手：点一下展开/收起面板";
    const mark = el("div", "mark", "核对");
    const badge = el("div", "badge", "0");
    ball.append(mark, badge);

    // ---------- 面板 ----------
    const panel = el("div", "panel");

    const hd = el("div", "hd");
    hd.title = "按住这里可以拖动面板";
    const btnMin = el("button", "btn min", "—");
    btnMin.title = "收起成一条（不挡系统按钮）";
    const btnClose = el("button", "btn x", "×");
    btnClose.title = "关闭（不再读取页面）";
    hd.append(el("div", "dot"), el("h2", null, "表格核对助手"), el("div", "ver", "v0.6.0"), btnMin, btnClose);

    const body = el("div", "body");

    // 台账行
    const rowLedger = el("div", "row");
    const lblLedger = el("div", "v empty", "未选择台账");
    const btnPick = el("button", "mini-btn", "选择台账");
    rowLedger.append(el("div", "k", "台账"), lblLedger, btnPick);

    // 当前页行
    const rowPage = el("div", "row");
    const lblPage = el("div", "v empty", "尚未识别");
    const btnRescan = el("button", "mini-btn", "重新识别");
    const btnReset = el("button", "mini-btn", "清空");
    btnReset.title = "清空本轮已识别记录，换筛选或换表时用";
    rowPage.append(el("div", "k", "本页"), lblPage, btnReset, btnRescan);

    // 采集行：这一屏是谁读出来的、有没有漏、自动识别还开着没有
    const rowScan = el("div", "row");
    const lblScan = el("div", "v empty", "待识别");
    const btnStop = el("button", "mini-btn", "停止");
    btnStop.title = "停止自动识别：页面再变也不会自动重扫，点「重新识别」可继续";
    rowScan.append(el("div", "k", "采集"), lblScan, btnStop);

    // 比对列行：告诉用户"这次到底比了哪几列"，配错了能看出
    const rowCmp = el("div", "row");
    const lblCmp = el("div", "v empty", "待识别");
    const btnMap = el("button", "mini-btn", "调整");
    btnMap.title = "自动配错列时可以在这里自己改";
    rowCmp.append(el("div", "k", "比对"), lblCmp, btnMap);

    // 手动调列：列出「页面列 ↔ 台账列」，两边都能改，改完立刻重算
    const pairBox = el("div", "pairbox");
    const pairHead = el("div", "ph");
    const pairTitle = el("div", "t", "自己指定比哪些列");
    const btnPairAuto = el("button", "mini-btn", "恢复自动");
    pairHead.append(pairTitle, btnPairAuto);
    const pairList = el("div", "plist");
    const pairFoot = el("div", "pf");
    const btnAdd = el("button", "mini-btn", "+ 加一列");
    pairFoot.appendChild(btnAdd);
    const pairNote = el("div", "note", "");
    pairBox.append(pairHead, pairList, pairFoot, pairNote);

    // 会话条
    const session = el("div", "session");
    const lblSession = el("div", "txt", "");
    const btnFinalize = el("button", "mini-btn", "都翻完了");
    session.append(lblSession, btnFinalize);

    // 主按钮
    const btnRun = el("button", "primary", "识别并核对");

    // 结果区
    const results = el("div", "results");
    results.innerHTML = EMPTY_GUIDE;

    body.append(rowLedger, rowPage, rowScan, rowCmp, pairBox, session, btnRun, results);

    // 底部
    const ft = el("div", "ft");
    const lblSum = el("div", "sum", "等待核对");
    const btnExport = el("button", null, "导出报告");
    btnExport.disabled = true;
    ft.append(lblSum, btnExport);

    panel.append(hd, body, ft);
    const toastEl = el("div", "toast");

    // 球、面板、提示都塞进 popover 容器里 —— 它们必须一起待在顶层，
    // 否则会出现"面板在上面、提示被网页盖住"这种半吊子状态。
    const pop = el("div", "pop");
    pop.setAttribute("popover", "manual");
    shadow.append(pop);
    pop.append(ball, panel, toastEl);

    /**
     * 把面板送进浏览器顶层（top layer）。
     *
     * 之前只靠 z-index: 2147483600 压不住页面：后台系统的 sticky 表头、
     * 固定侧边栏动不动就写 2147483647，而且它们是后渲染的，永远在上面。
     * 进了 top layer 就跟页面不在一个层叠体系里，谁都压不住。
     *
     * 老浏览器（不支持 popover）直接用不了，退回去靠 z-index，功能不受影响。
     */
    function raiseToTop() {
      if (typeof pop.showPopover !== "function") {
        // 老浏览器没有 popover，直接当普通容器用，靠上面 .host 的 z-index 兜着
        pop.removeAttribute("popover");
        return;
      }
      try {
        if (pop.matches(":popover-open")) return;
        // 打开 top layer 时浏览器会把焦点搬进面板，用户正在网页上填表就被打断了，
        // 所以记下原来的焦点，开完立刻还回去。
        const before = document.activeElement;
        pop.showPopover();
        if (!pop.matches(":popover-open")) {
          // 没进顶层就别硬撑：popover 没打开时是按 display:none 渲染的，
          // 留着会变成一个永远看不见的面板 —— 这是我们最不能接受的结果。
          pop.removeAttribute("popover");
          return;
        }
        if (before && before !== document.body && typeof before.focus === "function") {
          before.focus({ preventScroll: true });
        }
      } catch (_) {
        // 还没挂到文档上，或页面把 DOM 抢走了 —— 先退化成普通容器，保证面板能显示
        pop.removeAttribute("popover");
      }
    }

    // ---------- 事件 ----------
    let open = false;
    let collapsed = false;
    let toastTimer = null;

    function setOpen(v) {
      open = v;
      panel.classList.toggle("open", v);
      // 展开时球挪到面板左侧，避免被盖住
      ball.style.display = v ? "none" : "grid";
      if (v) setTimeout(keepInView, 0);
    }

    /**
     * 保证面板整体在视口内。
     * 面板高度是随内容变的，内容一多就可能顶出屏幕下半截，
     * 用户会以为按钮没了，所以每次渲染/拖动/改窗口大小都校一次。
     */
    function keepInView() {
      if (!open) return;
      const r = panel.getBoundingClientRect();
      if (!r.width) return;
      const m = 8;
      let left = r.left;
      let top = r.top;
      if (left + r.width > window.innerWidth - m) left = window.innerWidth - m - r.width;
      if (top + r.height > window.innerHeight - m) top = window.innerHeight - m - r.height;
      if (left < m) left = m;
      if (top < m) top = m;
      if (Math.abs(left - r.left) > 0.5 || Math.abs(top - r.top) > 0.5) {
        panel.style.right = "auto";
        panel.style.left = Math.round(left) + "px";
        panel.style.top = Math.round(top) + "px";
      }
    }

    function currentPos(node) {
      const r = node.getBoundingClientRect();
      return { left: Math.round(r.left), top: Math.round(r.top) };
    }

    function setCollapsed(v) {
      collapsed = Boolean(v);
      panel.classList.toggle("collapsed", collapsed);
      btnMin.textContent = collapsed ? "＋" : "—";
      btnMin.title = collapsed ? "展开面板" : "收起成一条（不挡系统按钮）";
      setTimeout(keepInView, 0);
    }

    // ---------- 拖动面板（拖标题栏） ----------
    let pdrag = null;

    hd.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.target.closest("button")) return;
      const r = panel.getBoundingClientRect();
      pdrag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      panel.style.right = "auto";
      panel.style.left = r.left + "px";
      panel.style.top = r.top + "px";
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!pdrag) return;
      const w = panel.offsetWidth;
      // 左右各留 88px 在屏内，免得拖出去再也抓不到
      const left = Math.min(Math.max(e.clientX - pdrag.dx, 88 - w), window.innerWidth - 88);
      const top = Math.min(Math.max(e.clientY - pdrag.dy, 4), window.innerHeight - 40);
      panel.style.left = left + "px";
      panel.style.top = top + "px";
    });

    window.addEventListener("mouseup", () => {
      if (!pdrag) return;
      pdrag = null;
      keepInView();
      if (h.onMoved) h.onMoved(currentPos(panel));
    });

    window.addEventListener("resize", () => setTimeout(keepInView, 0));

    // ---------- 拖动悬浮球（拖完才记位置，没拖就算点击） ----------
    let bdrag = null;
    let bmoved = false;

    ball.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const r = ball.getBoundingClientRect();
      bdrag = { dx: e.clientX - r.left, dy: e.clientY - r.top, sx: e.clientX, sy: e.clientY };
      bmoved = false;
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!bdrag) return;
      if (!bmoved) {
        if (Math.abs(e.clientX - bdrag.sx) < 4 && Math.abs(e.clientY - bdrag.sy) < 4) return;
        bmoved = true;
      }
      const s = ball.getBoundingClientRect();
      const left = Math.min(Math.max(e.clientX - bdrag.dx, 0), window.innerWidth - s.width);
      const top = Math.min(Math.max(e.clientY - bdrag.dy, 0), window.innerHeight - s.height);
      ball.style.right = "auto";
      ball.style.bottom = "auto";
      ball.style.left = left + "px";
      ball.style.top = top + "px";
    });

    window.addEventListener("mouseup", () => {
      if (!bdrag) return;
      bdrag = null;
      if (bmoved && h.onBallMoved) h.onBallMoved(currentPos(ball));
    });

    ball.addEventListener("click", () => {
      // 刚拖过球，这一次不算“点开面板”
      if (bmoved) {
        bmoved = false;
        return;
      }
      setOpen(!open);
    });
    btnMin.addEventListener("click", () => setCollapsed(!collapsed));
    btnClose.addEventListener("click", () => {
      setOpen(false);
      if (h.onClose) h.onClose();
    });
    btnPick.addEventListener("click", () => h.onPickLedger && h.onPickLedger());
    btnRescan.addEventListener("click", () => h.onRescan && h.onRescan());
    btnReset.addEventListener("click", () => h.onReset && h.onReset());
    btnRun.addEventListener("click", () => h.onRun && h.onRun());
    btnFinalize.addEventListener("click", () => h.onFinalize && h.onFinalize());
    btnStop.addEventListener("click", () => h.onStop && h.onStop());
    btnExport.addEventListener("click", () => h.onExport && h.onExport());

    // ---------- 手动调列 ----------
    // 自动配对再准也有错的时候（金额配到单价上、2025 配到 2024），
    // 这一块是兜底：用户自己点两下改对，不用等下一版。
    const pairData = { sysCols: [], ledCols: [], pairs: [] };

    function fillOptions(sel, cols, selected, placeholder) {
      sel.innerHTML = "";
      const none = document.createElement("option");
      none.value = "";
      none.textContent = placeholder;
      sel.appendChild(none);
      for (const c of cols) {
        const o = document.createElement("option");
        o.value = String(c.ci);
        o.textContent = c.name || `第${c.ci + 1}列`;
        sel.appendChild(o);
      }
      sel.value = selected == null || selected < 0 ? "" : String(selected);
    }

    function pairRows() {
      return Array.from(pairList.children).filter((n) => n.classList && n.classList.contains("pr"));
    }

    /** 把界面上选的列读出来；有没选完的行就返回 null（这时候不该触发重算） */
    function readPairRows() {
      const out = [];
      for (const row of pairRows()) {
        const sels = row.querySelectorAll("select");
        const sv = sels[0] ? sels[0].value : "";
        const lv = sels[1] ? sels[1].value : "";
        if (sv === "" || lv === "") return null;
        const sysCi = Number(sv);
        const ledCi = Number(lv);
        // 没动过的行沿用原来的配对理由（"表头相同""同义列名"…），
        // 只有真的换过列的才写"手动指定"——否则改一列会让整张表看起来全是手动的
        const o = row._orig;
        const how = o && o.sysCi === sysCi && o.ledCi === ledCi ? o.how : "手动指定";
        out.push({ sysCi, ledCi, how });
      }
      return out;
    }

    function emitPairs() {
      const pairs = readPairRows();
      if (pairs && h.onPairsChange) h.onPairsChange(pairs);
    }

    function makePairRow(pair) {
      const row = el("div", "pr");
      // 记住这一行原本是什么配对，用来判断用户到底改没改
      row._orig = pair ? { sysCi: pair.sysCi, ledCi: pair.ledCi, how: pair.how } : null;
      const sSel = document.createElement("select");
      const lSel = document.createElement("select");
      fillOptions(sSel, pairData.sysCols, pair && pair.sysCi, "页面列…");
      fillOptions(lSel, pairData.ledCols, pair && pair.ledCi, "台账列…");
      sSel.title = "页面上的列";
      lSel.title = "台账里的列";
      sSel.addEventListener("change", emitPairs);
      lSel.addEventListener("change", emitPairs);

      const rm = el("button", "rm", "×");
      rm.title = "这一列不比了";
      rm.addEventListener("click", () => {
        row.remove();
        emitPairs();
      });

      row.append(sSel, lSel, rm);
      return row;
    }

    function renderPairRows() {
      pairList.innerHTML = "";
      for (const p of pairData.pairs) pairList.appendChild(makePairRow(p));
      if (!pairData.pairs.length) {
        pairList.appendChild(el("div", "none", "现在没有配上的列，点下面「+ 加一列」自己选"));
      }
      pairTitle.textContent = `自己指定比哪些列（${pairData.pairs.length}）`;
      pairNote.textContent = pairData.sysCols.length
        ? "左边是页面列，右边是台账列，改完立刻重算（不用重新识别）。用来对齐的那一列不在这里。"
        : "先点「识别并核对」，读到页面上的列之后再来调。";
    }

    btnMap.addEventListener("click", () => {
      pairBox.classList.toggle("open");
      if (pairBox.classList.contains("open")) setTimeout(keepInView, 0);
    });

    btnPairAuto.addEventListener("click", () => {
      if (h.onPairsReset) h.onPairsReset();
    });

    btnAdd.addEventListener("click", () => {
      // 加一行空的选择，不触发重算 —— 等两边都选好了再算
      if (pairList.querySelector(".none")) pairList.innerHTML = "";
      pairList.appendChild(makePairRow(null));
      pairList.scrollTop = pairList.scrollHeight;
    });

    // ---------- 对外接口 ----------
    const api = {
      host,

      mount() {
        if (!host.isConnected) document.documentElement.appendChild(host);
        raiseToTop();
      },

      show() {
        api.mount();
        setOpen(true);
      },

      hide() {
        setOpen(false);
      },

      toggle() {
        if (!host.isConnected) api.mount();
        setOpen(!open);
      },

      isOpen: () => open,

      /** 恢复上次拖到的位置（越界会被拉回来） */
      setPosition(pos) {
        if (!pos || typeof pos.left !== "number" || typeof pos.top !== "number") return;
        panel.style.right = "auto";
        panel.style.left = Math.max(0, pos.left) + "px";
        panel.style.top = Math.max(0, pos.top) + "px";
        setTimeout(keepInView, 0);
      },

      setBallPosition(pos) {
        if (!pos || typeof pos.left !== "number" || typeof pos.top !== "number") return;
        ball.style.right = "auto";
        ball.style.bottom = "auto";
        ball.style.left = Math.max(0, pos.left) + "px";
        ball.style.top = Math.max(0, pos.top) + "px";
      },

      setCollapsed,

      setLedger(name, rows, keyName) {
        if (name) {
          const byKey = keyName ? `  ·  按「${keyName}」对` : "";
          lblLedger.textContent = `${name}  ·  ${rows} 条${byKey}`;
          lblLedger.classList.remove("empty");
          lblLedger.title = `${name}\n共 ${rows} 条${keyName ? `\n按「${keyName}」列对齐` : ""}`;
          btnPick.textContent = "换一个";
        } else {
          lblLedger.textContent = "未选择台账";
          lblLedger.classList.add("empty");
          lblLedger.title = "";
          btnPick.textContent = "选择台账";
        }
      },

      setPage(text, tone) {
        lblPage.textContent = text;
        lblPage.classList.toggle("empty", !text || tone === "empty");
      },

      /**
       * 采集行：这一屏是谁读出来的 + 漏采体检结论。
       * tone: "" | "warn" | "alarm" | "empty"
       */
      setScanInfo(text, tone, title) {
        lblScan.textContent = text || "";
        lblScan.classList.toggle("empty", !text || tone === "empty");
        lblScan.classList.toggle("warn", tone === "warn");
        lblScan.classList.toggle("alarm", tone === "alarm");
        lblScan.title = title || text || "";
      },

      /** 停止/恢复自动识别按钮的状态 */
      setStopped(stopped) {
        btnStop.textContent = stopped ? "已停止" : "停止";
        btnStop.classList.toggle("off", Boolean(stopped));
        btnStop.title = stopped
          ? "自动识别已停止，点「重新识别」继续"
          : "停止自动识别：页面再变也不会自动重扫";
      },

      /**
       * 比对列说明。title 里放完整的"台账列 ↔ 系统列（按什么配的）"，
       * 鼠标悬停能看全，免得推错了用户还不知道它比了什么。
       */
      setCompare(text, tone, title) {
        lblCmp.textContent = text || "";
        lblCmp.classList.toggle("empty", !text || tone === "empty");
        lblCmp.title = title || text || "";
      },

      /** 把手动调列的候选列与当前配对灌进来重绘 */
      setPairEditor(data) {
        const d = data || {};
        pairData.sysCols = d.sysCols || [];
        pairData.ledCols = d.ledCols || [];
        pairData.pairs = d.pairs || [];
        renderPairRows();
      },

      /** 关掉调列区：换了台账之后，旧的列号已经指向别的列了 */
      closePairEditor() {
        pairBox.classList.remove("open");
      },

      setBusy(busy) {
        btnRun.disabled = busy;
        btnRun.textContent = busy ? "识别中…" : "识别并核对";
        ball.classList.toggle("busy", busy);
      },

      setBadge(n) {
        badge.textContent = String(n);
        ball.classList.toggle("has-badge", n > 0);
      },

      /** 翻页累积条 */
      setSession(info) {
        const count = info && info.count != null ? info.count : 0;
        if (!count) {
          session.classList.remove("show", "done");
          return;
        }
        session.classList.add("show");
        session.classList.toggle("done", Boolean(info.finalized));
        const rounds = info.rounds || 1;
        const tail = rounds > 1 ? `（${rounds} 次识别）` : "";
        if (info.finalized) {
          lblSession.textContent = `已翻完：累计 ${count} 条${tail}`;
          btnFinalize.style.display = "none";
        } else {
          const pg = info.pages ? ` · 系统共 ${info.pages} 页` : "";
          lblSession.textContent = `已累计 ${count} 条${tail}${pg}`;
          btnFinalize.style.display = "";
        }
      },

      toast(msg) {
        toastEl.textContent = msg;
        toastEl.classList.add("show");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1800);
      },

      /** 渲染核对结果 */
      renderResult(result, opts) {
        const o = opts || {};
        results.innerHTML = "";

        if (!result) {
          results.innerHTML = EMPTY_GUIDE;
          lblSum.textContent = "等待核对";
          lblSum.classList.remove("ok");
          btnExport.disabled = true;
          return;
        }

        const s = result.stats;
        const diffs = result.diffs || [];
        if (o.diagnosis) results.appendChild(aiCard(o.diagnosis));
        const confident = diffs.filter((d) => d.confidence >= CONFIDENT_MIN);
        const doubt = diffs.filter((d) => d.confidence < CONFIDENT_MIN);

        // 顶部计数
        const counts = {
          missing_in_ledger: diffs.filter((d) => d.kind === "missing_in_ledger").length,
          missing_in_system: diffs.filter((d) => d.kind === "missing_in_system").length,
          field_mismatch: diffs.filter((d) => d.kind === "field_mismatch").length,
          ambiguous: diffs.filter((d) => d.kind === "ambiguous").length,
        };
        const chips = el("div", "chips");
        const chipDefs = [
          ["missing_in_ledger", "miss", "漏录"],
          ["missing_in_system", "del", "忘删"],
          ["field_mismatch", "mark", "忘标注"],
          ["ambiguous", "doubt", "存疑"],
        ];
        for (const [k, cls, label] of chipDefs) {
          if (counts[k]) chips.appendChild(el("span", `chip ${cls}`, `${label} ${counts[k]}`));
        }
        if (counts.pending) chips.appendChild(el("span", "chip", `待确认 ${counts.pending}`));
        if (chips.children.length) results.appendChild(chips);

        // 警告（如"只看到一页"）
        for (const w of result.warnings || []) {
          const box = el("div", "warnbox", w);
          results.appendChild(box);
        }

        if (!diffs.length) {
          const tip = el("div", "empty");
          tip.innerHTML =
            `<span class="big">✓</span>全对上了<br>` +
            `系统 ${s.systemCount} 条，台账 ${s.ledgerCount} 条，逐条比对无差异<br>` +
            (o.finalized ? "已经翻完所有页，可以收工了。" : "如果系统还有下一页，继续翻页即可。");
          results.appendChild(tip);
        } else {
          if (confident.length) {
            results.appendChild(el("div", "group-title", "要处理的"));
            for (const d of confident) results.appendChild(card(d));
          }
          if (doubt.length) {
            results.appendChild(el("div", "group-title", "疑似（可能是识别或录入误差，扫一眼确认）"));
            for (const d of doubt) results.appendChild(card(d));
          }
        }

        // 底部一句话
        lblSum.textContent = summaryText(s, diffs.length);
        lblSum.classList.toggle("ok", diffs.length === 0);
        btnExport.disabled = diffs.length === 0 && (!o.diagnosis || o.diagnosis.level !== "low");
        api.setBadge(confident.length);
        // 卡片变多会把面板顶出屏幕下半截，渲染完再校一次位置
        setTimeout(keepInView, 0);
      },
    };

    /** AI 质量诊断卡：先告诉用户“这批结果可不可信”，再让他看差异 */     function aiCard(d) {       const level = d.level || "medium";       const box = el("div", `ai-box ${level}`);       const top = el("div", "ai-top");       const score = el("div", "ai-score", String(d.score == null ? "?" : d.score));       const copy = el("div", "ai-copy");       copy.appendChild(el("div", "t", `AI 诊断 · ${d.levelLabel || "需要抽查"}`));       copy.appendChild(el("div", "s", d.headline || "建议人工抽查后再修改台账"));       top.append(score, copy);       box.appendChild(top);        const reasons = (d.reasons || []).slice(0, 3);       if (reasons.length) {         const list = el("div", "ai-reasons");         for (const r of reasons) {           const line = el("div", "ai-reason");           const b = document.createElement("b");           b.textContent = r.title || "风险";           line.appendChild(b);           line.appendChild(document.createTextNode("：" + (r.detail || "")));           list.appendChild(line);         }         box.appendChild(list);       }        const actions = (d.actions || []).slice(0, 3);       if (actions.length) {         const acts = el("div", "ai-actions");         for (const a of actions) acts.appendChild(el("div", "a", "→ " + a));         box.appendChild(acts);       }        const foot = el("div", "ai-foot");       foot.appendChild(el("div", "note", "本地可解释模型 · 数据不上传"));       let sent = false;       const feedback = (verdict, label) => {         if (sent) return;         sent = true;         yes.disabled = true;         no.disabled = true;         if (h.onAiFeedback) h.onAiFeedback({ verdict, diagnosis: d });         api.toast(label);       };       const yes = el("button", "mini-btn", "结果可信");       const no = el("button", "mini-btn", "有误报");       yes.addEventListener("click", () => feedback("helpful", "已记录：结果可信"));       no.addEventListener("click", () => feedback("false_positive", "已记录：存在误报"));       foot.append(yes, no);       box.appendChild(foot);       return box;     }      /** 单条差异卡片：整块可点，复制工单号 */     function card(d) {
      const cls = KIND_CLASS[d.kind] || "";
      const box = el("div", `card ${cls}`);
      const top = el("div", "top");
      top.append(el("span", "tag", KIND_LABEL[d.kind] || d.kind), el("span", "oid", d.orderId));
      box.append(top, el("div", "msg", d.message));
      if (d.suggestion) box.appendChild(el("div", "sug", "→ " + d.suggestion));

      box.title = "点一下复制工单号";
      box.addEventListener("click", () => {
        const text = d.orderId || "";
        if (!text) return;
        navigator.clipboard
          .writeText(text)
          .then(() => api.toast(`已复制 ${text}`))
          .catch(() => api.toast("复制失败，请手动选中"));
      });
      return box;
    }

    function summaryText(s, total) {
      if (total === 0) {
        return `✓ 对得上：系统 ${s.systemCount} 条，台账 ${s.ledgerCount} 条，无差异`;
      }
      const parts = [];
      if (s.missingInLedger) parts.push(`漏录${s.missingInLedger}`);
      if (s.missingInSystem) parts.push(`忘删${s.missingInSystem}`);
      if (s.fieldMismatch) parts.push(`忘标注${s.fieldMismatch}`);
      if (s.ambiguous) parts.push(`存疑${s.ambiguous}`);
      let text = `共 ${total} 处：${parts.join("  ")}`;
      if (s.pendingMissingInSystem) text += `（另有${s.pendingMissingInSystem}条待确认）`;
      return text;
    }

    api.mount();
    return api;
  }

  GD.ui = { create, EMPTY_GUIDE, CONFIDENT_MIN };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.ui;
})(typeof globalThis !== "undefined" ? globalThis : this);
