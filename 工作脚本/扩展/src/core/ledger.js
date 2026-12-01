/**
 * ledger.js —— 把表格行（来自 Excel 或网页）变成工单对象
 *
 * 台账和系统页面共用这套逻辑：两者都是「一堆行 + 一行表头」，
 * 只是数据来源不同（一个来自 xlsx，一个来自 DOM）。
 *
 * 表头探测是这里的关键：真实台账的第 1 行往往是标题
 * （"XX镇 12345 便民服务热线工单台账"），第 2 行是说明
 * （"统计周期：… 维护人：…"），真正的表头在第 3 行。
 * 所以要在前若干行里找"命中列名最多"的那一行。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const nz = GD.norm;

  /** 逻辑字段 → 可能的表头写法。与 Python 版 ColumnMapping 保持一致。 */
  const ALIASES = {
    order_id: [
      "工单号", "工单编号", "工单号码", "单号", "编号", "任务号", "案件号", "受理编号",
      "序号", "流水号", "受理号", "案件编号", "订单编号", "订单号", "合同编号", "申请编号",
      "业务编号", "档案号", "资产编号", "证书编号", "学号", "工号", "员工编号", "客户编号",
      "order", "id", "no", "code", "number",
    ],
    phone: [
      "电话", "来电号码", "联系电话", "手机号", "手机号码", "联系方式", "来电人电话",
      "手机", "固话", "座机", "联系电话号码",
      "phone", "tel", "mobile", "telephone",
    ],
    subject: [
      "事项", "诉求", "内容", "标题", "诉求内容", "反映内容", "问题描述", "工单标题",
      "名称", "项目", "项目名称", "摘要", "描述", "说明", "备注",
      // 非工单场景：卡片列表里"标题"叫什么，两边得能认成同一件事
      "书名", "作品名", "商品名", "商品名称", "课程名", "文件名", "产品名", "歌曲名", "影片名",
      // 招聘/需求卡片：网页上叫「标题」，台账里叫「岗位名」
      "岗位名", "岗位名称", "岗位", "职位", "职位名称", "招聘岗位", "岗位需求", "需求名称",
      "subject", "title", "content", "name", "desc",
    ],
    owner: [
      "负责人", "承办人", "承办单位", "责任单位", "处理人", "承办部门", "归口单位",
      "经办人", "责任人", "录入人", "审批人", "所属部门", "部门",
      "owner", "assignee", "handler", "department",
    ],
    status: [
      "状态", "办理状态", "处理状态", "工单状态", "进度", "阶段",
      "结果", "办理结果", "审批状态", "当前状态",
      "status", "state", "result",
    ],
  };

  const FIELDS = ["order_id", "phone", "subject", "owner", "status"];
  const CN = { order_id: "编号", phone: "电话", subject: "事项", owner: "负责人", status: "状态" };

  /** 表头文字里出现这些词，说明这一列大概是"每行一个的唯一编号" */
  const KEY_HINTS = [
    "编号", "单号", "流水号", "序号", "编码", "代码", "号", "id", "no", "code", "number", "key",
  ];

  /** 这些词太泛，就算命中也不能单独当成"这是编号列"的依据 */
  const KEY_HINTS_WEAK = ["号"];

  function lower(s) {
    return String(s == null ? "" : s).toLowerCase().replace(/[\s\u3000]+/g, "");
  }

  function looksLikeKeyName(text) {
    const t = lower(text);
    if (!t) return false;
    return KEY_HINTS.some((k) => !KEY_HINTS_WEAK.includes(k) && t.includes(k)) ||
      /(^|[^0-9])号($|[^0-9])/.test(t);
  }

  /**
   * 表头行判定。
   *
   * 老版本要求"至少认出 2 个语义字段（工单号+电话）"，这对 12345 工单很好用，
   * 但换个业务表就废了——比如一张只有「受理编号 / 姓名 / 联系电话」的表，
   * 或者一张「资产编号 / 名称 / 部门 / 状态」的资产表。
   *
   * 新规则分三层，从"确定"到"推断"：
   *   1. 认出 2 个以上语义字段 → 直接采用（老路径，行为不变）
   *   2. 只认出 1 个 → 看这行像不像表头（短文本多、下面有数据），像就用
   *   3. 一个都没认出 → 纯结构推断：找"短文本多 + 下一行也是多列"的那一行
   */
  function detectHeaderRow(rows, scanLimit = 12, opts) {
    const o = opts || {};
    const warnings = [];
    const cands = []; // 每行命中多少语义列名

    const limit = Math.min(rows.length, scanLimit);

    /**
     * 外部直接指定了表头行，就别再猜了。
     *
     * 场景：vxe / el-table 的表格在滚动之后，表体里会混进一行
     * `name | 按钮名称（支持开启国际化） | string | number` 这样的示例值。
     * 自动检测会把它当成表头（它比真表头「属性 / 说明 / 类型」更像表头），
     * 于是列名整体错位成屏幕上根本没有的东西，用户看到一屏「—」。
     *
     * 只在调用方**已经锁定过表头、并且当前首行与它吻合**时才会传这个参数，
     * 不传则完全走原来的三层推断，行为不变。
     */
    if (Number.isInteger(o.hintIndex) && o.hintIndex >= 0 && o.hintIndex < limit) {
      const hrow = rows[o.hintIndex] || [];
      const hHits = {};
      const hTexts = {};
      for (let ci = 0; ci < hrow.length; ci++) {
        const cell = String(hrow[ci] == null ? "" : hrow[ci]).trim();
        if (!cell) continue;
        for (const logical of FIELDS) {
          if (hHits[logical] !== undefined) continue;
          if (nz.matchAlias(cell, ALIASES[logical]) !== null) {
            hHits[logical] = ci;
            hTexts[logical] = cell;
            break;
          }
        }
      }
      warnings.push(
        o.hintReason === "detector"
          ? "表头按这一页的结构直接取的第一行（卡片/键值这类，第一行就是列名）"
          : "用的是上一屏锁定过的表头（同一张表，列名按上一屏来）"
      );
      return finish(o.hintIndex, hHits, hTexts, rows, warnings);
    }

    for (let i = 0; i < limit; i++) {
      const row = rows[i] || [];
      const hits = {};
      const texts = {};
      for (let ci = 0; ci < row.length; ci++) {
        const cell = (row[ci] || "").trim();
        if (!cell) continue;
        for (const logical of FIELDS) {
          if (hits[logical] !== undefined) continue;
          const alias = nz.matchAlias(cell, ALIASES[logical]);
          if (alias !== null) {
            hits[logical] = ci;
            texts[logical] = cell;
            break;
          }
        }
      }
      const n = Object.keys(hits).length;
      if (n > 0) cands.push({ i, hits, texts, n });
    }

    // ---- 先过一道"表头必须在数据上面" ----
    // 用户那份 toolbar API 就踩在这里：最后一行是 `name | 名称 | string`，
    // "name" 被模糊匹配成 order_id 的 "number"，于是这一行命中 2 个，
    // 反而压过真正的第 1 行（只命中「说明」1 个）。结果表头取到了最后一行，
    // 一条数据都读不出来。
    const withData = cands.filter((c) => hasDataBelow(rows, c.i));

    // ---- 第 1 层：认出 2 个及以上，取最靠上的 ----
    const strong = withData.filter((c) => c.n >= 2);
    if (strong.length) {
      const c = strong[0];
      return finish(c.i, c.hits, c.texts, rows, warnings);
    }

    // ---- 第 2 层：只认出 1 个，看这行像不像表头，同样取最靠上的 ----
    const one = withData.filter((c) => c.n === 1 && isHeaderish(rows, c.i, limit));
    if (one.length) {
      const bestIdx = one[0].i;
      warnings.push(
        `只认出 1 个列名（「${Object.values(one[0].texts)[0]}」），先按第 ${bestIdx + 1} 行当表头试试`
      );
      return finish(bestIdx, one[0].hits, one[0].texts, rows, warnings);
    }

    // 单行表 / 表头就是最后一行：放宽"下面要有数据"这一条再试一次
    const strongAny = cands.filter((c) => c.n >= 2);
    if (strongAny.length) {
      const c = strongAny[0];
      return finish(c.i, c.hits, c.texts, rows, warnings);
    }

    // ---- 第 3 层：纯结构推断 ----
    const auto = guessHeaderRow(rows, limit);
    if (auto >= 0) {
      const texts = {};
      const hits = {};
      const row = rows[auto] || [];
      for (let ci = 0; ci < row.length; ci++) texts[ci] = (row[ci] || "").trim();
      warnings.push(
        `没认出熟悉的列名，按表格结构把第 ${auto + 1} 行当表头（${previewNames(row)}）`
      );
      return finish(auto, hits, texts, rows, warnings);
    }

    // ---- 第 4 层：反向验证。"这行当表头，下面读得出数据吗？" ----
    // 专治"列名全是年份/数字"的表（科目\年度 | 2025 | 2024 | 2023…）：
    // isHeaderish 里"表头不该全是数字"那一条会把这种表头毙掉，
    // 而它其实是最正常不过的期间表头。
    const struct = firstStructuralHeader(rows, limit);
    if (struct >= 0) {
      const texts = {};
      const hits = {};
      const row = rows[struct] || [];
      for (let ci = 0; ci < row.length; ci++) texts[ci] = (row[ci] || "").trim();
      warnings.push(
        `按表格结构把第 ${struct + 1} 行当表头（${previewNames(row)}）`
      );
      return finish(struct, hits, texts, rows, warnings);
    }

    warnings.push(
      "这份表里没认出表头。请确认前 12 行内有列名行，且列名下面是数据。"
    );
    return { headerIndex: -1, columns: {}, headerTexts: {}, warnings, candidates: [] };
  }

  /** 第 i 行下面还有没有非空行 —— 表头下面必须有数据 */
  function hasDataBelow(rows, i) {
    for (let r = i + 1; r < rows.length; r++) {
      if ((rows[r] || []).some((c) => (c || "").trim())) return true;
    }
    return false;
  }

  /** 一行"像不像表头"：非空列 >=2、格子都短、数字少、下面还有好几列的行 */
  function isHeaderish(rows, i, limit) {
    if (i < 0 || i >= limit) return false;
    const row = rows[i] || [];
    const nonEmpty = row.filter((c) => (c || "").trim());
    if (nonEmpty.length < 2) return false;
    const avgLen = nonEmpty.reduce((s, c) => s + String(c).trim().length, 0) / nonEmpty.length;
    if (avgLen > 12) return false;                      // 表头不会是一长句话
    const digitRatio = nonEmpty.filter((c) => /\d/.test(String(c))).length / nonEmpty.length;
    if (digitRatio > 0.5) return false;                 // 表头里不该全是数字
    for (let r = i + 1; r < Math.min(rows.length, i + 4); r++) {
      const below = (rows[r] || []).filter((c) => (c || "").trim());
      if (below.length >= 2) return true;
    }
    return false;
  }

  /** 没有任何语义线索时，靠"短文本多 + 下一行也多列"挑一行 */
  function guessHeaderRow(rows, limit) {
    let best = -1;
    let bestScore = 0;
    for (let i = 0; i < limit; i++) {
      const row = (rows[i] || []).filter((c) => (c || "").trim());
      if (row.length < 3) continue;
      if (!isHeaderish(rows, i, limit)) continue;
      const digitRatio = row.filter((c) => /\d/.test(String(c))).length / row.length;
      const score = row.length + (1 - digitRatio) * 3;
      if (score > bestScore) {
        bestScore = score;
        best = i;
      }
    }
    return best;
  }

  function nonEmptyCount(row) {
    return (row || []).filter((c) => String(c == null ? "" : c).trim()).length;
  }

  /**
   * 一行"能不能当表头"，从结构上打分。不合格返回 -1。
   *
   * 为什么需要这个：isHeaderish 有一条"表头里不该全是数字"，用来挡住数据行。
   * 但**年份当列名**太常见了（财务指标表：科目\年度 | 2025 | 2024 | 2023…），
   * 那一条直接把第 1 行毙掉，整张表就"没认出表头"。
   *
   * 这里的思路反过来：不猜"这行像不像表头"，而是问"如果它是表头，
   * 下面那一坨能不能顺顺当当地读成数据"。能，就是表头。
   *
   * 判据：
   *   - 非空格 >= 2，每格 <= 16 字，且互不重复（表头列名不该重名）；
   *   - 下面至少 2 行有数据，且列数不比你少太多（挡掉"统计周期：… 维护人：…"这种说明行）；
   *   - 表头有值的列，下面得填得住（非空率 >= 0.4）。
   */
  /** 单元格是否像一个数值/金额，而不是列名 */
  function isValueLikeText(s) {
    let t = nz.toHalfwidth(String(s == null ? "" : s)).replace(/\s+/g, "");
    t = t.replace(/[,，]/g, "");
    return /^[¥$€£]?[（(]?[-+]?(?:\d+\.?\d*|\.\d+)[)）]?(?:%|‰|万亿|千万|百万|亿|万|千|百|元|人民币|块)?$/i.test(t);
  }

  /** 期间类列名：2025 / 2025年 / 2025-12-31 / 2025Q4 / 1月 / Q1 */
  function isPeriodHeaderToken(s) {
    let t = nz.toHalfwidth(String(s == null ? "" : s)).replace(/\s+/g, "");
    t = t.replace(/(报告期|期末|期初|年度|年报|中报|半年报|一季报|三季报|季度)/g, "");
    if (/^(19|20)\d{2}(?:Q[1-4]|[-/.]\d{1,2}(?:[-/.]\d{1,2})?)?$/i.test(t)) return true;
    return /^(?:第?[1-4一二三四]季度?|Q[1-4]|\d{1,2}月)$/i.test(t);
  }

  function isPeriodHeaderRow(cells) {
    const list = (cells || []).map((c) => String(c == null ? "" : c).trim()).filter(Boolean);
    if (list.length < 2) return false;
    return list.slice(1).every(isPeriodHeaderToken);
  }

  /**
   * 这是不是一条“数据行”而不是表头？
   * 典型误判：横向滚动后表头不在 DOM 里，第一行数据
   * 「归母净利润(元) | 1347.78亿 | 1266.07亿 …」被当成列名。
   */
  function isMostlyNumericDataRow(cells) {
    const list = (cells || []).map((c) => String(c == null ? "" : c).trim()).filter(Boolean);
    if (list.length < 3) return false;
    const numeric = list.filter(isValueLikeText).length;
    if (numeric / list.length < 0.6) return false;
    if (isPeriodHeaderRow(list)) return false;
    return true;
  }

  /** 会不会是“值被当成了列名”。年份类列名例外。 */
  function isSuspiciousHeaderCell(s) {
    return isValueLikeText(s) && !isPeriodHeaderToken(s);
  }

  function headerCandidateScore(rows, i, limit) {
    const cells = (rows[i] || []).map((c) => String(c == null ? "" : c).trim());
    const nonEmpty = cells.filter(Boolean);
    if (nonEmpty.length < 2) return -1;

    if (nonEmpty.some((c) => c.length > 16)) return -1;
    if (new Set(nonEmpty).size !== nonEmpty.length) return -1;

    // 一整行全是数字（"1347.78亿 1266.07亿 …"）是数据行，不是表头。
    // 这条挡的是"页面被拆成两半、第一列丢了"的情况：那时扫描从数据行开始，
    // 第一行数据会被当成表头，整张表错位，比读不出来更糟。
    // 例外：这行上面没有任何非空行时放行——真有表头就只写年份的表。
    const allNumeric = nonEmpty.every((c) => /^[¥$€£]?[\d.,%+\-万亿千百]+$/.test(c));
    if (allNumeric) {
      let aboveHasText = false;
      for (let r = 0; r < i; r++) {
        if ((rows[r] || []).some((c) => String(c == null ? "" : c).trim())) aboveHasText = true;
      }
      if (aboveHasText) return -1;
    }

    // 只要这行的大部分单元格像金额/百分比、又不是年份表头，就判为数据行。
    // 这一步专治“横向滚动后表头没读进来，第一条数据被当表头”。
    if (isMostlyNumericDataRow(nonEmpty)) return -1;

    const below = [];
    for (let r = i + 1; r < rows.length && below.length < 20; r++) {
      const rr = rows[r] || [];
      if (!rr.some((c) => String(c == null ? "" : c).trim())) continue;
      below.push(rr);
    }
    if (below.length < 2) return -1;

    const avgCols = below.reduce((s, rr) => s + nonEmptyCount(rr), 0) / below.length;
    if (nonEmpty.length < Math.min(3, Math.ceil(avgCols * 0.5))) return -1;

    const cols = [];
    for (let ci = 0; ci < cells.length; ci++) if (cells[ci]) cols.push(ci);
    let fillSum = 0;
    for (const ci of cols) {
      const filled = below.filter((rr) => String(rr[ci] == null ? "" : rr[ci]).trim()).length;
      fillSum += filled / below.length;
    }
    const fillRate = cols.length ? fillSum / cols.length : 0;
    if (fillRate < 0.4) return -1;

    // 全是数字的列名（年份/月份）轻微扣分，但不否决 —— 这正是要救的那类表
    const numeric = nonEmpty.filter((c) => /^[\d.,%+\-万亿]+$/.test(c)).length;
    return nonEmpty.length + fillRate * 4 - (numeric / nonEmpty.length) * 0.5;
  }

  /** 从上往下找第一行结构上合格的 —— 表头一定在数据上面，越靠上越可信 */
  function firstStructuralHeader(rows, limit) {
    for (let i = 0; i < limit; i++) {
      if (headerCandidateScore(rows, i, limit) > 0) return i;
    }
    return -1;
  }

  function previewNames(row) {
    const names = (row || [])
      .map((c) => String(c || "").trim())
      .filter(Boolean)
      .slice(0, 6);
    return names.join(" / ") || "(空)";
  }

  /**
   * 给每一列算点统计量，用来判断"哪一列可以当对齐用的键"。
   * 判据：大多有值、几乎每行不重复、长度不像一段话。
   */
  function columnStats(rows, headerIdx, ci) {
    let filled = 0;
    let total = 0;
    let lenSum = 0;
    let num = 0;
    const seen = new Set();
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      if (!row.some((c) => (c || "").trim())) continue;
      total++;
      const cell = String(row[ci] == null ? "" : row[ci]).trim();
      if (!cell) continue;
      filled++;
      lenSum += cell.length;
      if (/^-?\d+([.,]\d+)?%?$/.test(cell)) num++;
      seen.add(cell);
    }
    return {
      ci,
      filled,
      total,
      fillRate: total ? filled / total : 0,
      uniqueRate: filled ? seen.size / filled : 0,
      avgLen: filled ? lenSum / filled : 0,
      numRate: filled ? num / filled : 0,
    };
  }

  function nameAt(headerTexts, ci) {
    if (!headerTexts) return "";
    return headerTexts[ci] || (headerTexts.byIndex && headerTexts.byIndex[ci]) || "";
  }

  /** 几列拼起来之后的统计，用来判断"复合键"够不够唯一 */
  function comboStats(rows, headerIdx, cis) {
    let filled = 0;
    let total = 0;
    let lenSum = 0;
    const seen = new Set();
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      if (!row.some((c) => (c || "").trim())) continue;
      total++;
      const parts = cis.map((ci) => String(row[ci] == null ? "" : row[ci]).trim());
      if (!parts.some(Boolean)) continue; // 这几列全空，不算一条
      filled++;
      // 用 \u0001 当分隔，避免 ("a","bc") 和 ("ab","c") 拼成同一个键
      const joined = parts.join("\u0001");
      lenSum += joined.length;
      seen.add(joined);
    }
    return {
      fillRate: total ? filled / total : 0,
      uniqueRate: filled ? seen.size / filled : 0,
      avgLen: filled ? lenSum / filled : 0,
    };
  }

  /**
   * 推断对齐键。返回 { ci, name, reason, candidates } 或 null。
   * 先看列名像不像编号，再看值本身是否"几乎每行都不同"。
   */
  function guessKeyColumn(rows, headerIdx, headerTexts, colCount) {
    const stats = [];
    for (let ci = 0; ci < colCount; ci++) {
      const st = columnStats(rows, headerIdx, ci);
      if (st.filled === 0) continue;
      st.name = (headerTexts && (headerTexts[ci] || headerTexts.byIndex?.[ci])) || "";
      stats.push(st);
    }
    if (!stats.length) return null;

    /**
     * 这一列像不像"名称"（书名/标题/姓名/属性…）。
     *
     * 为什么要单独给分：豆瓣那种卡片列表里，标题会有两条同名（同一本书两个版本），
     * 唯一率 0.95；而「评价人数」每行都不同，唯一率 1.0 —— 只按唯一率排序，
     * 主键就落到评价人数上，预览里整列编号变成 1024、9852 这种数字，
     * 而且评价人数每天都在变，"同一条记录"的身份也跟着变，跨页就会重复。
     */
    const NAME_HINT = /(名称|标题|书名|姓名|品名|项目|属性|参数|事件|方法|name|title)$/i;

    const candidates = stats
      .filter(
        (s) =>
          s.fillRate >= 0.5 &&
          s.avgLen > 0 &&
          // 名称类列本来就长（"书名 / 原名 / 港译 [可播放]"），
          // 拿 40 字卡它会把它排除掉，主键就跑到"价格""评价人数"上去，跨页全对不上
          (s.avgLen <= 40 || (s.name && NAME_HINT.test(String(s.name).trim()) && s.avgLen <= 120))
      )
      .map((s) => ({ index: s.ci, name: s.name, uniqueRate: Number(s.uniqueRate.toFixed(2)) }))
      .slice(0, 20);

    const looksLikeNameColumn = (s) =>
      Boolean(s && s.name && NAME_HINT.test(String(s.name).trim())) && s.numRate <= 0.3;

    const score = (s) =>
      (looksLikeKeyName(s.name) ? 3 : 0) +
      // 名称类只在"几乎每行都不同"时才加分，避免把唯一率只有 0.6 的名称
      // 顶掉真正唯一的编码列
      (looksLikeNameColumn(s) && s.uniqueRate >= 0.9 ? 1.5 : 0) +
      s.uniqueRate * 2 +
      s.fillRate;

    const named = stats.filter(
      (s) => looksLikeKeyName(s.name) && s.uniqueRate >= 0.9 && s.fillRate >= 0.8
    );
    if (named.length) {
      const best = named.sort((a, b) => score(b) - score(a))[0];
      return {
        ci: best.ci,
        name: best.name,
        reason: "列名像是编号，且几乎每行都不同",
        candidates,
      };
    }

    const uniq = stats.filter(
      (s) =>
        s.uniqueRate >= 0.95 &&
        s.fillRate >= 0.9 &&
        // 同 candidates：名称类列允许更长，否则豆瓣的「标题」进不了候选
        (s.avgLen <= 40 || (looksLikeNameColumn(s) && s.avgLen <= 120))
    );
    if (uniq.length) {
      const best = uniq.sort((a, b) => score(b) - score(a))[0];
      return {
        ci: best.ci,
        name: best.name,
        reason: "没有编号列名，但这一列的值几乎每行都不同",
        candidates,
      };
    }

    // ---- 第三层：单列都不唯一，就拼复合键 ----
    // 典型的 API 文档表「参数 | 类型 | 默认值 | 说明」：类型那列全是
    // boolean / string，单看哪一列都有大量重复。但「参数 + 类型」拼起来
    // 通常就唯一了。用户截图里就是被卡在这一步。
    const usable = stats
      .filter((s) => s.fillRate >= 0.6 && s.avgLen > 0 && s.avgLen <= 40)
      .sort((a, b) => a.ci - b.ci);
    const combo = [];
    for (const s of usable) {
      combo.push(s.ci);
      const st = comboStats(rows, headerIdx, combo);
      if (st.fillRate >= 0.8 && st.uniqueRate >= 0.95) {
        const names = combo.map((ci) => nameAt(headerTexts, ci));
        return {
          ci: combo.length === 1 ? combo[0] : combo.slice(),
          name: names.filter(Boolean).join(" + "),
          reason:
            combo.length === 1
              ? "没有编号列名，但这一列的值几乎每行都不同"
              : "单看哪一列都有重复，把这几列拼起来才每行不同",
          candidates,
        };
      }
      if (combo.length >= 3) break;
    }

    // ---- 第三点五层：实在没有唯一列，就挑"最像名称"的那一列 ----
    // API 文档、参数表这类，同一个属性会在 Props / Events / Slots 各段
    // 重复出现（vxe-table 的 toolbar API：size 出现 5 次），属性列唯一率
    // 只有 0.6~0.7，但它确实是这张表里唯一"像名字"的列。
    // 按它对齐 + 重复自动编号（size、size#2），比按行序有信息量得多。
    const namedish = stats
      .filter(
        (s) =>
          s.fillRate >= 0.9 &&
          s.avgLen > 0 &&
          s.avgLen <= 20 &&
          s.uniqueRate >= 0.15 &&
          s.numRate <= 0.3
      )
      .sort(
        (a, b) =>
          b.uniqueRate * 2 + b.fillRate + (b.ci === 0 ? 0.5 : 0) -
          (a.uniqueRate * 2 + a.fillRate + (a.ci === 0 ? 0.5 : 0))
      );
    if (namedish.length) {
      const best = namedish[0];
      return {
        ci: best.ci,
        name: best.name,
        softKey: true,
        reason: "没有哪一列完全唯一，按最像名称的这一列对齐，重复的自动编号",
        candidates,
      };
    }

    // ---- 第四层：连名字都挑不出来，按行序 ----
    // 宁可"按行序对"并明确警告，也好过把整张表读成 0 条 ——
    // 那样用户只会看到一片空白，连自己的表读没读进去都不知道。
    return {
      ci: -1,
      rowOrder: true,
      softKey: true,
      name: "",
      reason: "这张表没有哪一列（或哪几列）是每行都不同的，只能按行序对齐",
      candidates,
    };
  }

  /** 统一出口：补上对齐键推断结果 */
  function finish(headerIdx, hits, texts, rows, warnings) {
    const row = rows[headerIdx] || [];
    const byIndex = {};
    for (let ci = 0; ci < row.length; ci++) byIndex[ci] = (row[ci] || "").trim();
    const headerTexts = Object.assign({}, texts, { byIndex });

    let keyColumn = hits.order_id;
    let keyReason = keyColumn !== undefined ? "表头里有编号列" : "";

    if (keyColumn === undefined) {
      const guess = guessKeyColumn(rows, headerIdx, byIndex, Math.max(row.length, 1));
      const cols = guess ? keyColsOf(guess.ci) : [];
      const rowOrder = !!(guess && guess.rowOrder);
      if (cols.length || rowOrder) {
        keyColumn = guess.ci;
        keyReason = guess.reason;
        // hits.order_id 只留单列口径：复合键时取第一列，行序时给 -1
        hits.order_id = cols.length ? cols[0] : -1;
        texts.order_id = guess.name || (cols.length ? byIndex[cols[0]] || "" : "");
        if (rowOrder) {
          warnings.push(
            "这张表没有哪一列（或哪几列）每行都不同，只能按行序对齐；两边行数或顺序不一致时会误报"
          );
        } else if (cols.length > 1) {
          warnings.push(
            `单列都有重复，改按「${texts.order_id}」这几列拼起来对齐（${guess.reason}）`
          );
        } else {
          warnings.push(
            `按「${texts.order_id || "第" + (cols[0] + 1) + "列"}」这一列对齐（${guess.reason}）`
          );
        }
        return {
          headerIndex: headerIdx, columns: hits, headerTexts, warnings,
          keyColumn, keyReason, keyCols: cols, rowOrder,
          // 复合键也是推断出来的“结构键”，不是真编号；后续必须原文比较，
          // 否则 class-name+string 和 classname+string 会被工单号规则撞成一个。
          softKey: !!guess.softKey || cols.length > 1 || rowOrder,
          candidates: guess.candidates,
        };
      }
      warnings.push("找不到可以用来对齐的列（需要一列每行都不同，比如编号）");
      return {
        headerIndex: headerIdx, columns: hits, headerTexts, warnings,
        keyColumn: -1, keyReason: "", keyCols: [], rowOrder: false,
        candidates: guess ? guess.candidates : [],
      };
    }

    return {
      headerIndex: headerIdx, columns: hits, headerTexts, warnings,
      keyColumn, keyReason, keyCols: keyColsOf(keyColumn), rowOrder: false, candidates: [],
    };
  }

  /** 键的三种形态统一成"列下标数组"：单列 / 复合 / 行序（空数组） */
  function keyColsOf(spec) {
    if (Array.isArray(spec)) return spec.filter((n) => Number.isInteger(n) && n >= 0);
    return Number.isInteger(spec) && spec >= 0 ? [spec] : [];
  }


  /**
   * 把二维表格解析成工单数组。
   * @param {string[][]} rows 整张表（含标题行、表头行）
   * @param {object} opts {scanLimit, source, firstDataRow(null=自动)}
   */
  function parseRows(rows, opts) {
    const o = opts || {};
    const source = o.source || "ledger";
    const scanLimit = o.scanLimit || 12;

    const warnings = [];
    // 调用方已经锁定表头时（rows.headerHint >= 0），按那一行来，不再自动猜
    const head = Number.isInteger(o.headerIndex) && o.headerIndex >= 0
      ? detectHeaderRow(rows, scanLimit, { hintIndex: o.headerIndex, hintReason: o.hintReason })
      : detectHeaderRow(rows, scanLimit);
    warnings.push(...head.warnings);

    const columns = head.columns;
    const headerIdx = head.headerIndex;
    const orders = [];
    const keyCi = head.keyColumn;
    const keyCols = head.keyCols || keyColsOf(keyCi);
    const rowOrder = !!head.rowOrder;
    const byIndex = (head.headerTexts && head.headerTexts.byIndex) || {};
    const keyName = keyCols.length
      ? keyCols.map((ci) => byIndex[ci] || "").filter(Boolean).join(" + ") ||
        keyCols.map((ci) => "第" + (ci + 1) + "列").join(" + ")
      : rowOrder
        ? "行序"
        : "";

    const base = {
      columns,
      headerIndex: headerIdx,
      headerTexts: head.headerTexts,
      warnings,
      keyColumn: keyCi,
      keyColumnName: keyName,
      keyCols,
      rowOrder,
      softKey: !!head.softKey,
      candidates: head.candidates || [],
    };

    if (headerIdx < 0) return Object.assign({ orders }, base);
    if (!keyCols.length && !rowOrder) return Object.assign({ orders }, base);

    const seen = {};
    const dupSeq = {}; // 软键重复时的编号计数器
    const dupNames = []; // 收集重复的键名，最后汇总成一条提示
    const softKey = !!head.softKey;
    let rowSeq = 0; // 行序键按“第几条数据”编号，不按 Excel 物理行号
    const colCount = head.headerTexts && head.headerTexts.byIndex
      ? Object.keys(head.headerTexts.byIndex).length
      : 0;
    const groupRows = [];
    for (let r = headerIdx + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const excelRow = r + 1; // 1-based，和用户在 Excel 里看到的行号一致
      if (!row.some((c) => (c || "").trim())) continue; // 空行

      // 分组小标题：整行只有一格有字（「成长能力指标」「每股指标」）。
      // 财务表、统计表里到处都是这种分段标题，当成数据会读出一堆空记录，
      // 还会把"记录数"虚增一倍。
      if (colCount >= 3 && nonEmptyCount(row) <= 1) {
        if ((row.find((c) => String(c == null ? "" : c).trim()) || "").trim()) {
          groupRows.push(excelRow);
        }
        continue;
      }

      const pick = (logical) => {
        const ci = columns[logical];
        if (ci === undefined || ci >= row.length) return "";
        return (row[ci] || "").trim();
      };

      // 对齐键有三种形态：单列（走 OCR 归一化）/ 复合列 / 行序
      let rawId;
      let orderId;
      if (keyCols.length > 1) {
        // 复合键不归一化：这几列是"名字 + 类型"这种组合，
        // 套用工单号的形近字映射只会把正常文字搅乱
        rawId = keyCols
          .map((ci) => String(row[ci] == null ? "" : row[ci]).trim())
          .filter(Boolean)
          .join(" · ");
        orderId = rawId;
      } else if (keyCols.length === 1) {
        rawId = String(row[keyCols[0]] == null ? "" : row[keyCols[0]]).trim();
        // 软键不是工单号：class-name 和 classname 是两个不同属性，
        // 套用工单号的大小写/连字符归一化会把它们撞成一个。
        orderId = softKey ? rawId : nz.normalizeOrderId(rawId);
      } else {
        // 行序对齐必须从“第一条数据”开始数，不能直接用 Excel 物理行号。
        // 两边标题/说明行数不同很常见，用物理行号会出现台账 @4 对页面 @2、
        // 明明有数据却一条都对不上的情况。
        rowSeq++;
        rawId = String(rowSeq);
        orderId = "@" + rowSeq;
      }
      if (!orderId) continue;

      if (seen[orderId] !== undefined && softKey) {
        // 软键（名称列 / 复合键 / 行序）本来就允许重复：vxe-table 的 size
        // 在 Props、Events、Slots 各段都出现一次，一共 5 个。给后来的加序号，
        // 报告里能分清是哪一个，reconcile 也能按出现顺序各配各的。
        if (dupNames.length < 3 && !dupNames.includes(orderId)) dupNames.push(orderId);
        dupSeq[orderId] = (dupSeq[orderId] || 1) + 1;
        orderId = `${orderId}#${dupSeq[orderId]}`;
        seen[orderId] = excelRow;
      } else if (seen[orderId] !== undefined) {
        warnings.push(
          `台账第${excelRow}行与第${seen[orderId]}行的工单号重复（${rawId}），核对时按两条处理`
        );
      } else {
        seen[orderId] = excelRow;
      }

      orders.push({
        orderId,
        phone: pick("phone"),
        subject: pick("subject"),
        owner: pick("owner"),
        status: pick("status"),
        // 整行原样留着：通用比对不认字段名，只认"这一列的值"。
        // cells 的下标与表头一一对应，配合 columns.pairColumns 就能比任意列。
        cells: (row || []).map((c) => String(c == null ? "" : c).trim()),
        // 单元格只要物理存在于这一行，就算"看过"；空字符串是真实空值。
        observed: (row || []).map(() => true),
        raw: {
          order_id: rawId,
          phone: pick("phone"),
          subject: pick("subject"),
          owner: pick("owner"),
          status: pick("status"),
        },
        source,
        rowIndex: excelRow,
        // 软键：键是从表格结构推出来的（名称列 / 复合 / 行序），不是真编号。
        // 比对时不能对它做工单号那套归一化与形近字匹配。
        softKey,
        confidence: 1.0,
      });
    }

    if (groupRows.length) {
      warnings.push(
        `跳过 ${groupRows.length} 行分段小标题（如第 ${groupRows.slice(0, 3).join("、")} 行），它们不是数据`
      );
    }

    if (dupNames.length) {
      warnings.push(
        `「${keyName}」里有重复值（如 ${dupNames.join("、")}），已自动编号 #2、#3…，按出现顺序配对`
      );
    }

    if (orders.length === 0) {
      warnings.push(`表头下面没有读到数据（「${keyName || "编号"}」这一列是空的？）`);
    }
    return Object.assign({ orders }, base);
  }

  GD.ledger = {
    ALIASES, FIELDS, detectHeaderRow, parseRows, guessKeyColumn, columnStats, looksLikeKeyName,
    isValueLikeText, isPeriodHeaderToken, isPeriodHeaderRow, isMostlyNumericDataRow, isSuspiciousHeaderCell,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.ledger;
})(typeof globalThis !== "undefined" ? globalThis : this);
