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

    /*
     * 宿主元素的样式必须写在 :host 里。
     *
     * 这里以前写的是 .host { ... }，而这段 CSS 是塞进影子树里的 ——
     * 影子树里的选择器选不到宿主元素自己，于是整条规则从来没生效过：
     *   · var(--brand) 取不到值 → 悬浮球、主按钮、标题旁的小圆点全变成透明底，
     *     按钮还在、点了也有反应，但屏幕上是一块白（用户只能靠位置瞎点）
     *   · font / color / pointer-events / z-index 也都没生效
     * 面板之所以看起来还正常，纯粹是因为里面的节点都用了固定定位。
     */
    :host, .host {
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
      /* 稍宽一点，一行里"值 + 三个按钮"才排得下，不至于把值截成省略号 */
      width: 452px; max-width: calc(100vw - 20px);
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

    /*
     * 信息区：四行并成一张卡，行间只留一条发丝线。
     *
     * 原来是四个各自带灰底的框，加上下面的提示、标签、底部汇总，
     * 一屏里十几块色块，人一进来先被"框"糊住，反而找不到那几条真正的差异。
     * 现在框减到一个，行高收到 30px，靠缩进和灰色小标签分区。
     */
    .rows {
      border: 1px solid var(--line); border-radius: 8px; overflow: hidden;
      background: #fbfcfd; margin-bottom: 8px;
    }
    .row {
      display: flex; align-items: center; gap: 8px;
      padding: 6px 8px 6px 10px; margin: 0;
      border-bottom: 1px solid #eef0f4; background: transparent;
      min-height: 32px;
    }
    .row:last-child { border-bottom: 0; }
    .row .k {
      color: var(--faint); font-size: 11.5px; flex: none; width: 26px;
      letter-spacing: .3px;
    }
    .row .v {
      flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis;
      white-space: nowrap; font-size: 12px;
    }
    .row .v.empty { color: var(--faint); }
    .row .v.warn { color: #b26a00; }
    .row .v.alarm { color: var(--danger, #d93026); font-weight: 600; }
    .row .v.on { color: #1D9E75; }
    /* 一行里的按钮收成一组，不再各占一段 */
    .row .acts { flex: none; display: flex; gap: 4px; }
    .mini-btn {
      flex: none; height: 22px; padding: 0 7px; border-radius: 5px;
      border: 1px solid #e3e6ea; background: #fff; color: #4a5563;
      font-size: 11.5px; cursor: pointer; white-space: nowrap;
    }
    .mini-btn:hover { border-color: var(--brand); color: var(--brand); }
    .mini-btn.off { color: var(--faint); border-style: dashed; }

    /* 会话条（翻页累积） */
    .session {
      display: none; align-items: center; gap: 8px;
      padding: 6px 10px; border-radius: 6px; margin-bottom: 8px;
      background: #f2f7fd; color: #14508c; font-size: 12px;
    }
    .session.show { display: flex; }
    .session .txt { flex: 1; min-width: 0; }
    .session.done { background: #f0f8f3; color: #1a7f43; }

    /* 主按钮 */
    .primary {
      width: 100%; height: 34px; border: 0; border-radius: 8px;
      background: var(--brand); color: #fff; font-size: 13px; font-weight: 500;
      cursor: pointer; margin-bottom: 10px;
    }
    .primary:hover { background: #17539e; }
    .primary:disabled { background: #b9c6d6; cursor: not-allowed; }


    /* 结果 */
    .chips { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 6px; }
    .chip {
      font-size: 11px; padding: 1px 8px; border-radius: 9px;
      background: var(--weak); color: var(--muted);
    }
    .chip.miss { background: #fdeced; color: #b3352f; }
    .chip.del  { background: #fff3e6; color: #b35c00; }
    .chip.mark { background: #e8f3ff; color: #14508c; }
    .chip.doubt{ background: #f2f3f5; color: #5c6370; }
    /* 写法不同：不是错，颜色压得最轻 */
    .chip.note { background: #eef1f5; color: #4a5563; }
    /* 跨类型的标记（需复核/写法不同），单独一行小字，不跟类型计数混在一起 */
    .chipnote {
      font-size: 11px; color: var(--faint); margin: -2px 0 8px; line-height: 1.6;
    }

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
    .card.note { border-left-color: #c3ccd6; }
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

    /*
     * 只作用于结果区里那块"还没有核对结果"的引导。
     *
     * 以前写成裸的 .empty，而状态行的空值也挂着 empty 这个类
     * （.v.empty 只是想把字变灰），结果那 26px 的上下留白被一起带过去了：
     * 没选台账时「台账」那一行被撑到 89px 高，看着像三行空白。
     */
    .results > .empty {
      text-align: center; color: var(--faint); font-size: 12.5px;
      padding: 26px 10px; line-height: 2;
    }
    .results > .empty .big { font-size: 22px; color: #b9d3f0; display: block; margin-bottom: 6px; }
    /* 「行对上了、但一格内容都没比」不是好消息，别用成功色 */
    .results > .empty.warn .big { color: #e0a33a; font-weight: 700; }

    /*
     * 提示（以前叫 warnbox）：默认收成一行，点一下才展开。
     * 这些字多数是解释"我是怎么判断的"，属于想看才看的内容；
     * 原来五条一整摞黄条挂在差异列表上面，把真正要处理的条目挤到屏幕外。
     */
    .notes { margin-bottom: 8px; }
    .notes-hd {
      display: flex; align-items: center; gap: 6px;
      padding: 5px 9px; border-radius: 6px; cursor: pointer;
      background: #fffaef; color: #8a5a00; font-size: 11.5px;
      user-select: none;
    }
    .notes-hd:hover { background: #fff5e0; }
    .notes-hd .cnt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .notes-hd .arw { flex: none; font-size: 10px; opacity: .7; }
    .notes.open .notes-hd .arw { transform: rotate(90deg); }
    .notes-body { display: none; padding-top: 2px; }
    .notes.open .notes-body { display: block; }
    .notes-body .ni {
      position: relative; padding: 3px 9px 3px 20px;
      font-size: 11.5px; color: #7a6a4a; line-height: 1.7;
    }
    .notes-body .ni::before {
      content: "·"; position: absolute; left: 10px; color: #c9a35e;
    }

    /* 长列表先展开一截，剩下的按需展开：错误多的时候不至于滚不到头 */
    .more-btn {
      width: 100%; height: 28px; margin: 0 0 8px; border-radius: 6px;
      border: 1px dashed #d5d8dd; background: #fff; color: var(--muted);
      font-size: 11.5px; cursor: pointer;
    }
    .more-btn:hover { border-color: var(--brand); color: var(--brand); }

    /* 底部 */
    .ft {
      border-top: 1px solid var(--line); padding: 9px 14px;
      display: flex; align-items: center; gap: 8px; background: #fff;
    }
    .ft .sum {
      flex: 1; min-width: 0; font-size: 12px; color: var(--muted);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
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
    .pairbox .pr .ck { flex: none; width: 13px; height: 13px; margin: 0; accent-color: var(--brand); }
    .rules { border-top: 1px solid var(--line); margin-top: 8px; padding-top: 8px; }
    .rules .rt { font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 6px; }
    .rules .rule { border: 1px solid var(--line); border-radius: 7px; padding: 7px; margin-bottom: 6px; background: #fbfcfe; }
    .rules .rhead { display: flex; gap: 6px; align-items: center; }
    .rules .rname { flex: 1; min-width: 0; font-size: 12px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rules .rsample { color: var(--faint); font-size: 11.5px; margin-top: 3px; overflow-wrap: anywhere; }
    .rules input.rtxt { width: 100%; margin-top: 6px; padding: 6px 8px; border: 1px solid #cfd4da; border-radius: 6px; font: inherit; font-size: 12px; }
    .rules .racts { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
    .rules .proposal { margin-top: 6px; padding: 6px; border-radius: 6px; background: #eef5ff; color: #174c80; font-size: 11.5px; line-height: 1.55; overflow-wrap: anywhere; }
    .pairbox .pr .keybtn {
      flex: none; height: 24px; padding: 0 5px; font-size: 11px; line-height: 1;
      border: 1px solid #d5d8dd; border-radius: 5px; background: #fff; color: var(--muted); cursor: pointer;
    }
    .pairbox .pr .keybtn.on { border-color: var(--brand); color: var(--brand); background: #eef5ff; }
    .pairbox .pr.off select { color: #a8adb5; }
    .pairbox .ph .sheet {
      max-width: 118px; height: 24px; padding: 0 3px; font-size: 11.5px;
      border: 1px solid #c9cdd4; border-radius: 5px; background: #fff; color: #1f2329;
    }
    /* 调列面板里按钮跟下拉框齐平，否则一行里高矮不齐看着乱 */
    .pairbox .mini-btn { height: 24px; }
    .pairbox .ph .mini-btn { height: 22px; }
    .card .meta { font-size: 11px; color: var(--faint); margin-top: 3px; line-height: 1.6; }
    .card .meta b { font-weight: 500; color: var(--muted); }
    .card .need {
      font-size: 10.5px; padding: 1px 5px; border-radius: 8px;
      background: #fff4e6; color: #b35c00; margin-left: auto;
    }
    .v.warn { color: var(--danger); }
  `;

  const EMPTY_GUIDE = `
    <div class="empty">
      <span class="big">○</span>
      还没有核对结果<br>
      ① 选择你的台账 Excel<br>
      ② 点「采集本页并预览」，在预览里核对采到的数据<br>
      ③ 系统有下一页就翻页，工具会自动接着记<br>
      ④ 翻完点「翻完了，去确认」，确认后才出结论
    </div>`;

  const KIND_CLASS = {
    missing_in_ledger: "miss",
    missing_in_system: "del",
    field_mismatch: "mark",
    ambiguous: "doubt",
    unread: "doubt",
    derived_error: "mark",
    duplicate: "doubt",
    // 写法不同不是错，用最轻的样式，别跟真差异抢注意力
    format_only: "note",
  };
  const KIND_LABEL = {
    missing_in_ledger: "漏录",
    missing_in_system: "忘删",
    field_mismatch: "字段错误",
    ambiguous: "无法匹配",
    unread: "识别不完整",
    derived_error: "派生公式不符",
    duplicate: "重复记录",
    format_only: "写法不同",
    value_drift: "整列在变",
    rename: "名称对不上",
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
    // 版本号从 manifest 里读，不写死。
    // 以前这里是硬编码的 "v0.11.0"，升了版界面还显示旧号，根本分不清到底刷新没刷新。
    let ver = "";
    try {
      const mv = global.chrome && chrome.runtime && chrome.runtime.getManifest
        ? chrome.runtime.getManifest().version
        : "";
      if (mv) ver = "v" + mv;
    } catch (e) {
      ver = "";
    }
    hd.append(
      el("div", "dot"),
      el("h2", null, "表格核对助手"),
      el("div", "ver", ver || "v?"),
      btnMin,
      btnClose
    );

    const body = el("div", "body");

    // 四行状态并进一张卡：台账 / 本页 / 采集 / 比对
    const rowsBox = el("div", "rows");

    // 台账行
    const rowLedger = el("div", "row");
    const lblLedger = el("div", "v empty", "未选择台账");
    const btnPick = el("button", "mini-btn", "选择台账");
    const actsLedger = el("div", "acts");
    actsLedger.appendChild(btnPick);
    rowLedger.append(el("div", "k", "台账"), lblLedger, actsLedger);

    // 当前页行
    const rowPage = el("div", "row");
    const lblPage = el("div", "v empty", "尚未识别");
    const btnRescan = el("button", "mini-btn", "重新识别");
    const btnReset = el("button", "mini-btn", "清空");
    btnReset.title = "清空本轮已识别记录，换筛选或换表时用";
    // 长列表/虚拟列表自己滚一遍：用户手滑多快都不影响读全
    const btnSweep = el("button", "mini-btn", "自动读全表");
    btnSweep.title = "替你按屏滚到底读一遍，读完把页面滚回原来的位置";
    const actsPage = el("div", "acts");
    actsPage.append(btnReset, btnRescan, btnSweep);
    rowPage.append(el("div", "k", "本页"), lblPage, actsPage);

    // 采集行：这一屏是谁读出来的、有没有漏、自动识别还开着没有
    const rowScan = el("div", "row");
    const lblScan = el("div", "v empty", "待识别");
    const btnStop = el("button", "mini-btn", "停止");
    btnStop.title = "停止自动识别：页面再变也不会自动重扫，点「重新识别」可继续";
    const actsScan = el("div", "acts");
    actsScan.appendChild(btnStop);
    rowScan.append(el("div", "k", "采集"), lblScan, actsScan);

    // 比对列行：告诉用户"这次到底比了哪几列"，配错了能看出
    const rowCmp = el("div", "row");
    const lblCmp = el("div", "v empty", "待识别");
    const btnMap = el("button", "mini-btn", "调整");
    btnMap.title = "自动配错列时可以在这里自己改";
    const actsCmp = el("div", "acts");
    actsCmp.appendChild(btnMap);
    rowCmp.append(el("div", "k", "比对"), lblCmp, actsCmp);

    rowsBox.append(rowLedger, rowPage, rowScan, rowCmp);

    // 手动调列：列出「页面列 ↔ 台账列」，两边都能改，改完立刻重算
    const pairBox = el("div", "pairbox");
    const pairHead = el("div", "ph");
    const sheetSel = document.createElement("select");
    sheetSel.className = "sheet";
    sheetSel.title = "换一张工作表（同一个文件里）";
    sheetSel.style.display = "none";
    const pairTitle = el("div", "t", "字段映射");
    const btnSaveMap = el("button", "mini-btn", "保存");
    btnSaveMap.title = "把这份映射存下来，下次打开同一份台账自动套用";
    const btnPairAuto = el("button", "mini-btn", "恢复自动");
    pairHead.append(sheetSel, pairTitle, btnSaveMap, btnPairAuto);
    const pairList = el("div", "plist");
    const pairFoot = el("div", "pf");
    const btnAdd = el("button", "mini-btn", "+ 加一列");
    pairFoot.appendChild(btnAdd);
    const pairNote = el("div", "note", "");
    const ruleBox = el("div", "rules");
    const ruleTitle = el("div", "rt", "单边列与规则");
    const ruleList = el("div", "rlist");
    ruleBox.append(ruleTitle, ruleList);
    pairBox.append(pairHead, pairList, pairFoot, pairNote, ruleBox);

    // 会话条
    const session = el("div", "session");
    const lblSession = el("div", "txt", "");
    const btnFinalize = el("button", "mini-btn", "翻完了，去确认");
    session.append(lblSession, btnFinalize);

    // 主按钮
    const btnRun = el("button", "primary", "采集本页并预览");

    // 结果区
    const results = el("div", "results");
    results.innerHTML = EMPTY_GUIDE;

    body.append(rowsBox, pairBox, session, btnRun, results);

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
    btnSweep.addEventListener("click", () => h.onSweep && h.onSweep());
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

    /**
     * 把界面上选的列读出来。
     * 没选完的行直接跳过，不返回 null —— 页面列里本来就有对不上台账的
     * （比如「操作」那列），一有这种行就返回 null 的话，用户改哪一行都不会生效。
     */
    function readPairRows() {
      const out = [];
      for (const row of pairRows()) {
        const sels = row.querySelectorAll("select");
        const sv = sels[0] ? sels[0].value : "";
        const lv = sels[1] ? sels[1].value : "";
        if (sv === "" || lv === "") continue;
        const sysCi = Number(sv);
        const ledCi = Number(lv);
        // 没动过的行沿用原来的配对理由（"表头相同""同义列名"…），
        // 只有真的换过列的才写"手动指定"——否则改一列会让整张表看起来全是手动的
        const o = row._orig;
        const how = o && o.sysCi === sysCi && o.ledCi === ledCi ? o.how : "手动指定";
        out.push({
          sysCi,
          ledCi,
          how,
          enabled: row._isKey ? false : Boolean(row._ck && row._ck.checked),
          isKey: Boolean(row._isKey),
        });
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
      row._isKey = Boolean(pair && pair.isKey);

      const ck = document.createElement("input");
      ck.type = "checkbox";
      ck.className = "ck";
      ck.checked = Boolean(pair && (pair.enabled || pair.isKey));
      ck.disabled = row._isKey;
      ck.title = row._isKey ? "匹配键只用来配对记录，不参与内容比对" : "勾选后核对这一列";
      ck.addEventListener("change", emitPairs);
      row._ck = ck;

      const sSel = document.createElement("select");
      const lSel = document.createElement("select");
      fillOptions(sSel, pairData.sysCols, pair && pair.sysCi, "页面列…");
      fillOptions(lSel, pairData.ledCols, pair && pair.ledCi, "台账列…");
      sSel.title = "页面上的列";
      lSel.title = "台账里的列";
      sSel.addEventListener("change", emitPairs);
      lSel.addEventListener("change", emitPairs);

      const keyBtn = el("button", "keybtn", row._isKey ? "键" : "键?");
      keyBtn.classList.toggle("on", row._isKey);
      keyBtn.title = "用这一列匹配记录（编号）。可以同时选多列做联合匹配";
      keyBtn.addEventListener("click", () => {
        row._isKey = !row._isKey;
        ck.disabled = row._isKey;
        if (row._isKey) ck.checked = false;
        keyBtn.textContent = row._isKey ? "键" : "键?";
        keyBtn.classList.toggle("on", row._isKey);
        emitPairs();
      });

      const rm = el("button", "rm", "×");
      rm.title = "这一列不比了（下拉里选回「页面列…」也不比）";
      rm.addEventListener("click", () => {
        // 不删行：删了就没法再改回来。把两边清空即可
        sSel.value = "";
        lSel.value = "";
        ck.checked = false;
        row._isKey = false;
        keyBtn.textContent = "键?";
        keyBtn.classList.remove("on");
        emitPairs();
      });

      row.classList.toggle("off", !ck.checked && !row._isKey);
      row.append(ck, sSel, lSel, keyBtn, rm);
      return row;
    }

    function renderPairRows() {
      pairList.innerHTML = "";
      for (const p of pairData.pairs) pairList.appendChild(makePairRow(p));
      if (!pairData.pairs.length) {
        pairList.appendChild(el("div", "none", "现在没有配上的列，点下面「+ 加一列」自己选"));
      }
      pairTitle.textContent = `字段映射（${pairData.pairs.length}）`;
      pairNote.textContent = pairData.errors && pairData.errors.length
        ? pairData.errors[0]
        : pairData.sysCols.length
          ? "勾选要核对的列；点「键?」把这一列设为匹配记录的依据。改完立刻重算，不用重新识别。"
          : "先在预览里确认采集结果，读到页面上的列之后再来调。";
    }

    btnMap.addEventListener("click", () => {
      pairBox.classList.toggle("open");
      if (pairBox.classList.contains("open")) setTimeout(keepInView, 0);
    });

    sheetSel.addEventListener("change", () => {
      if (h.onSheetChange) h.onSheetChange(sheetSel.value);
    });
    btnSaveMap.addEventListener("click", () => {
      if (h.onMappingSave) h.onMappingSave();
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

    function ruleLabel(rule) {
      if (!rule) return "";
      if (rule.action === "derived") return `派生公式：${rule.expression || "未填写"}`;
      if (rule.action === "ignore") return "已标记：说明/备注，不参与核对";
      return "已标记：需要人工处理";
    }

    function renderRules(data) {
      ruleList.innerHTML = "";
      const orphans = data || [];
      ruleTitle.textContent = `单边列与规则（${orphans.length}）`;
      if (!orphans.length) {
        ruleList.appendChild(el("div", "none", "没有未处理的台账单边列"));
        return;
      }
      for (const col of orphans) {
        const box = el("div", "rule");
        const head = el("div", "rhead");
        head.appendChild(el("div", "rname", col.name || "未命名列"));
        box.appendChild(head);
        const sample = (col.samples || []).slice(0, 3).join(" / ");
        if (sample) box.appendChild(el("div", "rsample", `样例：${sample}`));
        if (col.formulaSamples && col.formulaSamples.length) {
          box.appendChild(el("div", "rsample", `Excel 公式：${col.formulaSamples[0]}`));
        }
        if (col.commentSamples && col.commentSamples.length) {
          box.appendChild(el("div", "rsample", `批注：${col.commentSamples[0]}`));
        }
        if (col.rule) {
          box.appendChild(el("div", "proposal", ruleLabel(col.rule)));
          const acts = el("div", "racts");
          const del = el("button", "mini-btn", "删除规则");
          del.addEventListener("click", () => {
            if (h.onRuleRemove) h.onRuleRemove(col.name);
          });
          acts.appendChild(del);
          box.appendChild(acts);
          ruleList.appendChild(box);
          continue;
        }

        const input = document.createElement("input");
        input.className = "rtxt";
        input.type = "text";
        input.placeholder = "输入说明，例如：BMI 由体重÷身高²计算";
        box.appendChild(input);
        const acts = el("div", "racts");
        const ask = el("button", "mini-btn", "让模型理解");
        const ignore = el("button", "mini-btn", "忽略此列");
        const manual = el("button", "mini-btn", "人工处理");
        const proposal = el("div", "proposal");
        proposal.style.display = "none";
        ask.addEventListener("click", async () => {
          if (!h.onRuleExplain) return;
          ask.disabled = true;
          ask.textContent = "分析中…";
          proposal.style.display = "";
          proposal.textContent = "正在请求规则建议，只发送这一列附近的少量信息…";
          try {
            const r = await h.onRuleExplain({ name: col.name, note: input.value.trim() });
            if (!r || !r.ok) {
              proposal.textContent = "没有生成规则：" + ((r && r.error) || "未知错误");
              return;
            }
            const rule = r.rule;
            proposal.textContent = [
              ruleLabel(rule),
              rule.reason ? `依据：${rule.reason}` : "",
              "确认后才会启用。",
            ].filter(Boolean).join("\n");
            proposal.style.whiteSpace = "pre-wrap";
            acts.querySelectorAll(".rule-confirm").forEach((n) => n.remove());
            const ok = el("button", "mini-btn", "确认启用");
            ok.classList.add("rule-confirm");
            ok.addEventListener("click", () => {
              if (h.onRuleAccept) h.onRuleAccept(rule);
            });
            acts.appendChild(ok);
          } finally {
            ask.disabled = false;
            ask.textContent = "让模型理解";
          }
        });
        ignore.addEventListener("click", () => {
          if (h.onRuleAccept) {
            h.onRuleAccept({ action: "ignore", target: col.name, side: "ledger", enabled: true, source: "user", reason: "用户标记为说明/备注" });
          }
        });
        manual.addEventListener("click", () => {
          if (h.onRuleAccept) {
            h.onRuleAccept({ action: "manual", target: col.name, side: "ledger", enabled: true, source: "user", reason: "用户标记为人工处理" });
          }
        });
        acts.append(ask, ignore, manual);
        box.append(acts, proposal);
        ruleList.appendChild(box);
      }
    }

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

      /** 自动滚读中：按钮变成"停止读取"，点一下就中断 */
      setSweeping(on) {
        const busy = Boolean(on);
        btnSweep.textContent = busy ? "停止读取" : "自动读全表";
        btnSweep.classList.toggle("off", busy);
        btnSweep.title = busy
          ? "正在按屏滚动读取，点一下立刻停"
          : "替你按屏滚到底读一遍，读完把页面滚回原来的位置";
        btnSweep.disabled = false; // 忙的时候也要能点，否则停不下来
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
        pairData.errors = d.errors || [];
        renderRules(d.orphans || []);

        // 工作表下拉：只有一个可用的表就不显示，省地方
        const sheets = d.sheets || [];
        if (sheets.length > 1) {
          sheetSel.innerHTML = "";
          for (const sh of sheets) {
            const o = document.createElement("option");
            o.value = sh.name;
            o.textContent = `${sh.name}（${sh.count}）`;
            sheetSel.appendChild(o);
          }
          sheetSel.value = d.sheet || sheets[0].name;
          sheetSel.style.display = "";
        } else {
          sheetSel.style.display = "none";
        }
        renderPairRows();
      },

      /** 外部（核对时发现映射有问题）直接把映射区拉出来 */
      openPairEditor() {
        pairBox.classList.add("open");
        setTimeout(keepInView, 0);
      },

      /** 关掉调列区：换了台账之后，旧的列号已经指向别的列了 */
      closePairEditor() {
        pairBox.classList.remove("open");
      },

      /**
       * 主按钮文案。S4 起按钮有三种含义（采集/看结果/进入核对），
       * 由 main.js 按状态决定，这里只负责显示——别在别处硬写死文案。
       */
      setPrimary(text, disabled) {
        if (text) btnRun.textContent = text;
        if (typeof disabled === "boolean") btnRun.disabled = disabled;
      },

      setBusy(busy) {
        btnRun.disabled = busy;
        // 忙碌时改文案，闲下来交给 setPrimary 恢复，避免两处各写一份文案
        if (busy) btnRun.textContent = "识别中…";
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
        const confident = diffs.filter((d) => d.confidence >= CONFIDENT_MIN);
        const doubt = diffs.filter((d) => d.confidence < CONFIDENT_MIN);

        // 顶部计数
        const counts = {
          missing_in_ledger: diffs.filter((d) => d.kind === "missing_in_ledger").length,
          missing_in_system: diffs.filter((d) => d.kind === "missing_in_system").length,
          field_mismatch: diffs.filter((d) => d.kind === "field_mismatch").length,
          duplicate: diffs.filter((d) => d.kind === "duplicate").length,
          ambiguous: diffs.filter((d) => d.kind === "ambiguous").length,
          unread: diffs.filter((d) => d.kind === "unread").length,
          derived_error: diffs.filter((d) => d.kind === "derived_error").length,
          rename: diffs.filter((d) => d.kind === "rename").length,
        };
        const chips = el("div", "chips");
        if (s && s.same) chips.appendChild(el("span", "chip", `一致 ${s.same}`));
        const chipDefs = [
          ["missing_in_ledger", "miss", "漏录"],
          ["missing_in_system", "del", "忘删"],
          ["field_mismatch", "mark", "字段错误"],
          ["duplicate", "doubt", "重复"],
          ["rename", "doubt", "名称对不上"],
          ["unread", "doubt", "未识别"],
          ["derived_error", "mark", "公式不符"],
          ["ambiguous", "doubt", "无法匹配"],
        ];
        for (const [k, cls, label] of chipDefs) {
          if (counts[k]) chips.appendChild(el("span", `chip ${cls}`, `${label} ${counts[k]}`));
        }
        if (chips.children.length) results.appendChild(chips);

        /*
         * 「需复核」「写法不同」「待确认」不是第八、第九种差异，
         * 它们是对上面那些条目的第二重标记。以前跟类型计数挤在一排标签里，
         * 用户会把 11+12+5+2+12 加到 42 之外再加 13，怎么加都对不上。
         * 现在单独一行小字，只做补充说明。
         */
        const marks = [];
        if (s && s.needReview) marks.push(`${s.needReview} 条需人工复核`);
        if (s && s.formatOnly) marks.push(`${s.formatOnly} 处只是写法不同`);
        if (s && s.pendingMissingInSystem) marks.push(`${s.pendingMissingInSystem} 条待确认`);
        if (marks.length) results.appendChild(el("div", "chipnote", marks.join("  ·  ")));

        // 提示：默认收成一行，想追判断依据时点开
        const warns = result.warnings || [];
        if (warns.length) results.appendChild(notesBox(warns));

        if (!diffs.length) {
          const noCols = s && s.compareColumns === 0;
          const tip = el("div", noCols ? "empty warn" : "empty");
          if (noCols) {
            // 行对上了不等于核过了。没有任何一列参与比对时，说"全部对上"是把没做的事说成做过了。
            tip.innerHTML =
              `<span class="big">!</span>只对上了行，内容没有比<br>` +
              `系统 ${s.systemCount} 条、台账 ${s.ledgerCount} 条，行数能对上，但没有任何一列参与核对<br>` +
              `点「比对」那行的「调整」，把网页的列配到台账的列` +
              (o.finalized ? "" : "；如果系统还有下一页，继续翻页即可。");
          } else {
            tip.innerHTML =
              `<span class="big">✓</span>全对上了<br>` +
              `系统 ${s.systemCount} 条，台账 ${s.ledgerCount} 条，逐条比对无差异<br>` +
              (o.finalized ? "已经翻完所有页，可以收工了。" : "如果系统还有下一页，继续翻页即可。");
          }
          results.appendChild(tip);
        } else {
          if (confident.length) appendGroup("要处理的", confident);
          if (doubt.length) appendGroup("疑似（可能是识别或录入误差，扫一眼确认）", doubt);
        }

        // 底部一句话：只给总数和"确定/疑似"的拆分。
        // 各类明细上面已经有标签了，底部再抄一遍只是噪音。
        lblSum.textContent = summaryText(s, diffs.length, confident.length, doubt.length);
        lblSum.classList.toggle("ok", diffs.length === 0 && (!s || s.compareColumns !== 0));
        btnExport.disabled = diffs.length === 0;
        api.setBadge(confident.length);
        // 卡片变多会把面板顶出屏幕下半截，渲染完再校一次位置
        setTimeout(keepInView, 0);
      },
    };

    /** 提示折叠条：平时占一行，点开才是完整说明 */
    function notesBox(list) {
      const box = el("div", "notes");
      const hd = el("div", "notes-hd");
      hd.append(el("span", "cnt", `说明 ${list.length} 条`), el("span", "arw", "▸"));
      hd.title = "点一下展开：这些是判断依据和口径说明，不影响结果";
      const bd = el("div", "notes-body");
      for (const w of list) bd.appendChild(el("div", "ni", w));
      hd.addEventListener("click", () => {
        box.classList.toggle("open");
        setTimeout(keepInView, 0);
      });
      // 只一两条就别藏了：这点字本来就看得完，藏起来反而让人多点一下
      if (list.length <= 2) box.classList.add("open");
      box.append(hd, bd);
      return box;
    }

    /**
     * 一组差异卡片：先摆前八条，其余点开再看。
     * 一次报四五十条时，整页卡片会把人埋掉，连"有几类问题"都看不到；
     * 先给一屏能看完的量，剩下的用户想看再展开。
     */
    const GROUP_SHOW = 8;

    function appendGroup(title, list) {
      const g = el("div", "gbox");
      g.appendChild(el("div", "group-title", `${title}（${list.length}）`));
      for (const d of list.slice(0, GROUP_SHOW)) g.appendChild(card(d));
      const rest = list.slice(GROUP_SHOW);
      if (rest.length) {
        const more = el("button", "more-btn", `展开其余 ${rest.length} 条`);
        more.addEventListener("click", () => {
          more.remove();
          for (const d of rest) g.appendChild(card(d));
          setTimeout(keepInView, 0);
        });
        g.appendChild(more);
      }
      results.appendChild(g);
    }

    /** 单条差异卡片：整块可点，复制工单号 */     function card(d) {
      const cls = KIND_CLASS[d.kind] || "";
      const box = el("div", `card ${cls}`);
      const top = el("div", "top");
      const typeLabel =
        (GD.diff && GD.diff.TYPE_CN && GD.diff.TYPE_CN[d.type]) || KIND_LABEL[d.kind] || d.kind;
      top.append(el("span", "tag", typeLabel), el("span", "oid", d.orderId || ""));
      // 需不需要人看，是用户最关心的一件事，放在最显眼的位置
      if (d.needReview) top.append(el("span", "need", "需复核"));
      box.append(top, el("div", "msg", d.message));

      // 字段错误：把两边原始值并列写出来。一句话里抠两个值太费劲，
      // 而且页面/台账里的文字长度不可控，拼在一句里会被截断。
      // 只有一处"写法不同"时也这么显示，让用户看清差的是哪一个零。
      if (
        d.type === "field_error" ||
        (d.type === "format_only" && (d.systemValue || d.ledgerValue))
      ) {
        const vals = el("div", "meta");
        const a = el("div");
        a.append(el("b", null, "网页"), document.createTextNode(" " + (d.systemValue || "（空）")));
        const b = el("div");
        b.append(el("b", null, "台账"), document.createTextNode(" " + (d.ledgerValue || "（空）")));
        vals.append(a, b);
        if (d.ruleNote) vals.append(el("div", "sug", "判定：" + d.ruleNote));
        box.appendChild(vals);
      }

      // 证据：这条差异是从哪来的，用户要能顺着去找
      const ev = d.evidence || {};
      const bits = [];
      if (ev.system) {
        const pg = ev.system.page ? `第${ev.system.page}页` : "本页";
        bits.push(`网页 ${pg}${ev.system.region ? "·" + ev.system.region : ""}`);
      }
      if (ev.ledger) {
        bits.push(`台账 第${ev.ledger.row}行${ev.ledger.column ? "·" + ev.ledger.column : ""}`);
      }
      if (bits.length) box.appendChild(el("div", "meta", bits.join("　")));
      if (ev.ledger && ev.ledger.comment) {
        box.appendChild(el("div", "meta", "批注（不参与核对）：" + ev.ledger.comment));
      }
      if (ev.ledger && ev.ledger.formula) {
        box.appendChild(el("div", "meta", "公式：=" + ev.ledger.formula));
      }

      if (d.suggestion) box.appendChild(el("div", "sug", "→ " + d.suggestion));

      box.title = d.type === "format_only" ? "写法不同的汇总提示" : "点一下复制工单号";
      box.addEventListener("click", () => {
        // 汇总那条的"编号"是「共 51 处」，复制它没有意义
        if (d.type === "format_only") return;
        const text = d.orderId || "";
        if (!text) return;
        navigator.clipboard
          .writeText(text)
          .then(() => api.toast(`已复制 ${text}`))
          .catch(() => api.toast("复制失败，请手动选中"));
      });
      return box;
    }

    /**
     * 底部那行字。原来把七八个分类全拼进来（"共 42 处：漏录11 多录12 字段错5…"），
     * 又长又和上面的标签重复，底部还会折成两行把导出按钮挤出去。
     * 现在只说"多少处 + 确定/疑似怎么分"，明细看上面的标签。
     */
    function summaryText(s, total, okCount, doubtCount) {
      if (total === 0) {
        if (s && s.compareColumns === 0) {
          return `行对上 ${s.systemCount} 条，但没有任何列参与比对`;
        }
        return `✓ 全部对上：系统 ${s.systemCount} 条，台账 ${s.ledgerCount} 条`;
      }
      const ok = okCount || 0;
      const doubt = doubtCount || 0;
      if (doubt > 0 && ok > 0) return `共 ${total} 处：确定 ${ok} · 疑似 ${doubt}`;
      if (doubt > 0) return `共 ${total} 处，均标为疑似，扫一眼确认`;
      return `共 ${total} 处待处理`;
    }

    api.mount();
    return api;
  }

  GD.ui = { create, EMPTY_GUIDE, CONFIDENT_MIN };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.ui;
})(typeof globalThis !== "undefined" ? globalThis : this);
