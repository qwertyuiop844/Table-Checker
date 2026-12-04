/**
 * mapping.js —— 字段映射：网页上的哪一列，对应台账里的哪一列
 *
 * 这一层只做数据和规则，不碰界面、不碰存储。
 *
 * 三件事：
 *   1. 自动给出初始映射（复用 columns.pairColumns 的四层判断）；
 *   2. 让用户确认"哪些字段要核对"，并指定用哪几列匹配记录；
 *   3. 把结果变成可保存、可复用的纯数据 —— 存的是列名不是列号，
 *      因为下次打开这份台账，列的顺序可能已经变了。
 *
 * 为什么映射要存列名：
 *   台账里插一列，后面所有列号都 +1。存列号的话，上次"合同编号 ↔ 编号"
 *   会安静地变成"合同编号 ↔ 签约日期"，比不套用还糟。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const VERSION = 2;

  const norm = (s) => GD.columns.normHeader(String(s == null ? "" : s));
  const AUTO_ENABLE_HOWS = new Set([
    "同义列名",
    "表头相同",
    "同一期间",
    "匹配键",
  ]);

  function canAutoEnable(how) {
    // 配对的"依据"后面常带一句细节（「同一期间（2026 年 4 月）」），
    // 只认前缀，不然这些靠得住的一对对上了却默认不参与核对。
    const base = String(how || "").replace(/（[^）]*）/g, "").trim();
    return AUTO_ENABLE_HOWS.has(base);
  }

  function empty() {
    return { version: VERSION, fields: [], rules: [], sheet: "", ledSig: "", sysSig: "", savedAt: 0 };
  }

  /**
   * 自动推断初始映射。
   * @param {Array} sysCols 页面列（columnMeta 结构：{ci,name,type,role}）
   * @param {object} ledModel workbook.modelSheet 的结果
   * @param {object} opts {sysKeyCi, ledKeyCi}
   */
  function infer(sysCols, ledModel, opts) {
    const o = opts || {};
    const m = empty();
    m.sheet = ledModel.name;
    m.ledSig = ledgerSig(ledModel);
    m.rules = [];

    const ledAll = ledModel.columns || [];
    const sysList = (sysCols || []).filter((c) => c && c.name);
    const sysNameSet = new Set(sysList.map((c) => norm(c.name)));
    /**
     * 备注类列（说明 / 备注 / 描述）平时不参与比对 —— 它们多是自由填写的，
     * 逐字比对只会刷出一堆措辞差异。
     * 但**两边表头同名**时例外：接口文档、字段说明表里，「说明」就是正经的一列，
     * 排掉它等于把最该比的一列扔了（vxe-table 的 API 表就是这样）。
     */
    const ledBusiness = ledAll.filter(
      (c) =>
        c.name &&
        c.type !== "empty" &&
        (c.kind === "business" || (c.kind === "note" && sysNameSet.has(norm(c.name))))
    );

    // 不把"键列"排除在外：键列本身也要出现在映射里（用户要能看见、
    // 能换），只是它不参与内容比对。排除掉的话，界面上会看不到"按什么匹配"。
    const auto = GD.columns.pairColumns(sysList, ledBusiness, {});
    const autoBySys = new Map();
    for (const p of auto.pairs) autoBySys.set(p.sysCi, p);

    const ledByCi = new Map(ledAll.map((c) => [c.ci, c]));
    const bindTo = (f, ci) => {
      const led = ledByCi.get(ci);
      if (!led) return false;
      // 一列台账只能对一个页面字段。这里绑的往往就是"匹配键"，
      // 而它可能已经被自动配对给了别的列（比如台账的「名称」同时被当成
      // 「工单编号」和「诉求内容」），不腾出来校验会直接报"一列被两个字段使用"，
      // 用户看到的是核对跑不起来，却不知道为什么。
      for (const other of m.fields) {
        if (other !== f && other.ledCi === led.ci) {
          other.ledCi = null;
          other.ledName = "";
          other.ledType = "";
          other.enabled = false;
          other.role = null;
          other.how = "";
        }
      }
      f.ledCi = led.ci;
      f.ledName = led.name;
      f.ledType = led.type;
      f.how = f.how || "匹配键";
      f.suggested = false;
      usedLed.add(led.ci);
      return true;
    };

    const usedLed = new Set();
    for (const s of sysList) {
      const p = autoBySys.get(s.ci);
      const led = p ? ledByCi.get(p.ledCi) : null;
      if (led) usedLed.add(led.ci);
      const autoEnabled = Boolean(led && canAutoEnable(p.how));
      m.fields.push({
        sysCi: s.ci,
        sysName: s.name,
        sysType: s.type || "",
        ledCi: led ? led.ci : null,
        ledName: led ? led.name : "",
        ledType: led ? led.type : "",
        role: p ? p.role : null,
        how: p ? p.how : "",
        isKey: false,
        enabled: autoEnabled,
        suggested: Boolean(led) && !autoEnabled,
      });
    }

    // ---- 匹配键：页面那边给的优先，其次用台账推断出来的 ----
    const ledKeyCis = o.ledKeyCi != null
      ? [].concat(o.ledKeyCi)
      : (ledModel.keyGuess && ledModel.keyGuess.fields) || [];
    let keyField = o.sysKeyCi != null
      ? m.fields.find((f) => f.sysCi === o.sysKeyCi)
      : null;
    if (!keyField) {
      for (const ci of ledKeyCis) {
        const f = m.fields.find((x) => x.ledCi === ci);
        if (f) { keyField = f; break; }
      }
    }
    if (keyField) {
      if (keyField.ledCi == null && ledKeyCis.length) bindTo(keyField, ledKeyCis[0]);
      keyField.isKey = true;
      keyField.enabled = false;
      keyField.how = keyField.how || "匹配键";
      m.keyMode = "field";
    } else {
      /**
       * 两边都没有"几乎每行都不同"的列 —— 接口文档表、字段说明表就是这样，
       * 「属性」会以同一个名字在十几处出现。
       * 这种情况不该逼用户去指定一列当编号（他指着哪一列都是错的），
       * 改为**按整行内容比对**：内容完全一样的算同一条，内容只差一处的按字段差异报。
       * 这样既不会凭空报几百条"漏录/忘删"，也能把真正改错的那个格指出来。
       */
      const cmp = m.fields.filter((f) => f.enabled && f.ledCi != null);
      if (cmp.length >= 2) {
        m.keyMode = "content";
        m.warnings = (m.warnings || []).concat([
          "两边的列名里没有哪一列能唯一标识一行，改为按整行内容比对",
        ]);
      } else {
        m.keyMode = "field";
      }
    }

    m.sysSig = sysSig(sysList);
    return m;
  }

  function findField(m, sysCi) {
    return (m.fields || []).find((f) => f.sysCi === sysCi) || null;
  }

  /** 勾选/取消"这个字段参与核对"。匹配用的键不能取消，但可以换。 */
  function toggle(m, sysCi, enabled) {
    const f = findField(m, sysCi);
    if (!f) return m;
    if (f.isKey) return m;          // 键永远是配对依据，不参与内容比对
    if (enabled && f.ledCi == null) return m; // 没对上台账列的，勾了也没意义
    f.enabled = Boolean(enabled);
    if (enabled) f.suggested = false;
    return m;
  }

  /** 改映射：页面这一列改指到台账另一列 */
  function setPair(m, sysCi, ledCi, ledModel) {
    const f = findField(m, sysCi);
    if (!f) return m;
    const led = (ledModel.columns || []).find((c) => c.ci === ledCi) || null;
    f.ledCi = led ? led.ci : null;
    f.ledName = led ? led.name : "";
    f.ledType = led ? led.type : "";
    f.how = led ? "手动指定" : "";
    // 换到一列已经被别人占用的，先把原来那列腾出来（一列不能同时映射两个字段）
    if (led) {
      for (const other of m.fields) {
        if (other !== f && other.ledCi === led.ci) {
          other.ledCi = null;
          other.ledName = "";
          other.ledType = "";
          other.enabled = false;
          other.isKey = false;
          other.how = "";
        }
      }
      f.enabled = !f.isKey;
      f.suggested = false;
    } else {
      f.enabled = false;
    }
    return m;
  }

  /** 指定/取消"用这个字段匹配记录" */
  function setKey(m, sysCi, on) {
    const f = findField(m, sysCi);
    if (!f) return m;
    if (on && f.ledCi == null) return m;
    f.isKey = Boolean(on);
    if (f.isKey) f.enabled = false;
    return m;
  }

  function keyFields(m) {
    return (m.fields || []).filter((f) => f.isKey && f.ledCi != null);
  }

  function ruleFor(m, target, side) {
    const s = String(side || "ledger");
    const key = norm(target);
    return (m && m.rules || []).find(
      (r) => r && (r.side || "ledger") === s && norm(r.target) === key
    ) || null;
  }

  function setRule(m, rule) {
    if (!m || !rule || !rule.target) return null;
    if (!Array.isArray(m.rules)) m.rules = [];
    const next = Object.assign({ side: "ledger", enabled: true, source: "user" }, rule);
    const i = m.rules.findIndex(
      (r) => r && (r.side || "ledger") === (next.side || "ledger") &&
        norm(r.target) === norm(next.target)
    );
    if (i >= 0) m.rules[i] = next;
    else m.rules.push(next);
    return next;
  }

  function removeRule(m, target, side) {
    const s = String(side || "ledger");
    const before = (m && m.rules || []).length;
    m.rules = (m && m.rules || []).filter(
      (r) => !(r && (r.side || "ledger") === s && norm(r.target) === norm(target))
    );
    return before - m.rules.length;
  }

  function orphanColumns(m, ledModel) {
    const used = new Set(
      (m && m.rules || [])
        .filter((r) => r && (r.side || "ledger") === "ledger" && r.enabled !== false)
        .map((r) => norm(r.target))
    );
    for (const f of (m && m.fields || [])) {
      if (f.ledCi != null) used.add(norm(f.ledName));
    }
    return ((ledModel && ledModel.columns) || [])
      .filter((c) => c && c.name && c.type !== "empty" && c.kind === "business" && !used.has(norm(c.name)))
      .map((c) => ({
        name: c.name,
        type: c.type,
        samples: (c.samples || []).slice(0, 5),
        formulaCount: Number(c.formulaCount) || 0,
        formulaSamples: (c.formulaSamples || []).slice(0, 3),
        commentCount: Number(c.commentCount) || 0,
      }));
  }

  /** 参与内容比对的字段（键不参与：比它等于比配对本身） */
  function compareFields(m) {
    return (m.fields || []).filter((f) => f.enabled && f.ledCi != null && !f.isKey);
  }

  /** 转成核对引擎要的列配对结构 */
  function toPairs(m) {
    return compareFields(m).map((f) => ({
      sysCi: f.sysCi,
      ledCi: f.ledCi,
      sysName: f.sysName,
      ledName: f.ledName,
      role: f.role || null,
      type: f.sysType || f.ledType || "short",
      how: f.how || "",
      enabled: true,
    }));
  }

  /**
   * 检查这份映射能不能用。
   * @returns {{errors:string[], warnings:string[]}}
   */
  function validate(m, ledModel) {
    const errors = [];
    const warnings = [];
    const keys = keyFields(m);

    if (!keys.length && m.keyMode !== "content") {
      errors.push("没有指定用来匹配记录的字段。至少选一列（编号）作匹配依据");
    }
    if (m.keyMode === "content") {
      warnings.push("按整行内容比对：内容完全相同的行视为同一条，只差一处的按字段差异列出");
    }
    if (keyFields(m).some((f) => !f.ledName)) {
      errors.push("匹配字段在台账里没有对应的列");
    }

    const ledUsed = new Map();
    for (const f of m.fields || []) {
      if (f.ledCi == null) continue;
      if (!f.enabled && !f.isKey) continue;
      if (ledUsed.has(f.ledCi)) {
        errors.push(`台账的「${f.ledName}」被两个字段同时使用（${ledUsed.get(f.ledCi)}、${f.sysName}）`);
      } else {
        ledUsed.set(f.ledCi, f.sysName);
      }
    }

    const cmp = compareFields(m);
    if (!cmp.length) {
      warnings.push("没有勾选任何要核对的字段，只能判断「哪条有、哪条没有」，没法比内容");
    }
    const suggested = (m.fields || []).filter((f) => f.suggested && f.ledCi != null && !f.enabled);
    if (suggested.length) {
      warnings.push(
        `${suggested.length} 列只是弱匹配建议，默认没有参与核对：` +
          suggested.slice(0, 5).map((f) => `${f.sysName}↔${f.ledName}`).join("、")
      );
    }
    const orphans = orphanColumns(m, ledModel);
    if (orphans.length) {
      warnings.push(
        `台账里有 ${orphans.length} 列没有页面对应项：` +
          orphans.slice(0, 6).map((c) => c.name).join("、") +
          "。请确认是备注、派生列还是需要人工处理"
      );
    }

    // 台账里这一列有重复：不代表错了，但匹配会进入"重复记录"分支
    for (const k of keys) {
      const col = (ledModel.columns || []).find((c) => c.ci === k.ledCi);
      if (col && col.uniqueRate < 0.999) {
        warnings.push(`台账「${col.name}」里有重复值，重复的行会单独标为「重复记录」`);
      }
      if (col && col.filled < (ledModel.records || []).length * 0.9) {
        warnings.push(`台账「${col.name}」有空单元格，这些行可能匹配不上`);
      }
    }
    return { errors, warnings };
  }

  function ledgerSig(ledModel) {
    return (ledModel.columns || [])
      .filter((c) => c.name)
      .map((c) => norm(c.name))
      .join("|");
  }

  function sysSig(sysCols) {
    return (sysCols || [])
      .filter((c) => c && c.name)
      .map((c) => norm(c.name))
      .join("|");
  }

  /** 保存用：只留下"列名 + 开关"，列号下次重新解析 */
  function serialize(m) {
    return {
      version: VERSION,
      sheet: m.sheet || "",
      ledSig: m.ledSig || "",
      sysSig: m.sysSig || "",
      savedAt: Date.now(),
      fields: (m.fields || []).map((f) => ({
        sysName: f.sysName,
        ledName: f.ledName,
        enabled: Boolean(f.enabled),
        isKey: Boolean(f.isKey),
        how: f.how || "",
      })),
      rules: (m.rules || []).map((r) => Object.assign({}, r)),
    };
  }

  /**
   * 套用上次保存的映射。
   *
   * 只认列名，不认列号；找不到的列名宁可不套，也不猜一个"差不多"的。
   * @returns {object|null} 套不上返回 null
   */
  function apply(saved, sysCols, ledModel) {
    if (!saved || !Array.isArray(saved.fields) || !saved.fields.length) return null;
    const sysList = (sysCols || []).filter((c) => c && c.name);
    if (!sysList.length) return null;

    // 台账表变了（换了文件/改了列名）就不套 —— 那已经是另一张表了
    if (saved.ledSig && saved.ledSig !== ledgerSig(ledModel)) {
      const savedSet = new Set(saved.ledSig.split("|"));
      let overlap = 0;
      for (const n of ledgerSig(ledModel).split("|")) if (savedSet.has(n)) overlap++;
      if (overlap < Math.max(2, savedSet.size * 0.5)) return null;
    }

    const m = empty();
    m.sheet = ledModel.name;
    m.ledSig = ledgerSig(ledModel);
    m.sysSig = sysSig(sysList);
    m.rules = (saved.rules || []).filter(
      (r) => r && r.target &&
        (!r.action || r.action === "ignore" || r.action === "manual" || r.action === "derived") &&
        (ledModel.columns || []).some((c) => c && norm(c.name) === norm(r.target))
    ).map((r) => Object.assign({ source: "saved" }, r));

    let matched = 0;
    for (const s of sysList) {
      const sv = norm(s.name);
      const pick = saved.fields.find((f) => {
        if (norm(f.sysName) !== sv) return false;
        if (!f.ledName) return true;
        return (ledModel.columns || []).some((c) => norm(c.name) === norm(f.ledName));
      });
      const led = pick && pick.ledName
        ? (ledModel.columns || []).find((c) => norm(c.name) === norm(pick.ledName))
        : null;
      if (pick && led) matched++;
      m.fields.push({
        sysCi: s.ci,
        sysName: s.name,
        sysType: s.type || "",
        ledCi: led ? led.ci : null,
        ledName: led ? led.name : "",
        ledType: led ? led.type : "",
        role: led ? GD.columns.roleOf(led.name) : null,
        how: led ? "沿用上次" : "",
        isKey: Boolean(pick && pick.isKey && led),
        enabled: Boolean(pick && pick.enabled && led) && !(pick && pick.isKey),
      });
    }

    // 一个字段都对不上，说明这不是同一张表
    if (!matched) return null;
    if (!m.fields.some((f) => f.isKey)) return null;
    return m;
  }

  /** 一句话描述当前映射（面板上显示） */
  function summarize(m) {
    const keys = keyFields(m);
    const cmp = compareFields(m);
    if (!keys.length) return "还没指定匹配字段";
    const k = keys.map((f) => `${f.sysName}↔${f.ledName}`).join(" + ");
    return `按「${k}」匹配；核对 ${cmp.length} 项`;
  }

  GD.mapping = {
    VERSION,
    empty,
    infer,
    toggle,
    setPair,
    setKey,
    keyFields,
    compareFields,
    toPairs,
    validate,
    serialize,
    apply,
    summarize,
    ledgerSig,
    sysSig,
    findField,
    canAutoEnable,
    ruleFor,
    setRule,
    removeRule,
    orphanColumns,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.mapping;
})(typeof globalThis !== "undefined" ? globalThis : this);
