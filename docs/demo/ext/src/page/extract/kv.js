/**
 * extract/kv.js —— 无表头的键值区探测器
 *
 * 详情页、弹窗、"基本信息"面板这类区域没有表头，也没有卡片列表，
 * 就是一片「标签 值 标签 值」的文本。原来是完全读不出来的。
 *
 * 这里把它读成"一行"：标签当列名，值当那一行数据。
 * 门槛设得比卡片高（≥4 组、必须有成对结构），因为详情页通常只有一条记录，
 * 一旦误判，用户看到的是"漏录几十条"，比读不出来更吓人。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const U = GD.extractUtil;
  if (!GD.extractUtil) throw new Error("[采集] extract/util.js 必须先加载");

  const MIN_PAIRS = 4;
  const MAX_BLOCK_TEXT = 3000;

  // ------------------------------------------------------------------ 纯逻辑
  /**
   * "像值"的判断。标签好不好认很容易，值是五花八门的：
   * "12345-0923"、"2026-11-29"、"已办结"、"市政管理处" 都得算值。
   * 只看"是不是纯数字"会把绝大多数真实值漏掉。
   */
  const FIELD_SUFFIX = /(日期|时间|状态|编号|名称|单位|部门|人员|人|号|电话|手机|地址|金额|数量|备注|类型|渠道|来源|科室|区域|结果|内容)$/;

  function looksLikeValueish(s, label) {
    const t = U.clean(s);
    if (!t) return false;
    if (/\d/.test(t)) return true;                     // 含数字：编号、日期、电话、金额
    if (t.length >= 6) return true;                    // 长文本一般不是标签
    if (/^(已|未|待|是|否|无|有)/.test(t) && t.length <= 8) return true;  // 状态词
    if (label && FIELD_SUFFIX.test(label) && !FIELD_SUFFIX.test(t)) return true;
    return false;
  }

  /**
   * 一串文本行 → 标签值对。
   *
   * @param {string[]} texts 按视觉顺序排列的文本片段
   * @param {boolean} allowBarePairs 允许"标签 值"紧邻但没冒号（DOM 上成对时用）
   */
  function linesToPairs(texts, allowBarePairs) {
    const out = [];
    const seen = Object.create(null);
    const list = (texts || []).map((t) => U.clean(t)).filter(Boolean);

    const push = (label, value) => {
      const l = U.clean(label);
      const v = U.clean(value);
      if (!l || !v || l === v) return;
      if (!U.looksLikeLabel(l)) return;
      if (seen[l]) return;
      seen[l] = true;
      out.push({ label: l, value: v });
    };

    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const m = t.match(/^([^：:]{1,16})[：:]\s*(.+)$/);
      if (m) {
        push(m[1], m[2]);
        continue;
      }
      if (!allowBarePairs) continue;
      // "标签" 后面紧跟一个像值的东西
      const next = list[i + 1];
      if (!next) continue;
      if (!U.looksLikeLabel(t)) continue;
      if (U.looksLikeLabel(next) && !looksLikeValueish(next, t)) continue;
      push(t, next);
      i++;
    }
    return out;
  }

  /** 值是否太"不像数据"：全是操作词、或重复度高，说明是工具栏 */
  const NOISE = /^(首页|上一页|下一页|末页|确定|取消|返回|关闭|搜索|重置|提交|保存|登录|注册|更多|展开|收起)$/;
  function scorePairs(pairs) {
    if (!pairs || pairs.length < MIN_PAIRS) return { ok: false, reason: "成对字段不足 " + MIN_PAIRS + " 组" };
    const labels = new Set(pairs.map((p) => p.label));
    if (labels.size !== pairs.length) return { ok: false, reason: "标签重复" };
    let noise = 0;
    for (const p of pairs) if (NOISE.test(p.label) || NOISE.test(p.value)) noise++;
    if (noise / pairs.length >= 0.3) return { ok: false, reason: "像是工具栏" };
    // 查询表单长得也很像键值区（编号：__ 状态：全部）。要求至少有两条像真数据，
    // 否则详情页会把筛选条件当成一条记录，报出成片的"漏录"。
    const dataish = pairs.filter((p) => /\d/.test(p.value) || U.clean(p.value).length >= 6).length;
    if (dataish < 2) return { ok: false, reason: "值不像业务数据，可能是查询条件" };
    let conf = 0.55;
    if (pairs.length >= 6) conf += 0.06;
    if (pairs.some((p) => /\d/.test(p.value))) conf += 0.04;
    return { ok: true, conf: Math.min(0.7, conf), count: pairs.length };
  }

  /** 一对记录 → 两行表格（表头 + 数据），交给 ledger.parseRows */
  function buildRows(pairs) {
    if (!pairs || pairs.length < MIN_PAIRS) return null;
    return [pairs.map((p) => p.label), pairs.map((p) => p.value)];
  }

  // -------------------------------------------------------------- DOM 适配
  /** 一块区域里的标签值对 */
  function pairsOfBlock(el) {
    // 定义列表优先
    const dts = el.querySelectorAll("dt");
    const dds = el.querySelectorAll("dd");
    if (dts.length >= MIN_PAIRS && dts.length === dds.length) {
      const pairs = [];
      for (let i = 0; i < dts.length; i++) {
        pairs.push({ label: U.text(dts[i], 60), value: U.text(dds[i], 200) });
      }
      return pairs.filter((p) => p.label && p.value);
    }

    // 两格一对（<label>值</label> / <span>x</span><span>y</span>）
    const pairs = [];
    const rows = el.querySelectorAll("div, p, li, tr");
    for (const r of rows) {
      const kids = Array.from(r.children || []);
      if (kids.length !== 2) continue;
      if (kids[0].children.length || kids[1].children.length) continue;
      const a = U.text(kids[0], 60);
      const b = U.text(kids[1], 200);
      if (!a || !b || a === b) continue;
      if (!U.looksLikeLabel(a)) continue;
      pairs.push({ label: a, value: b });
    }
    if (pairs.length >= MIN_PAIRS) {
      const seen = Object.create(null);
      return pairs.filter((p) => (seen[p.label] ? false : (seen[p.label] = true)));
    }

    // 扁平交替：容器直接挂着一串"标签 值 标签 值"的叶子节点。
    // 政务系统的详情页大量是这种（CSS grid 排版，标签和值是同级 div），
    // 不认这个结构，详情页就一条都读不出来。
    const flat = Array.from(el.children || []).filter((k) => !k.children || !k.children.length);
    if (flat.length >= MIN_PAIRS * 2 && flat.length % 2 === 0) {
      const texts = flat.map((k) => U.text(k, 120));
      const half = flat.length / 2;
      let labelOk = 0;
      let valueOk = 0;
      for (let i = 0; i < texts.length; i += 2) {
        if (U.looksLikeLabel(texts[i])) labelOk++;
        if (looksLikeValueish(texts[i + 1], texts[i])) valueOk++;
      }
      if (labelOk / half >= 0.8 && valueOk / half >= 0.8) {
        const out = [];
        for (let i = 0; i < texts.length; i += 2) out.push({ label: texts[i], value: texts[i + 1] });
        return out;
      }
    }

    // 兜底：按叶子文本顺序，允许"标签 值"紧邻
    const leaves = [];
    const all = el.querySelectorAll("span, div, p, label, strong, b, em, font, li");
    for (const n of all) {
      if (n.children && n.children.length) continue;
      if (!U.hasBox(n)) continue;
      const t = U.text(n, 120);
      if (t) leaves.push(t);
    }
    return linesToPairs(leaves, true);
  }

  /**
   * 探测键值区。只返回"单条记录"的块，卡片列表交给 card.js。
   * @returns {Array<{detector, el, rows, conf, region, pairCount}>}
   */
  function detect(root) {
    const scope = root || (global.document || null);
    if (!scope || !scope.querySelectorAll) return [];
    const out = [];
    const pool = scope.querySelectorAll("dl, div, section, article, form, table");
    const limit = Math.min(pool.length, 3000);

    for (let i = 0; i < limit; i++) {
      const el = pool[i];
      if (!U.hasBox(el)) continue;
      // 表格交给 table 探测器，这里不抢
      if (el.tagName === "TABLE") continue;
      if (el.querySelector && el.querySelector("table")) continue;
      // 查询表单 / 导航 / 页脚里也有"标签:值"，但那不是数据
      if (el.tagName === "FORM") continue;
      if (el.closest && el.closest("form, nav, header, footer, aside")) continue;
      if (el.querySelectorAll && el.querySelectorAll("input, select, textarea").length >= 2) continue;
      const raw = U.text(el, MAX_BLOCK_TEXT);
      if (!raw || raw.length > MAX_BLOCK_TEXT) continue;

      const pairs = pairsOfBlock(el);
      const verdict = scorePairs(pairs);
      if (!verdict.ok) continue;
      const rows = buildRows(pairs);
      if (!rows) continue;
      out.push({
        detector: "kv",
        el,
        rows,
        // "标签 + 值" 的标签行是探测器自己拼的，下游不要再猜表头
        hasHeader: true,
        conf: verdict.conf,
        region: U.regionName(el) || "信息区",
        pairCount: verdict.count,
      });
    }

    // 只保留最外层的几块，避免父容器把子容器再算一遍
    const kept = [];
    for (const b of out) {
      if (kept.some((k) => k.el === b.el || (k.el.contains && k.el.contains(b.el)))) continue;
      kept.push(b);
    }
    return kept.filter((b) => !kept.some((k) => k !== b && b.el.contains && b.el.contains(k.el)));
  }

  GD.extractKv = {
    linesToPairs,
    scorePairs,
    buildRows,
    pairsOfBlock,
    detect,
    looksLikeValueish,
    MIN_PAIRS,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.extractKv;
})(typeof globalThis !== "undefined" ? globalThis : this);
