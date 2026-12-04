/**
 * record.js —— 统一记录模型（UDR, Unified Detection Record）
 *
 * 为什么要有这一层：
 *   采集侧产出的东西形状不一样（表格行、卡片、键值文本、以后还有图片 OCR），
 *   而核对侧只认 order（orderId + cells）。中间没有统一表示的话，
 *   每加一种页面形态都要动一次核对代码——那是这个项目最怕的事。
 *
 * 这一层不是另起一套数据，而是 order 的超集：
 *   order.cells       → fields[].v   （保序、带列名，预览要按列名显示）
 *   order.orderId     → id.raw
 *   order.softKey     → id.soft
 *   order.rowIndex    → origin.row
 *   order.confidence  → conf
 *   phone/subject/owner/status → extras（报告与面板仍在读）
 *   order.raw         → 丢弃（已确认全项目 0 处引用，留着只会让快照对不上）
 *
 * 于是 toOrder(fromOrder(o)) 能还原出核对层认识的每一个字段，
 * 后续几个阶段可以放心把这层插进主链路，不必改 reconcile。
 *
 * 本文件是纯逻辑，不碰 DOM，可直接用 node 跑测试。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  // 结构版本：字段语义变化时递增，方便以后迁移历史快照
  const SCHEMA_VERSION = 1;

  // 报告和面板还在直接读这几个老字段，必须原样带过去
  const EXTRA_FIELDS = ["phone", "subject", "owner", "status"];

  // 状态机的三个取值。observed 是机器看到的，confirmed 是用户点过确认的，
  // manual 是用户手工补的。核对只允许吃后两种（S3 接预览时启用）。
  const STATES = ["observed", "confirmed", "manual"];

  const text = (v) => String(v == null ? "" : v).trim();

  /** 列名缺失时给一个稳定占位，否则预览里会出现一片空白表头 */
  function fieldName(name, ci) {
    const n = text(name);
    return n || `列${ci + 1}`;
  }

  /** 对齐键可能是单列，也可能是复合键的一组列（累积列位） */
  function keyColumnSet(keyCols) {
    if (Array.isArray(keyCols)) return keyCols.filter((n) => Number.isInteger(n) && n >= 0);
    if (Number.isInteger(keyCols) && keyCols >= 0) return [keyCols];
    return [];
  }

  function roleAt(ci, keys, roles) {
    if (keys.indexOf(ci) >= 0) return "key";
    const r = roles && roles[ci];
    return r ? String(r) : "";
  }

  function normOrigin(o) {
    o = o || {};
    return {
      detector: o.detector || "table",
      source: o.source || "system",
      path: o.path || "",
      region: o.region || "主表",
      page: Math.max(1, Number(o.page) || 1),
      scan: Math.max(1, Number(o.scan) || 1),
      row: Number(o.row) || 0,
      url: o.url || "",
      at: Number(o.at) || 0,
      // 组件给的行 id（vxe 的 rowid 等）。虚拟列表滚动时靠它判"还是同一行"，
      // 丢了它就只能按行号认人，越滚条数越多。
      anchor: o.anchor == null ? "" : String(o.anchor),
    };
  }

  /**
   * order → UDR
   * opts.headers 用累积列布局的列名（横向滚动后列位不变，所以列名稳定）；
   * opts.keyCols 标记哪几列是对齐键，预览里要加粗显示。
   */
  function fromOrder(order, opts) {
    opts = opts || {};
    order = order || {};
    const cells = Array.isArray(order.cells) ? order.cells : [];
    const observed = Array.isArray(order.observed) ? order.observed : [];
    const headers = opts.headers || [];
    const keys = keyColumnSet(opts.keyCols);
    const width = Math.max(cells.length, headers.length);
    const fields = [];
    for (let ci = 0; ci < width; ci++) {
      const v = text(cells[ci]);
      fields.push({
        k: fieldName(headers[ci], ci),
        ci,
        v,
        raw: v,
        role: roleAt(ci, keys, opts.roles),
        // 默认兼容老调用方：有字段就视为看过这一格。
        // 横向滚动、视觉识别等无法确认某一格时显式传 observed:false。
        observed: observed[ci] !== false,
      });
    }
    const extras = {};
    for (const k of EXTRA_FIELDS) if (order[k] !== undefined) extras[k] = order[k];

    // 调用方没显式给来源/行号时，从 order 自己身上接：
    // 台账侧的 order 带 source:"ledger" 与行号，丢了这两个，
    // 报告里就说不清一条差异到底来自网页还是 Excel 第几行。
    const o = opts.origin || {};
    const origin = normOrigin({
      detector: o.detector,
      source: o.source || order.source || "system",
      path: o.path,
      region: o.region,
      page: o.page,
      scan: o.scan,
      row: (o.row === undefined || o.row === null) ? (Number(order.rowIndex) || 0) : o.row,
      url: o.url,
      at: o.at,
      anchor: o.anchor,
    });

    return {
      rid: null,                       // 由 identity.assignRids 填
      seq: opts.seq || 0,
      fields,
      id: { raw: text(order.orderId), soft: !!order.softKey },
      extras,
      origin,
      conf: typeof opts.conf === "number"
        ? opts.conf
        : (typeof order.confidence === "number" ? order.confidence : 1),
      review: !!opts.review,
      state: opts.state || "observed",
      pinned: false,                   // 用户改过 → 重扫不覆盖（S3 起用）
      dup: null,                       // 内容与别条雷同时指向原始 rid
      note: text(order.note),
    };
  }

  /**
   * 批量：一屏记录 → 一组 UDR。
   * 单独抽出来是为了能在 Node 里直接测——放在页面脚本里就只能靠真实浏览器碰运气。
   * opts 里除 rows 以外的都原样传给 fromOrder，只是把 origin.row 换成这一行的序号。
   */
  function fromOrders(orders, opts) {
    opts = opts || {};
    const list = orders || [];
    const origin = opts.origin || {};
    const rows = opts.rows || null;
    return list.map((o, i) => {
      // 行号优先用调用方给的（DOM 行序比 order 里的更准），
      // 其次是 order 自带的台账行号，最后才退回"本屏第几条"。
      let row;
      if (rows && rows[i] !== undefined) row = rows[i];
      else if (o && typeof o.rowIndex === "number") row = o.rowIndex;
      else row = i + 1;
      return fromOrder(o, {
        headers: opts.headers,
        roles: opts.roles,
        keyCols: opts.keyCols,
        conf: typeof opts.conf === "function" ? opts.conf(o, i) : opts.conf,
        review: opts.review,
        state: opts.state,
        seq: i + 1,
        origin: Object.assign({}, origin, { row, anchor: (o && o.anchor) || "" }),
      });
    });
  }

  /** UDR → order：核对层只认这个形状，必须还原到字段级别一致 */
  function toOrder(udr) {    udr = udr || {};
    const fields = Array.isArray(udr.fields) ? udr.fields : [];
    const id = udr.id || {};
    const origin = udr.origin || {};
    const out = {
      orderId: text(id.raw),
      cells: fields.map((f) => text(f.v)),
      observed: fields.map((f) => f.observed !== false),
      softKey: !!id.soft,
      rowIndex: Number(origin.row) || 0,
      source: origin.source || "system",
      confidence: typeof udr.conf === "number" ? udr.conf : 1,
    };
    // 行的稳定标识要跟着走：预览里改一条、存档再读回来，身份不能变
    if (origin.anchor) out.anchor = origin.anchor;
    const extras = udr.extras || {};
    for (const k of EXTRA_FIELDS) if (extras[k] !== undefined) out[k] = extras[k];
    return out;
  }

  /**
   * 校验一条记录能不能进待确认清单。
   * 规则来自产品铁律：没有来源的记录不许出现——用户没法判断该信不该信。
   */
  function validate(udr) {
    const out = [];
    if (!udr || typeof udr !== "object") return ["不是对象"];
    if (!Array.isArray(udr.fields) || !udr.fields.length) out.push("fields 为空");
    if (!udr.id || typeof udr.id.raw !== "string") out.push("缺少 id.raw");
    else if (!text(udr.id.raw)) out.push("对齐键为空");
    if (!udr.origin || !udr.origin.detector) out.push("缺少来源探测器（没有来源的记录不能进清单）");
    else if (!(Number(udr.origin.page) >= 1)) out.push("origin.page 非法");
    if (typeof udr.conf !== "number" || udr.conf < 0 || udr.conf > 1) out.push("conf 必须在 0–1 之间");
    if (STATES.indexOf(udr.state) < 0) out.push(`未知状态 ${udr.state}`);
    // 同一张表里允许出现两列同名（比如左右两段都叫「金额」），所以不校验列名唯一。
    (udr.fields || []).forEach((f, i) => {
      if (!f || typeof f.v !== "string") out.push(`第 ${i + 1} 个字段的值不是字符串`);
    });
    return out;
  }

  /** 内容指纹：只用来判"内容是否雷同"，不参与身份判定 */
  function signature(udr) {
    const fields = (udr && udr.fields) || [];
    return fields.map((f) => text(f.v).replace(/\s+/g, " ")).join("\u001f");
  }

  function isBlank(udr) {
    return !signature(udr).replace(/\u001f/g, "");
  }

  /**
   * 快照用的稳定投影。
   * 故意不含 at / scan / url：这三个每次都变，放进快照就没法做改动前后 diff。
   */
  function stable(udr) {
    return {
      rid: udr.rid,
      id: udr.id && udr.id.raw,
      soft: !!(udr.id && udr.id.soft),
      fields: (udr.fields || []).map((f) => [f.k, f.v, f.observed !== false]),
      detector: udr.origin && udr.origin.detector,
      region: udr.origin && udr.origin.region,
      page: udr.origin && udr.origin.page,
      conf: udr.conf,
      state: udr.state,
      review: !!udr.review,
      pinned: !!udr.pinned,
      dup: udr.dup,
    };
  }

  function snapshot(list) {
    return JSON.stringify((list || []).map(stable));
  }

  GD.record = {
    SCHEMA_VERSION,
    STATES,
    fromOrder,
    fromOrders,
    toOrder,
    validate,
    signature,
    isBlank,
    stable,
    snapshot,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.record;
})(typeof globalThis !== "undefined" ? globalThis : this);
