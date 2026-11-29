/**
 * reconcile.js —— 核对引擎（Python 版 app/core/reconcile.py 的移植）
 *
 * 业务上用户只关心三件事：
 *   1. 系统里有、台账里没有  → 漏录（该补）
 *   2. 台账里有、系统里没有  → 忘删（该删）
 *   3. 两边都有但对不上      → 忘标注 / 状态没更新（该改）
 *
 * 工程上最难的不是分类，而是**别造假差异**。三条硬规则：
 *   规则A 屏幕侧空值不等于差异（认不出来就说认不出来，不报"状态不一致"）
 *   规则B 状态按语义等价比较（办理中 = 处理中）
 *   规则C 拿不准就交给人（0.60~0.85 不硬判，只做交叉提示，两条都照常报）
 *
 * 规则C 是踩过坑的：早先版本把存疑配对当匹配消费掉，结果一条真正漏录的
 * 工单被错配到一条无关旧单上，"漏录"和"忘删"同时消失——正好把用户最
 * 关心的两类问题藏了起来。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const nz = GD.norm;

  const DIFF_MISSING_IN_LEDGER = "missing_in_ledger";
  const DIFF_MISSING_IN_SYSTEM = "missing_in_system";
  const DIFF_FIELD_MISMATCH = "field_mismatch";
  const DIFF_AMBIGUOUS = "ambiguous";

  const DIFF_KIND_LABELS = {
    missing_in_ledger: "漏录",
    missing_in_system: "忘删",
    field_mismatch: "忘标注",
    ambiguous: "存疑",
  };

  const KIND_ORDER = {
    missing_in_ledger: 0,
    missing_in_system: 1,
    field_mismatch: 2,
    ambiguous: 3,
  };

  /** 与 app/config.py 的 DEFAULTS["reconcile"] 保持一致 */
  const RECONCILE_DEFAULTS = {
    fuzzy_order_id_threshold: 0.85,
    fuzzy_subject_threshold: 0.62,
    ambiguous_zone: [0.6, 0.85],
    compare_fields: ["status", "owner", "subject", "phone"],
    status_equivalence: {
      处理中: ["办理中", "处理中", "进行中", "在办"],
      已办结: ["已办结", "办结", "已完成", "完成", "已归档", "归档"],
      待处理: ["待处理", "未处理", "待受理", "待办"],
      已提交: ["已提交", "已上报", "已报送", "提交"],
    },
  };

  function cfgSection(cfg) {
    const merged = Object.assign({}, RECONCILE_DEFAULTS);
    if (cfg) {
      for (const k of Object.keys(cfg)) {
        if (!k.startsWith("_")) merged[k] = cfg[k];
      }
    }
    return merged;
  }

  // 交叉提示要求的最低事项相似度。取 0.35 和"明显不是一回事"的判据一致：
  // 路灯损坏 vs 上月路灯维修 = 0.4（该提示），路灯损坏 vs 退耕还林 = 0.0（不该提示）。
  const HINT_SUBJECT_MIN = 0.35;

  const statusEq = (cfg) => cfg.status_equivalence || nz.DEFAULT_STATUS_EQUIVALENCE;

  const val = (o, name) => String((o && o[name]) || "").trim();

  /** 单元格取值：优先按列下标（通用比对用），退回字段名（老数据用） */
  const cellAt = (o, ci) => {
    if (!o || ci == null || ci < 0) return "";
    const arr = o.cells;
    if (!arr || ci >= arr.length) return "";
    return String(arr[ci] == null ? "" : arr[ci]).trim();
  };

  const clip = (s, n) => {
    const t = String(s == null ? "" : s).trim();
    const lim = n || 26;
    return t.length > lim ? t.slice(0, lim) + "…" : t;
  };

  /**
   * 一条记录的一句话摘要（用于"漏录/忘删"的卡片文字）。
   * 有事项就写事项；换一张表没有"事项"这种列，就用这一行里第一段像内容的文字。
   */
  function brief(o, n) {
    if (!o) return "";
    const lim = n || 22;
    const subj = String(o.subject || "").trim();
    if (subj) return subj.slice(0, lim);
    const cells = o.cells || [];
    for (const c of cells) {
      const t = String(c == null ? "" : c).trim();
      if (t.length >= 2) return t.slice(0, lim);
    }
    return "";
  }

  /** 按语义角色比较一个字段（老规则：状态按等价、负责人松一点、电话严格） */
  function compareRole(sysO, ledO, f, eq) {
    const sv = val(sysO, f);
    const lv = val(ledO, f);

    // 规则A：屏幕侧空 → 没认出来，不算差异
    if (!sv) return { delta: null, unreadable: Boolean(lv) };

    if (f === "status") {
      if (!lv) return { delta: { name: "status", systemValue: sv, ledgerValue: "", similarity: 0 }, unreadable: false };
      if (nz.statusEquivalent(sv, lv, eq)) return { delta: null, unreadable: false };
      return {
        delta: {
          name: "status",
          systemValue: sv,
          ledgerValue: lv,
          similarity: nz.similarity(nz.canonicalStatus(sv, eq), nz.canonicalStatus(lv, eq)),
        },
        unreadable: false,
      };
    }

    if (f === "owner") {
      if (!lv) return { delta: { name: "owner", systemValue: sv, ledgerValue: "", similarity: 0 }, unreadable: false };
      const a = nz.normalizeOwner(sv);
      const b = nz.normalizeOwner(lv);
      if (a === b) return { delta: null, unreadable: false };
      const sim = nz.similarity(a, b);
      // 人名短，识别又常错一字（赵春梅/赵香梅）。低于 0.6 才算真不一致。
      if (sim >= 0.6) return { delta: null, unreadable: false };
      return { delta: { name: "owner", systemValue: sv, ledgerValue: lv, similarity: sim }, unreadable: false };
    }

    if (f === "phone") {
      const pp = nz.normalizePhone(sv);
      const lp = nz.normalizePhone(lv);
      if (pp.length < 7 || lp.length < 7) return { delta: null, unreadable: true }; // 位数不全，多半是识别残片
      if (pp === lp) return { delta: null, unreadable: false };
      return {
        delta: { name: "phone", systemValue: sv, ledgerValue: lv, similarity: nz.similarity(pp, lp) },
        unreadable: false,
      };
    }

    if (f === "subject") {
      if (!lv) return { delta: null, unreadable: false };
      const sim = nz.similarity(sv, lv);
      // 事项文本最长、噪声最大，只有"明显不是一回事"才报
      if (sim >= 0.35) return { delta: null, unreadable: false };
      return { delta: { name: "subject", systemValue: sv, ledgerValue: lv, similarity: sim }, unreadable: false };
    }

    return { delta: null, unreadable: false };
  }

  /**
   * 比较一条配对上的记录。
   *
   * 两种模式：
   *   传入 columnPairs → 按"系统第几列 ↔ 台账第几列"逐列比，比哪些列由列配对结果决定；
   *   不传 → 沿用老的四类字段（桌面版/一致性测试走这条，行为一点不变）。
   *
   * @returns {{deltas: Array, unreadable: string[]}}
   */
  function comparePair(sysO, ledO, cfg, pairs) {
    const c = cfgSection(cfg);
    const eq = statusEq(c);
    const deltas = [];
    const unreadable = [];

    // 空数组代表“这是通用模式，但一列都没配上”，必须真的不比。
    // 不能退回老四字段，否则两张毫不相关的表也会悄悄比状态/负责人。
    if (Array.isArray(pairs)) {
      const cols = GD.columns;
      for (const p of pairs) {
        if (p.role) {
          const r = compareRole(sysO, ledO, p.role, eq);
          if (r.delta) deltas.push(Object.assign({ header: p.sysName }, r.delta));
          if (r.unreadable) unreadable.push(p.sysName);
          continue;
        }

        const sv = cellAt(sysO, p.sysCi);
        const lv = cellAt(ledO, p.ledCi);

        // 规则A 同样适用于任意列：屏幕侧空 → 没认出来，不报差异
        if (!sv) {
          if (lv) unreadable.push(p.sysName);
          continue;
        }
        if (!lv) {
          deltas.push({
            name: "custom",
            header: p.sysName,
            type: p.type,
            how: "one_empty",
            systemValue: sv,
            ledgerValue: "",
            similarity: 0,
          });
          continue;
        }

        const r = cols.compareValues(sv, lv, p.type);
        if (!r.equal) {
          deltas.push({
            name: "custom",
            header: p.sysName,
            type: p.type,
            how: r.how,
            systemValue: sv,
            ledgerValue: lv,
            similarity: r.sim,
          });
        }
      }
      return { deltas, unreadable };
    }

    const fields = c.compare_fields || ["status", "owner", "subject", "phone"];
    for (const f of fields) {
      const r = compareRole(sysO, ledO, f, eq);
      if (r.delta) deltas.push(r.delta);
      if (r.unreadable) unreadable.push(f);
    }
    return { deltas, unreadable };
  }

  /**
   * 两个工单的匹配得分（0~1）与依据。
   *   工单号一致/高度相似 → 硬证据
   *   电话相同 + 事项相近 → 较强证据，但工单号不同就意味着至少一边录错了，
   *                        只能认成"疑似同一条"，必须提示用户改号
   */
  function matchScore(sysO, ledO, cfg) {
    // 软键是推断出来的名字，相似度不能信：class-name 与 classname 归一化后
    // 完全一样，可它们是两个属性。软键只认原文完全相同。
    if (sysO.softKey || ledO.softKey) {
      const same = String(sysO.orderId || "") === String(ledO.orderId || "");
      return same ? { score: 1.0, why: "id_exact" } : { score: 0, why: "soft_key_mismatch" };
    }

    const sid = nz.idSimilarity(sysO.orderId, ledO.orderId);
    if (sid >= 0.999) return { score: 1.0, why: "id_exact" };

    const sp = nz.normalizePhone(sysO.phone);
    const lp = nz.normalizePhone(ledO.phone);
    const samePhone = Boolean(sp) && sp === lp && sp.length >= 7;
    const subjSim = nz.similarity(sysO.subject, ledO.subject);

    if (samePhone && subjSim >= Number(cfg.fuzzy_subject_threshold)) {
      return { score: Math.max(sid, 0.88), why: "phone_subject" };
    }
    // 工单号只允许「形近字符」层面的模糊（0/O、1/I…）。
    // 只差一位数字的两个号是两张不同的单，不能当匹配消费掉——
    // 否则会拿无关的旧单去比状态，把「漏录」硬说成「忘标注」。
    if (sid >= Number(cfg.fuzzy_order_id_threshold) && nz.idConfusableOnly(sysO.orderId, ledO.orderId)) {
      return { score: sid, why: "id_fuzzy" };
    }
    return { score: sid, why: "id_weak" };
  }

  /**
   * 核对主入口。纯函数，不碰 IO、不碰 UI。
   *
   * opts: {cfg, deferMissingInSystem, ledgerPath, ledgerSheet}
   */
  function reconcile(systemOrders, ledgerOrders, opts) {
    const t0 = Date.now();
    const o = opts || {};
    const cfg = cfgSection(o.cfg);
    const eq = statusEq(cfg);
    const ambLo = Number((cfg.ambiguous_zone || [0.6, 0.85])[0]);
    const ambHi = Number((cfg.ambiguous_zone || [0.6, 0.85])[1]);
    const defer = Boolean(o.deferMissingInSystem);
    // 列配对：传了就是"通用模式"，比哪些列由配对结果决定；不传走老的四类字段
    const pairs = Array.isArray(o.columnPairs) ? o.columnPairs : null;

    const sysList = (systemOrders || []).filter((x) => String(x.orderId || "").trim());
    const ledList = (ledgerOrders || []).filter((x) => String(x.orderId || "").trim());

    const warnings = [];
    const usedLedger = new Set();
    const matched = [];
    const diffs = [];
    let unreadableTotal = 0;

    // 软键（从表格结构推出来的名称列/复合键/行序）只做原文比较：
    // class-name 与 classname 必须是两条不同记录，不能跟工单号一样归一化。
    const keyOf = (x) => (x.softKey ? String(x.orderId || "") : nz.normalizeOrderId(x.orderId));

    // 台账索引（归一化工单号 → 下标列表，容忍台账里重复录入）
    const index = new Map();
    ledList.forEach((x, i) => {
      const key = keyOf(x);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(i);
    });

    let unmatchedSys = [];

    // ---- 第一档：归一化后工单号完全相同 ----
    for (const s of sysList) {
      const key = keyOf(s);
      const candidates = (index.get(key) || []).filter((i) => !usedLedger.has(i));
      if (candidates.length === 0) {
        unmatchedSys.push(s);
        continue;
      }
      usedLedger.add(candidates[0]);
      matched.push({ system: s, ledger: ledList[candidates[0]] });
    }

    // ---- 第二档：高置信模糊匹配（按分数降序贪心）----
    if (unmatchedSys.length) {
      const pairs = [];
      unmatchedSys.forEach((s, si) => {
        ledList.forEach((l, li) => {
          if (usedLedger.has(li)) return;
          const { score, why } = matchScore(s, l, cfg);
          // why === "id_weak" 表示"工单号只是字面接近，但不是形近字符"，
          // 这种不能拿来配对：只差一位数字的两张单会被强行配上。
          if (score >= ambHi && why !== "id_weak") pairs.push({ score, si, li, why });
        });
      });
      pairs.sort((a, b) => b.score - a.score);

      const takenSys = new Set();
      for (const p of pairs) {
        if (takenSys.has(p.si) || usedLedger.has(p.li)) continue;
        takenSys.add(p.si);
        usedLedger.add(p.li);
        const s = unmatchedSys[p.si];
        const l = ledList[p.li];
        matched.push({ system: s, ledger: l });

        // 电话+事项都对上但工单号不同 → 八成是同一条录错了号，必须让用户改
        if (p.why === "phone_subject" && nz.idSimilarity(s.orderId, l.orderId) < 0.999) {
          diffs.push({
            kind: DIFF_AMBIGUOUS,
            orderId: s.orderId,
            message: `系统「${s.orderId}」与台账第${l.rowIndex}行「${l.orderId}」电话和事项都一致，但工单号不同`,
            systemOrder: s,
            ledgerOrder: l,
            confidence: p.score,
            suggestion: `同一条工单被录成了两个号。请确认哪个是对的，并改正台账第${l.rowIndex}行的工单号`,
          });
        }
      }
      unmatchedSys = unmatchedSys.filter((_, i) => !takenSys.has(i));
    }

    // ---- 第三档：存疑提示（只提示，不消费）----
    // 用**下标**做键：屏幕上工单号重复时，用 orderId 做键会让后一条覆盖前一条。
    const sysHint = new Map(); // si → {score, ledger}
    const ledHint = new Map(); // li → {score, system}
    unmatchedSys.forEach((s, si) => {
      let best = null;
      ledList.forEach((l, li) => {
        if (usedLedger.has(li)) return;
        const { score } = matchScore(s, l, cfg);
        if (score >= ambLo && score < ambHi) {
          // 光"工单号看着像"不足以提示：GD20241126004 和 GD20241126014 只差一位数字，
          // 提示成"可能就是它"会把用户往改错号的方向带。
          // 要有第二个证据（电话相同，或事项相近）才算值得让人看一眼。
          const sp = nz.normalizePhone(s.phone);
          const lp = nz.normalizePhone(l.phone);
          const samePhone = Boolean(sp) && sp === lp && sp.length >= 7;
          const subjOk = nz.similarity(s.subject, l.subject) >= HINT_SUBJECT_MIN;
          if (!samePhone && !subjOk) return;
          if (!best || score > best.score) best = { score, li };
        }
      });
      if (best) {
        sysHint.set(si, { score: best.score, ledger: ledList[best.li] });
        const prev = ledHint.get(best.li);
        if (!prev || best.score > prev.score) {
          ledHint.set(best.li, { score: best.score, system: s });
        }
      }
    });

    // ---- 已匹配的做字段比较 ----
    let cleanPairs = 0;
    for (const pair of matched) {
      const s = pair.system;
      const l = pair.ledger;
      const { deltas, unreadable } = comparePair(s, l, cfg, pairs);
      if (unreadable.length) unreadableTotal++;
      if (!deltas.length) {
        cleanPairs++;
        continue;
      }

      for (const d of deltas) {
        const ledRow = l.rowIndex > 0 ? `第${l.rowIndex}行` : "台账中";
        let msg;
        let sug;
        if (d.name === "status") {
          msg = `状态没同步：系统为「${d.systemValue}」，台账「${d.ledgerValue || "空"}」`;
          sug = `请把台账${ledRow}的状态更新为「${d.systemValue}」`;
        } else if (d.name === "owner") {
          msg = `负责人不一致：系统为「${d.systemValue}」，台账「${d.ledgerValue || "空"}」`;
          sug = `请核对台账${ledRow}的负责人`;
        } else if (d.name === "phone") {
          msg = `电话号码不一致：系统为「${d.systemValue}」，台账「${d.ledgerValue}」`;
          sug = `请核对台账${ledRow}的电话是否录错`;
        } else if (d.name === "subject") {
          msg = `事项内容差异较大：系统为「${d.systemValue.slice(0, 24)}」，台账「${d.ledgerValue.slice(0, 24)}」`;
          sug = `请核对台账${ledRow}的事项是否录错`;
        } else {
          // 通用列：用两边真实表头说话，不再套"工单/事项"这类行业词
          const header = d.header || "该列";
          msg = `「${header}」不一致：系统「${clip(d.systemValue, 24)}」，台账「${clip(d.ledgerValue, 24) || "空"}」`;
          sug = `请核对台账${ledRow}的「${header}」（系统里写的是「${clip(d.systemValue, 24)}」）`;
        }

        // 置信度 = "这条差异有多可能是真的"。
        // 结构化字段读出就基本可信；文本字段受识别影响大，压低让界面放进"疑似"区。
        let conf;
        if (d.name === "status") conf = 0.95;
        else if (d.name === "phone") conf = 0.9;
        else if (d.name === "owner") conf = d.similarity < 0.45 ? 0.55 : 0.78;
        else if (d.name === "subject") conf = 0.5;
        else {
          // 数字、日期、编码这类差一个字符就是差，可信度高；
          // 短文本次之；长文本（说明、备注）最不可靠
          if (d.type === "number" || d.type === "date" || d.type === "phone" || d.type === "code") conf = 0.93;
          else if (d.type === "short") conf = 0.72;
          else conf = 0.5;
        }

        diffs.push({
          kind: DIFF_FIELD_MISMATCH,
          orderId: s.orderId,
          message: msg,
          fields: [d],
          systemOrder: s,
          ledgerOrder: l,
          confidence: conf,
          suggestion: sug,
        });
      }
    }

    // ---- 剩余：漏录 ----
    unmatchedSys.forEach((s, si) => {
      const hint = sysHint.get(si);
      let sug = `台账补录「${s.orderId}」`;
      if (hint) {
        sug += `；第${hint.ledger.rowIndex}行「${hint.ledger.orderId}」可能就是它（${Math.round(hint.score * 100)}%），先看是否录错号`;
      }
      diffs.push({
        kind: DIFF_MISSING_IN_LEDGER,
        orderId: s.orderId,
        message: `系统里有、台账里没有：${brief(s, 22) || "（无内容摘要）"}`,
        systemOrder: s,
        confidence: s.confidence,
        suggestion: sug,
      });
    });

    // ---- 剩余：忘删（翻页未完成时只计数，不下结论）----
    const leftover = [];
    ledList.forEach((l, i) => {
      if (!usedLedger.has(i)) leftover.push({ index: i, order: l });
    });

    let pending = 0;
    if (defer && leftover.length) {
      pending = leftover.length;
      warnings.push(
        `台账里还有 ${pending} 条没在已看过的页面里出现。如果系统还有下一页，请先翻页再识别一次；翻完所有页后点「都翻完了」出最终结论。`
      );
    } else {
      for (const item of leftover) {
        const l = item.order;
        const hint = ledHint.get(item.index);
        const done = nz.canonicalStatus(l.status, eq) === "已办结";
        let msg;
        let sug;
        if (done) {
          msg = `台账第${l.rowIndex}行已经标了「${l.status}」，但这行还留在台账里：${brief(l, 16) || "（无内容摘要）"}`;
          sug = `已经办结，直接从台账删掉第${l.rowIndex}行`;
        } else {
          msg = `台账第${l.rowIndex}行、系统里没有：${brief(l, 18) || "（无内容摘要）"}`;
          sug = "已办结就从台账删掉这行；系统有多页就先翻页再核对";
        }
        if (hint) {
          sug += `；系统里的「${hint.system.orderId}」可能就是它（${Math.round(hint.score * 100)}%），先看这行的工单号`;
        }
        diffs.push({
          kind: DIFF_MISSING_IN_SYSTEM,
          orderId: l.orderId,
          message: msg,
          ledgerOrder: l,
          confidence: l.confidence,
          suggestion: sug,
        });
      }
    }

    // ---- 汇总 ----
    const count = (k) => diffs.filter((d) => d.kind === k).length;
    const stats = {
      systemCount: sysList.length,
      ledgerCount: ledList.length,
      matchedCount: matched.length,
      missingInLedger: count(DIFF_MISSING_IN_LEDGER),
      missingInSystem: count(DIFF_MISSING_IN_SYSTEM),
      pendingMissingInSystem: pending,
      fieldMismatch: count(DIFF_FIELD_MISMATCH),
      ambiguous: count(DIFF_AMBIGUOUS),
      elapsedMs: Date.now() - t0,
      fieldCoverage: matched.length ? cleanPairs / matched.length : 0,
      comparedColumns: pairs ? pairs.length : 0,
    };

    // ---- 列配对的说明（通用模式才有）----
    const columnInfo = o.columnInfo || null;
    if (pairs) {
      if (!pairs.length) {
        warnings.push(
          "这份台账和页面上的表没有一列能对上，只能判断「哪条有、哪条没有」，没法比内容。请确认选的是同一张业务表。"
        );
      }
      if (columnInfo) {
        const only = (arr) => (arr || []).map((c) => c.name).filter(Boolean);
        const sOnly = only(columnInfo.sysOnly);
        const lOnly = only(columnInfo.ledOnly);
        if (sOnly.length) {
          warnings.push(
            `系统页面上这些列台账里没有，没比：${sOnly.slice(0, 6).join("、")}${sOnly.length > 6 ? " 等" : ""}`
          );
        }
        if (lOnly.length) {
          warnings.push(
            `台账里这些列页面上没有，没比：${lOnly.slice(0, 6).join("、")}${lOnly.length > 6 ? " 等" : ""}`
          );
        }
      }
    }

    // ---- 帮用户识破"只看到一页"这类常见误判 ----
    if (ledList.length && stats.missingInSystem > Math.max(3, ledList.length * 0.4)) {
      warnings.push(
        `有 ${stats.missingInSystem} 条台账记录在系统里找不到，数量偏多。如果系统列表还有下一页，请先翻页并重新识别——否则这些会被当成「忘删」。`
      );
    }
    if (unreadableTotal) {
      warnings.push(
        `${unreadableTotal} 条记录有字段没读到（不影响「该补/该删」的判断）。若要比对这几列，请把台账里对应的单元格补全。`
      );
    }
    if (!sysList.length) {
      warnings.push("当前页面上没有识别到任何数据行——请确认工具识别的是列表那一块");
    }

    diffs.sort((a, b) => {
      const ka = KIND_ORDER[a.kind] !== undefined ? KIND_ORDER[a.kind] : 9;
      const kb = KIND_ORDER[b.kind] !== undefined ? KIND_ORDER[b.kind] : 9;
      if (ka !== kb) return ka - kb;
      return a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0;
    });

    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return {
      diffs,
      stats,
      matched,
      systemOrders: sysList,
      ledgerOrders: ledList,
      ledgerPath: o.ledgerPath || "",
      ledgerSheet: o.ledgerSheet || "",
      columnPairs: pairs || [],
      columnInfo: columnInfo || null,
      systemHeaders: o.systemHeaders || [],
      ledgerHeaders: o.ledgerHeaders || [],
      generatedAt:
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
      warnings,
    };
  }

  GD.reconcile = {
    reconcile,
    comparePair,
    matchScore,
    DIFF_MISSING_IN_LEDGER,
    DIFF_MISSING_IN_SYSTEM,
    DIFF_FIELD_MISMATCH,
    DIFF_AMBIGUOUS,
    DIFF_KIND_LABELS,
    RECONCILE_DEFAULTS,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.reconcile;
})(typeof globalThis !== "undefined" ? globalThis : this);
