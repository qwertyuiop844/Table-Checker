/**
 * diagnose.js —— 本地可解释的“核对结果质量诊断”
 *
 * 它不是云端大模型，也不发任何网络请求。
 * 作用是把用户看到的一堆差异，先判断“这批结果本身可不可信”：
 *   - 系统/台账条数是否异常；
 *   - 是否把数据行当成表头；
 *   - 是否有重复累计；
 *   - 列配对里有多少是推断出来的；
 *   - 是否还有页没翻完。
 *
 * 输出一个 0~100 的可信度、风险原因和下一步动作，供面板、报告和后续
 * 本地反馈闭环使用。所有判断都能解释，适合作为 AI 产品经理作品集里的
 * “可解释 AI / Human-in-the-loop”案例。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const MODEL_NAME = "本地可解释风险模型 v1";

  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

  function duplicateInfo(session) {
    const counts = new Map();
    for (const o of session ? session.values() : []) {
      const id = String((o && o.orderId) || "").trim();
      if (!id) continue;
      counts.set(id, (counts.get(id) || 0) + 1);
    }
    let groups = 0;
    let extra = 0;
    for (const n of counts.values()) {
      if (n > 1) {
        groups++;
        extra += n - 1;
      }
    }
    return { groups, extra };
  }

  function suspiciousColumns(meta) {
    const fn = GD.ledger && GD.ledger.isSuspiciousHeaderCell;
    if (!fn) return [];
    return (meta || [])
      .map((c) => String((c && c.name) || "").trim())
      .filter((name) => name && fn(name));
  }

  /**
   * @param {object} result reconcile 结果
   * @param {object} context { session, systemMeta, warnings, rounds, finalized, forcedPairs }
   */
  function diagnose(result, context) {
    const r = result || {};
    const s = r.stats || {};
    const ctx = context || {};
    const diffs = r.diffs || [];
    const pairs = r.columnPairs || [];
    const info = r.columnInfo || {};
    const warnings = (r.warnings || []).concat(ctx.warnings || []);

    const sysCount = Number(s.systemCount) || 0;
    const ledCount = Number(s.ledgerCount) || 0;
    const matched = Number(s.matchedCount) || 0;
    const rowBase = Math.max(1, sysCount, ledCount);
    const countGap = Math.abs(sysCount - ledCount) / rowBase;
    const mismatchRate = (Number(s.fieldMismatch) || 0) / Math.max(1, matched);
    const diffRate = diffs.length / rowBase;
    const pendingRatio = (Number(s.pendingMissingInSystem) || 0) / Math.max(1, ledCount);
    const inferredPairs = pairs.filter((p) => p && (p.how === "按内容推断" || p.how === "表头相近")).length;
    const inferredPairRatio = inferredPairs / Math.max(1, pairs.length);
    const sysOnly = (info.sysOnly || []).length;
    const ledOnly = (info.ledOnly || []).length;
    const sysMetaCount = Math.max(1, (ctx.systemMeta || []).length);
    const sysOnlyRatio = sysOnly / sysMetaCount;
    const dup = duplicateInfo(ctx.session);
    const suspicious = suspiciousColumns(ctx.systemMeta);

    const reasons = [];
    const actions = [];
    let risk = 0.03;

    const add = (code, severity, weight, title, detail, action) => {
      risk += weight;
      reasons.push({ code, severity, weight, title, detail });
      if (action && !actions.includes(action)) actions.push(action);
    };

    if (suspicious.length >= 2) {
      add(
        "header_value_columns",
        "critical",
        0.40,
        "列名看起来是数据值",
        `有 ${suspicious.length} 个列名像金额/百分比（如 ${suspicious.slice(0, 3).join("、")}），很可能把第一条数据当成了表头。`,
        "点「清空」，滚到能看见真实列名/年份表头的位置，再重新识别这一页。"
      );
    }

    // 还没翻完页时，“系统侧少于台账”是正常的，不应该当成高误报风险。
    // 但“系统侧多于台账”仍然可疑：可能是同一页被重复累计。
    const waitingMorePages = !ctx.finalized && sysCount < ledCount;
    if (!waitingMorePages && countGap >= 0.35) {
      add(
        "count_gap",
        "high",
        0.26,
        "系统与台账条数相差太大",
        `系统侧 ${sysCount} 条，台账 ${ledCount} 条，相差 ${Math.abs(sysCount - ledCount)} 条；可能是同一页重复累计、表头错位或还有页没读完。`,
        "先确认同一页是否被重复累计；必要时点「清空」后重新翻页。"
      );
    } else if (!waitingMorePages && countGap >= 0.15) {
      add(
        "count_gap_medium",
        "medium",
        0.10,
        "两侧条数有差距",
        `系统侧 ${sysCount} 条，台账 ${ledCount} 条；在翻页未完成或存在重复编号时属于正常范围。`,
        "如果系统还有下一页，继续翻页；否则抽查差出来的记录。"
      );
    }

    if (mismatchRate >= 0.45) {
      add(
        "mismatch_rate_high",
        "high",
        0.22,
        "内容不一致比例异常高",
        `已配上的 ${matched} 条里有 ${s.fieldMismatch || 0} 条字段差异（${Math.round(mismatchRate * 100)}%），通常说明列配对或表头错了，而不是台账真的错了这么多。`,
        "先抽查前 3 条差异；如果多数不对，点「调整」核对列配对。"
      );
    } else if (mismatchRate >= 0.22) {
      add(
        "mismatch_rate_medium",
        "medium",
        0.08,
        "内容差异偏多",
        `已配上的记录中有 ${Math.round(mismatchRate * 100)}% 存在字段差异，建议抽样确认。`,
        "按差异卡片抽查前 3 条，再决定是否批量修改台账。"
      );
    }

    if (dup.extra > 0) {
      add(
        "duplicate_records",
        "medium",
        0.12,
        "存在重复记录",
        `本轮累积里有 ${dup.groups} 组重复编号，共多出 ${dup.extra} 条记录。若同一编号本来就应该有多条，可忽略。`,
        "检查这些重复是否来自同一页重复累计；合法的一对多记录则不用处理。"
      );
    }

    if (inferredPairRatio >= 0.5) {
      add(
        "inferred_pairs",
        "medium",
        0.10,
        "较多列依赖推断配对",
        `${pairs.length} 个配对列里有 ${inferredPairs} 个是按表头相近或内容重叠推断的。`,
        "点「调整」逐列确认这些推断列，尤其是金额、日期、姓名列。"
      );
    }

    if (sysOnlyRatio >= 0.35 || ledOnly >= 6) {
      add(
        "unpaired_columns",
        "medium",
        0.08,
        "未参与比对的列偏多",
        `系统侧有 ${sysOnly} 列、台账侧有 ${ledOnly} 列没有配对，这些列没有参与内容核对。`,
        "如果这些列本来应该比较，点「调整」手动配对。"
      );
    }

    if (pendingRatio >= 0.4) {
      add(
        "pending_pages",
        "low",
        0.05,
        "还有较多记录待确认",
        `台账里有 ${s.pendingMissingInSystem || 0} 条还没在已看过的页面里出现。`,
        "系统还有页就继续翻；全部翻完后点「都翻完了」。"
      );
    }

    if (!pairs.length && sysCount > 0) {
      add(
        "no_columns_paired",
        "high",
        0.12,
        "没有任何列参与内容比对",
        "当前只能判断哪些记录在/不在，不能判断字段值是否一致。",
        "点「调整」手动指定至少一列，或确认两边选的是同一张表。"
      );
    }

    if (!diffs.length && countGap < 0.1 && suspicious.length === 0) {
      risk -= 0.06;
    }

    risk = clamp(risk, 0.02, 0.95);
    const score = Math.round((1 - risk) * 100);
    const level = score >= 85 ? "high" : score >= 60 ? "medium" : "low";
    const levelLabel = level === "high" ? "可信度较高" : level === "medium" ? "需要抽查" : "高误报风险";
    const headline =
      level === "high"
        ? "结果结构正常，误报风险较低。"
        : level === "medium"
          ? "结果可用，但存在几处需要人工确认的风险。"
          : "先别照着改台账：这批结果有明显误报风险。";

    if (!reasons.length) {
      reasons.push({
        code: "no_structural_risk",
        severity: "info",
        weight: 0,
        title: "未发现结构性异常",
        detail: "条数、表头、列配对和翻页状态都没有触发风险规则。",
      });
      actions.push("结构正常，仍建议抽查前 3 条差异，确认后处理。");
    }

    reasons.sort((a, b) => b.weight - a.weight);

    const metrics = {
      systemCount: sysCount,
      ledgerCount: ledCount,
      matchedCount: matched,
      diffCount: diffs.length,
      countGapPct: Math.round(countGap * 100),
      mismatchRatePct: Math.round(mismatchRate * 100),
      inferredPairs,
      totalPairs: pairs.length,
      sysOnly,
      ledOnly,
      duplicateGroups: dup.groups,
      duplicateExtra: dup.extra,
      suspiciousColumns: suspicious.length,
      pending: s.pendingMissingInSystem || 0,
      rounds: Number(ctx.rounds) || 0,
      finalized: Boolean(ctx.finalized),
    };

    const explanation =
      `本次系统侧 ${sysCount} 条、台账 ${ledCount} 条，共 ${diffs.length} 处差异。` +
      `本地诊断模型给出 ${score}/100：${headline}` +
      (reasons[0] ? `首要风险是「${reasons[0].title}」。` : "");

    return {
      model: MODEL_NAME,
      score,
      level,
      levelLabel,
      headline,
      explanation,
      reasons,
      actions: actions.slice(0, 4),
      metrics,
      generatedAt: new Date().toISOString(),
    };
  }

  GD.diagnose = { diagnose, duplicateInfo, suspiciousColumns, MODEL_NAME };
  if (typeof module !== "undefined" && module.exports) module.exports = GD.diagnose;
})(typeof globalThis !== "undefined" ? globalThis : this);
