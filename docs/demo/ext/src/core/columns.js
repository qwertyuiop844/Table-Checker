/**
 * columns.js —— 通用列配对与逐列比对
 *
 * 这一层解决的问题：**两张表里，哪一列跟哪一列是同一件事？**
 *
 * 老版本把「电话 / 事项 / 负责人 / 状态」四类写死在代码里，换一张表就什么都不比，
 * 只在面板上说一句"这几项不参与比对"——等于什么都没做。
 *
 * 现在的判断顺序（从确定到推断，任何一步都不硬凑）：
 *   1. 同义列名：两边都认出这是同一语义（工单号/状态/电话…）
 *   2. 表头相同：去掉空格、括号备注后完全一致
 *   3. 表头相近：字面相似度 ≥0.78，且两列的值类型一致
 *   4. 内容推断：列名完全不同，但两列的值大量重叠（≥50%）——比如「联络方式」和「手机」
 * 都不满足就不配对，并在面板上说明"这几列没对上，不参与比对"。
 *
 * 配对结果一定要显示给用户（"状态 ↔ 办理状态"）。推断就可能推错，
 * 用户得能一眼看出"不对，它把金额配到单价上了"。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const nz = GD.norm;

  const ROLES = ["order_id", "phone", "subject", "owner", "status"];
  const ROLE_CN = { order_id: "编号", phone: "电话", subject: "事项", owner: "负责人", status: "状态" };

  const DROP_CHARS = /[\s:：*()（）[\]【】<>《》"'`~!@#$%^&_\-+=|\\/,.?;，。；、！？“”‘’]/g;

  // ------------------------------------------------------------ 文本归一化
  /** 全角转半角（中文输入法打出来的数字、字母经常是全角） */
  function toHalf(s) {
    return String(s == null ? "" : s)
      .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, " ");
  }

  /**
   * 表头归一化：全角转半角、去掉括号里的备注（「金额（元）」→「金额」）、
   * 去掉标点空格、转小写。
   */
  function normHeader(s) {
    let t = toHalf(s);
    t = t.replace(/[（(\[【][^）)\]】]{0,12}[）)\]】]/g, "");
    return t.toLowerCase().replace(DROP_CHARS, "");
  }

  // 期间表头里允许出现的词：2025年报 / 2025年度 / 2025半年报 / 2025Q4
  const PERIOD_WORDS = /(年度|年报|中报|半年报|一季报|三季报|季度|报告期|期末|期初)/g;

  /**
   * 把表头读成「哪个期间」。读不出来返回 null。
   *
   * 为什么需要这个：页面上财务表的列名是 `2025-12-31`，台账里写的却是 `2025`，
   * 字面完全不像，靠"列名相近"永远配不上，只能退到"按内容重叠猜"，
   * 24 个年份里往往只猜到一半。它们其实是同一件事。
   *
   * 判据故意收得很紧：除了年、月、日、Q、剩下的必须只有分隔符。
   * 这样 `营业收入2025` 这种带业务词的列名不会被当成期间，
   * 否则一个"按年份分列"的普通表就可能被错配。
   *
   * @returns {{year:number, month:(number|null)}|null}
   */
  function periodOf(name) {
    let t = toHalf(String(name == null ? "" : name)).replace(/\s+/g, "");
    if (!t) return null;
    t = t.replace(PERIOD_WORDS, "");

    const ym = t.match(/(19|20)\d{2}/);
    if (!ym) return null;
    // 一个表头里出现两个年份（「2025-2026」）是区间，不是某一期，不猜
    if ((t.match(/(19|20)\d{2}/g) || []).length !== 1) return null;
    // 年份之外还有别的字（「华东2025」「2025年营收」）→ 不当期间处理
    if (/[^\d年月日\-/.Qq]/.test(t)) return null;

    const year = Number(ym[0]);
    let month = null;
    const after = t.slice(ym.index + 4);
    const mm = after.match(/^[-/年.]?(\d{1,2})(?!\d)/);
    if (mm) {
      const n = Number(mm[1]);
      if (n >= 1 && n <= 12) month = n;
    }
    return { year, month };
  }

  /** 值归一化：只做全角、空白、大小写层面的处理，不动内容 */
  function normText(s) {
    return toHalf(s)
      .replace(/\s+/g, "")
      .toLowerCase()
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "");
  }

  function hasPct(s) {
    return /[%％]$/.test(String(s == null ? "" : s).trim());
  }

  /**
   * 数值解析："1,234.50" / "￥1200" / "85%" / "1347.78亿" / "1.05万亿" → number；不是数字返回 null
   *
   * 单位换算是后加的：财务、统计类的表几乎都写「1347.78亿」「1.05万亿」，
   * 不换算的话 parseNum 直接返回 null，这一列被判成"文字"，
   * 于是「1347.78亿」和「134778000000」永远不相等 —— 比对结果全是假差异。
   */
  const AMOUNT_UNIT = { 万亿: 1e12, 千万: 1e7, 百万: 1e6, 亿: 1e8, 万: 1e4, 千: 1e3 };

  function parseNum(s) {
    let t = normText(s).replace(/[¥$€£,]/g, "");
    t = t.replace(/[%％]$/, "");

    // 剥后缀：元 / 亿 / 万元 / 万亿元… 可能叠着写，最多剥三层；
    // 再剥计数后缀：页面常写「2314人评价」「1.2万人看过」，台账只写 2314。
    // 不剥的话，逐字照抄的那一路（视觉兜底）会变成一片假差异——
    // 实测 50 条里有 12 条是这么来的，全被当成"值不一致"。
    // 两种后缀交替剥（「1.2万人」是先剥人再剥万），所以放在同一个循环里。
    let mul = 1;
    for (let guard = 0; guard < 4; guard++) {
      const a = t.match(/(万亿|千万|百万|亿|万|千|元|人民币|块)$/);
      if (a) {
        if (AMOUNT_UNIT[a[1]]) mul *= AMOUNT_UNIT[a[1]];
        t = t.slice(0, t.length - a[1].length);
        continue;
      }
      const c = t.match(/(人评价|人评分|人关注|人看过|人付款|人购买|条评价|条|次|人|收藏|观看|播放|浏览|销量)$/);
      if (c) {
        t = t.slice(0, t.length - c[1].length);
        continue;
      }
      break;
    }

    if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
    const n = Number(t) * mul;
    return Number.isFinite(n) ? n : null;
  }

  /**
   * 两个数是否相等。
   *
   * 不能只写 |x-y| < 1e-6：亿级数字换算过来是 1.3e11 量级，
   * 浮点乘法天生带零点几的误差（1347.78 * 1e8 ≈ 134777999999.99998），
   * 用绝对容差会把它们判成"不相等"。
   */
  function numEqual(x, y) {
    if (x === y) return true;
    const d = Math.abs(x - y);
    return d < 1e-6 || d <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
  }

  /**
   * 日期解析：2026-11-28 / 2026/11/28 / 2026.11.28 / 2026年11月28日 / 20261128，
   * 带时间的（2026-11-28 14:30）会单独记下时间，比较时两边都有时间才比时间。
   */
  function parseDate(s) {
    let raw = String(s == null ? "" : s).trim();
    if (!raw) return null;

    let time = "";
    const parts = raw.split(/[\sT]+/);
    if (parts.length > 1 && /\d{1,2}:\d{2}/.test(parts[1])) {
      time = (parts[1].match(/\d{1,2}:\d{2}/) || [""])[0];
      raw = parts[0];
    }

    const t = normText(raw);
    let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})日?$/);
    if (!m) m = t.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日?$/);
    if (!m) m = t.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (!m) return null;

    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1900 || y > 2200) return null;

    const pad = (n) => String(n).padStart(2, "0");
    const day = `${y}-${pad(mo)}-${pad(d)}`;
    return { y, m: mo, d, time, day, key: time ? `${day} ${time}` : day };
  }

  // -------------------------------------------------------------- 值类型
  /**
   * 值类型决定"怎么算相等"：
   *   number / date / phone / code → 必须完全一致（差一个字符就是差）
   *   short / long               → 允许极小差异（识别或录入的噪声）
   */
  function inferType(vals) {
    const v = (vals || []).filter((x) => String(x == null ? "" : x).trim());
    if (!v.length) return "empty";

    const n = v.length;
    const phoneN = v.filter((x) => /^1[3-9]\d{9}$/.test(normText(x).replace(/\D/g, ""))).length;
    const dateN = v.filter((x) => parseDate(x)).length;
    const numN = v.filter((x) => parseNum(x) !== null).length;
    const leadZero = v.some((x) => /^0\d+$/.test(normText(x).replace(/[,，]/g, "")));
    const avgLen = v.reduce((s, x) => s + String(x).length, 0) / n;

    if (phoneN / n >= 0.8) return "phone";
    if (dateN / n >= 0.8) return "date";
    // 001 / 007 这种带前导零的编号不能按数字比，否则 001 和 1 会被当成一样
    if (numN / n >= 0.8 && !leadZero) return "number";
    if (leadZero && avgLen <= 24) return "code";
    return avgLen <= 12 ? "short" : "long";
  }

  function typeCompatible(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const loose = { short: 1, code: 1 };
    return Boolean(loose[a] && loose[b]);
  }

  /** 这一列是不是"每行一个唯一编号"，用来找对齐键（与 ledger.guessKeyColumn 配合） */
  function looksLikeKeyName(text) {
    const L = GD.ledger;
    return L && L.looksLikeKeyName ? L.looksLikeKeyName(text) : false;
  }

  // --------------------------------------------------------------- 语义角色
  function aliasesOf(role) {
    const L = GD.ledger;
    return (L && L.ALIASES && L.ALIASES[role]) || [];
  }

  /** 表头属于哪一类语义（phone/status/…），认不出返回 null */
  function roleOf(header) {
    const t = normHeader(header);
    if (!t) return null;
    for (const role of ROLES) {
      const aliases = aliasesOf(role);
      if (aliases.length && nz.matchAlias(header, aliases) !== null) {
        // 编号类不参与"按语义比内容"：编号就是对齐用的键，比它等于比配对本身
        return role === "order_id" ? null : role;
      }
    }
    return null;
  }

  // ------------------------------------------------------------- 列元信息
  function uniqSamples(vals, limit) {
    const seen = new Set();
    const out = [];
    for (const v of vals) {
      const k = normText(v);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(v);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * 给一张表算每列的名字、类型、样本值。
   * @param {string[][]} rows 整张表（含表头行）
   * @param {number} headerIdx 表头行下标
   * @param {object} opts {width}
   */
  function columnMeta(rows, headerIdx, opts) {
    const o = opts || {};
    if (headerIdx < 0) return [];

    const head = rows[headerIdx] || [];
    let width = Math.max(head.length, o.width || 0);
    // 表头行可能比数据行短（合并单元格），按数据行补足
    for (let r = headerIdx + 1; r < Math.min(rows.length, headerIdx + 30); r++) {
      width = Math.max(width, (rows[r] || []).length);
    }

    const meta = [];
    for (let ci = 0; ci < width; ci++) {
      const name = String(head[ci] || "").trim().replace(/\s+/g, " ");
      const vals = [];
      for (let r = headerIdx + 1; r < rows.length; r++) {
        const rr = rows[r] || [];
        if (!rr.some((c) => String(c == null ? "" : c).trim())) continue;
        const v = String(rr[ci] == null ? "" : rr[ci]).trim();
        if (v) vals.push(v);
      }
      meta.push({
        ci,
        name,
        role: roleOf(name),
        type: inferType(vals),
        filled: vals.length,
        uniqueRate: vals.length ? new Set(vals.map(normText)).size / vals.length : 0,
        samples: uniqSamples(vals, 12),
        values: vals.length > 600 ? vals.slice(0, 600) : vals,
      });
    }
    return meta;
  }

  // --------------------------------------------------------------- 列配对
  /** 两组值里有多少是重叠的（用于"列名不认识，但内容是同一列"） */
  function overlap(aVals, bVals) {
    const A = new Set((aVals || []).map(normText).filter(Boolean));
    const B = new Set((bVals || []).map(normText).filter(Boolean));
    if (A.size < 3 || B.size < 3) return 0;
    let hit = 0;
    for (const x of A) if (B.has(x)) hit++;
    return hit / Math.min(A.size, B.size);
  }

  /**
   * 把系统页面的列和台账的列配起来。
   * @param {Array} sysMeta columnMeta 结果
   * @param {Array} ledMeta columnMeta 结果
   * @param {object} opts {sysKeyCi, ledKeyCi, forced}
   *   forced: [{sysCi, ledCi}] 用户手动点选的配对，优先级最高。
   *           自动推断再准也会错，配错了必须有一条"人说了算"的路，
   *           否则用户只能来报 bug，等他修完再发版。
   * @returns {{pairs:Array, sysOnly:Array, ledOnly:Array}}
   */
  function pairColumns(sysMeta, ledMeta, opts) {
    const o = opts || {};
    // 对齐键可能是单列，也可能是复合键（数组）。复合键的每一列都已被拿去
    // 配对记录行，不能再次参与内容比对，否则会把“配对依据”误报成差异。
    const keySet = (v) => new Set(
      (Array.isArray(v) ? v : [v]).filter((ci) => Number.isInteger(ci) && ci >= 0)
    );
    const sysKeys = keySet(o.sysKeyCi);
    const ledKeys = keySet(o.ledKeyCi);

    const sys = (sysMeta || []).filter((c) => !sysKeys.has(c.ci) && c.name && c.type !== "empty");
    const led = (ledMeta || []).filter((c) => !ledKeys.has(c.ci) && c.name && c.type !== "empty");
    const usedSys = new Set();
    const usedLed = new Set();
    const pairs = [];

    const take = (s, l, how) => {
      usedSys.add(s.ci);
      usedLed.add(l.ci);
      pairs.push({
        sysCi: s.ci,
        ledCi: l.ci,
        sysName: s.name,
        ledName: l.name,
        // 只有两边都认得出是同一语义时才按语义规则比。
        // 一边是「负责人」、另一边是「保管人」这种，看起来像但没认出来，
        // 交给通用规则；否则按语义比会去读系统侧的 owner 字段，而它根本不存在。
        role: s.role && l.role && s.role === l.role ? s.role : null,
        type: s.type || l.type,
        how,
      });
    };

    // ---- 0. 用户手动接管：只比清单里的列，不再自动补 ----
    // 为什么不"先放手动、再让自动填剩下的"：那样用户把「库存数量」改指到「物料名称」时，
    // 原来占着「物料名称」的那一列会先被放进清单、导致这次修改被静默忽略；
    // 而被挤开的那列又会被自动配到别处，凭空多出一条谁也没要求的配对。
    // 用户既然打开了「调整」，就该看到自己写的那张清单，一列不多一列不少。
    const forcedIn = Array.isArray(o.forced) ? o.forced.filter(Boolean) : [];
    if (forcedIn.length) {
      // 用户真改过的那几行优先占位；其余行照原样保留，冲突的按顺序让位
      const ordered = forcedIn
        .filter((f) => f.how === "手动指定")
        .concat(forcedIn.filter((f) => f.how !== "手动指定"));
      for (const f of ordered) {
        const s = sys.find((c) => c.ci === f.sysCi);
        const l = led.find((c) => c.ci === f.ledCi);
        if (!s || !l) continue;
        if (usedSys.has(s.ci) || usedLed.has(l.ci)) continue;
        take(s, l, f.how || "手动指定");
      }
      pairs.sort((a, b) => a.sysCi - b.sysCi);
      return {
        pairs,
        sysOnly: sys.filter((c) => !usedSys.has(c.ci)).map((c) => ({ name: c.name, type: c.type })),
        ledOnly: led.filter((c) => !usedLed.has(c.ci)).map((c) => ({ name: c.name, type: c.type })),
      };
    }

    // ---- 1. 同义列名（两边都认得出是同一类字段）----
    for (const s of sys) {
      if (!s.role || usedSys.has(s.ci)) continue;
      const cands = led.filter((l) => l.role === s.role && !usedLed.has(l.ci));
      if (!cands.length) continue;
      const exact = cands.find((l) => normHeader(l.name) === normHeader(s.name));
      take(s, exact || cands[0], "同义列名");
    }

    // ---- 2. 表头去掉备注后完全相同 ----
    for (const s of sys) {
      if (usedSys.has(s.ci)) continue;
      const key = normHeader(s.name);
      const hit = led.find((l) => !usedLed.has(l.ci) && normHeader(l.name) === key);
      if (hit) take(s, hit, "表头相同");
    }

    // ---- 2.4 同一期（年月都对得上）：页面「2026年4月」↔ 台账「2026-04-01」 ----
    // 统计局、财务那种按月分列的表，两边说的本来就是同一个月，只是写法不同：
    // 网页表头写「2026年4月」，Excel 表头存的是日期（显示成 2026年4月，读出来是 2026-04-01）。
    // 字面相似度几乎是 0，按内容重叠也猜不到（数值本来就该不一样），
    // 于是整片期间列全都配不上 —— 表现就是"只对上了行，一格内容都没比"。
    //
    // 只在**同期两边各只有一列**时才配：台账真按日列（2026-04-01、2026-04-02…）
    // 时不猜，免得把 1 号那列配给整月。
    {
      const periodKeyOf = (c) => {
        const p = periodOf(c.name);
        if (!p || p.month == null) return null;
        return `${p.year}-${p.month < 10 ? "0" : ""}${p.month}`;
      };
      const tally = (list, used) => {
        const m = new Map();
        for (const c of list) {
          if (used.has(c.ci)) continue;
          const k = periodKeyOf(c);
          if (!k) continue;
          m.set(k, (m.get(k) || 0) + 1);
        }
        return m;
      };
      const sysTally = tally(sys, usedSys);
      const ledTally = tally(led, usedLed);

      for (const s of sys) {
        if (usedSys.has(s.ci)) continue;
        const k = periodKeyOf(s);
        if (!k) continue;
        if (sysTally.get(k) !== 1 || ledTally.get(k) !== 1) continue;
        const l = led.find((c) => !usedLed.has(c.ci) && periodKeyOf(c) === k);
        if (!l) continue;
        if (!typeCompatible(s.type, l.type)) continue;
        const [y, mo] = k.split("-");
        take(s, l, `同一期间（${y} 年 ${Number(mo)} 月）`);
      }
    }

    // ---- 2.5 同一期间：2025-12-31 ↔ 2025 / 2025年 / 2025年报 ----
    // 这一条专治"页面按季度出列、台账按年记"。只在**台账那边一年只有一列**时才用，
    // 台账自己有好几列同一年（比如季度台账）就不知道配哪个了，宁可不动。
    // 页面那边同一年有多列时（季报），只认 12 月那一列 —— 年报才跟年度台账可比。
    {
      const byYear = (list, used) => {
        const m = new Map();
        for (const c of list) {
          if (used.has(c.ci)) continue;
          const p = periodOf(c.name);
          if (!p) continue;
          if (!m.has(p.year)) m.set(p.year, []);
          m.get(p.year).push({ c, month: p.month });
        }
        return m;
      };
      const sysYear = byYear(sys, usedSys);
      const ledYear = byYear(led, usedLed);

      for (const [year, sysList] of sysYear) {
        const ledList = ledYear.get(year);
        if (!ledList || ledList.length !== 1) continue;
        const ledOne = ledList[0];
        if (usedLed.has(ledOne.c.ci)) continue;
        if (!typeCompatible(sysList[0].c.type, ledOne.c.type)) continue;

        let pick = null;
        if (sysList.length === 1) {
          pick = sysList[0];
        } else {
          const dec = sysList.filter((x) => x.month === 12);
          if (dec.length === 1) pick = dec[0];
        }
        if (!pick) continue;
        take(pick.c, ledOne.c, `同一期间（${year} 年）`);
      }
    }

    // ---- 3. 表头相近 + 类型一致 ----
    for (const s of sys) {
      if (usedSys.has(s.ci)) continue;
      let best = null;
      let bestSim = 0;
      for (const l of led) {
        if (usedLed.has(l.ci)) continue;
        if (!typeCompatible(s.type, l.type)) continue;
        const sim = nz.similarity(normHeader(s.name), normHeader(l.name));
        if (sim > bestSim) {
          bestSim = sim;
          best = l;
        }
      }
      if (best && bestSim >= 0.78) take(s, best, "表头相近");
    }

    // ---- 4. 列名完全不同，但值大量重叠（按内容推断）----
    for (const s of sys) {
      if (usedSys.has(s.ci)) continue;
      if (s.type === "long") continue; // 长文本列按内容配风险太大，不猜
      let best = null;
      let bestOv = 0;
      for (const l of led) {
        if (usedLed.has(l.ci)) continue;
        if (!typeCompatible(s.type, l.type)) continue;
        const ov = overlap(s.values, l.values);
        if (ov > bestOv) {
          bestOv = ov;
          best = l;
        }
      }
      if (best && bestOv >= 0.5) take(s, best, "按内容推断");
    }

    pairs.sort((a, b) => a.sysCi - b.sysCi);

    return {
      pairs,
      sysOnly: sys.filter((c) => !usedSys.has(c.ci)).map((c) => ({ name: c.name, type: c.type })),
      ledOnly: led.filter((c) => !usedLed.has(c.ci)).map((c) => ({ name: c.name, type: c.type })),
    };
  }

  // ------------------------------------------------------------- 值比对
  // 短文本允许的相似度下限：只容忍标点、空格的差异，不给人名/部门名留"差不多就行"
  // 0.9 的由来：「生产部」vs「生产一部」= 0.857，这是一次真实的改名，必须报出来
  const TEXT_SIM_SHORT = 0.9;
  // 长文本（诉求、备注、说明）措辞常被压缩，放宽一些；0.5 相当于"一半以上内容相同"
  const TEXT_SIM_LONG = 0.5;

  /**
   * 比两个值。
   * @returns {{equal:boolean, sim:number, how:string}}
   */
  function compareValues(a, b, type) {
    const A = String(a == null ? "" : a).trim();
    const B = String(b == null ? "" : b).trim();

    if (!A && !B) return { equal: true, sim: 1, how: "both_empty" };
    if (!A || !B) return { equal: false, sim: 0, how: "one_empty" };

    const na = normText(A);
    const nb = normText(B);
    if (na === nb) return { equal: true, sim: 1, how: "exact" };

    // 数字：1,200 = 1200 = ¥1200 = 1347.78亿；但 1200 ≠ 1201
    if (type === "number") {
      const x = parseNum(A);
      const y = parseNum(B);
      if (x !== null && y !== null) {
        const pa = hasPct(A);
        const pb = hasPct(B);
        // 一边写百分比一边写小数（6.45% ≡ 0.0645）也能对上；
        // 但 6.45% 和 6.45 不是一回事，不能判等。
        const eq = pa === pb ? numEqual(x, y) : numEqual(pa ? x / 100 : x, pb ? y / 100 : y);
        if (eq) return { equal: true, sim: 1, how: "number" };
        return { equal: false, sim: nz.similarity(na, nb), how: "number" };
      }
    }

    // 日期：2026-11-28 = 2026/11/28 = 2026年11月28日
    if (type === "date") {
      const x = parseDate(A);
      const y = parseDate(B);
      if (x && y) {
        const useTime = Boolean(x.time && y.time);
        const same = useTime ? x.key === y.key : x.day === y.day;
        return same
          ? { equal: true, sim: 1, how: "date" }
          : { equal: false, sim: 0, how: "date" };
      }
    }

    // 电话、编码：差一个字符就是差，不做模糊
    if (type === "phone" || type === "code") {
      return { equal: false, sim: nz.similarity(na, nb), how: "exact_only" };
    }

    // 状态：办理中 = 处理中 = 在办
    if (nz.statusEquivalent(A, B, nz.DEFAULT_STATUS_EQUIVALENCE)) {
      return { equal: true, sim: 1, how: "status" };
    }

    const sim = nz.similarity(na, nb);
    const th = type === "long" ? TEXT_SIM_LONG : TEXT_SIM_SHORT;
    return sim >= th
      ? { equal: true, sim, how: "fuzzy" }
      : { equal: false, sim, how: "text" };
  }

  // --------------------------------------------------------------- 描述
  /**
   * 给用户看的一句话："库存数量 ↔ 库存数量、单价（元） ↔ 单价"
   *
   * 两边都写出来，哪怕名字一样。只写一遍的话，
   * 「物料名称、规格型号 ↔ 规格、库存数量」这种串读不清谁跟谁配对。
   */
  function describePairs(pairs, limit) {
    const lim = limit || 8;
    const arr = (pairs || []).map((p) => `${p.ledName} ↔ ${p.sysName}`);
    if (arr.length <= lim) return arr.join("、");
    return arr.slice(0, lim).join("、") + ` 等 ${arr.length} 列`;
  }

  GD.columns = {
    toHalf,
    normHeader,
    normText,
    parseNum,
    parseDate,
    inferType,
    typeCompatible,
    periodOf,
    roleOf,
    columnMeta,
    pairColumns,
    compareValues,
    describePairs,
    overlap,
    looksLikeKeyName,
    ROLES,
    ROLE_CN,
    TEXT_SIM_SHORT,
    TEXT_SIM_LONG,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.columns;
})(typeof globalThis !== "undefined" ? globalThis : this);
