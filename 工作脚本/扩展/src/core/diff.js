/**
 * diff.js —— 把"配上的记录"和"没配上的记录"变成一条条差异
 *
 * 差异分七类，前六类是"结论"，最后一类是"给人看的标记"：
 *
 *   完全一致        不进 diffs，只计数（stats.same）
 *   字段内容错误    配对成功，但某一列的值不同（field_error）
 *   Excel 漏录      网页上有，台账里没有（missing_in_ledger）
 *   Excel 多录      台账里有，网页上没有（extra_in_ledger）
 *   重复记录        同一个编号出现多次（duplicate）
 *   无法匹配        有疑似对象，但没有足够依据确认（unmatched，需人工复核）
 *   需要人工复核    不是单独一类，是上面任意一条的 needReview 标记
 *
 * 每条差异必须能回答五个问题：
 *   网页原始值是什么、台账原始值是什么、差在哪个字段、属于哪一类、凭什么这么判。
 * 所以每一条都带 evidence，指向具体页码或单元格。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const rules = GD.rules;

  const TYPE = {
    SAME: "same",
    FIELD: "field_error",
    MISSING: "missing_in_ledger",
    EXTRA: "extra_in_ledger",
    DUPLICATE: "duplicate",
    UNMATCHED: "unmatched",
    UNREAD: "unread",
    DERIVED: "derived_error",
    // 不是"错"，只是两边写法不同（18.50% 与 18.5）。数值一致，归并成一条提示。
    FORMAT: "format_only",
    // 整列都在小幅变化（浏览数、评价数这种实时统计）。逐条报会淹掉真问题，
    // 归并成一条"这一列在变，共 N 处"，既不隐瞒也不刷屏。
    DRIFT: "value_drift",
    // 名字对不上、内容一字不差：同一项两边写法不同（「扣非净利润(元)」/「扣非净利润(万元)」）。
    // 这既不是漏录也不是多录，必须单独说，否则用户要自己把两条假差异对上。
    RENAME: "key_name_mismatch",
  };

  const TYPE_CN = {
    same: "完全一致",
    field_error: "字段内容错误",
    missing_in_ledger: "漏录",
    extra_in_ledger: "忘删",
    duplicate: "重复记录",
    unmatched: "无法匹配",
    unread: "识别不完整",
    derived_error: "派生公式不符",
    format_only: "只是写法不同",
    value_drift: "整列在小幅变动",
    key_name_mismatch: "名称对不上但内容一致",
  };

  /** 给界面分组用（老版本的四个 kind 仍然保留，避免面板和旧报告改不动） */
  const KIND_OF = {
    field_error: "field_mismatch",
    missing_in_ledger: "missing_in_ledger",
    extra_in_ledger: "missing_in_system",
    duplicate: "duplicate",
    unmatched: "ambiguous",
    unread: "unread",
    derived_error: "derived_error",
    format_only: "format_only",
    value_drift: "value_drift",
    key_name_mismatch: "rename",
  };

  const cell = (rec, ci) => {
    if (!rec || !rec.cells || ci == null || ci < 0 || ci >= rec.cells.length) return "";
    return String(rec.cells[ci] == null ? "" : rec.cells[ci]).trim();
  };

  const observedOf = (rec, ci) => {
    if (!rec || ci == null || ci < 0) return false;
    if (!Array.isArray(rec.observed)) return true;
    return rec.observed[ci] !== false;
  };

  const disp = (rec, ci) => {
    if (!rec) return "";
    const d = rec.display && rec.display[ci];
    return String(d == null ? cell(rec, ci) : d).trim();
  };

  const clip = (s, n) => {
    const t = String(s == null ? "" : s).trim();
    return t.length > (n || 30) ? t.slice(0, n || 30) + "…" : t;
  };

  function pickType(sysType, ledType) {
    const strong = ["number", "date", "phone", "code"];
    if (strong.indexOf(ledType) >= 0) return ledType;
    if (strong.indexOf(sysType) >= 0) return sysType;
    if (ledType === "long" || sysType === "long") return "long";
    return ledType || sysType || "short";
  }

  function systemEvidence(rec) {
    const o = (rec && rec.origin) || {};
    return {
      page: o.page || 0,
      region: o.region || "",
      detector: o.detector || "",
      confidence: typeof (rec && rec.confidence) === "number" ? rec.confidence : 1,
      url: o.url || "",
      row: o.row || 0,
    };
  }

  function ledgerEvidence(rec, ci, fieldName) {
    if (!rec) return null;
    return {
      sheet: rec.sheet || "",
      row: rec.rowIndex || 0,
      column: fieldName || "",
      colIndex: ci == null ? -1 : ci + 1,
      comment: (rec.notes && rec.notes[ci]) || "",
      formula: (rec.formulas && rec.formulas[ci]) || "",
      value: disp(rec, ci),
    };
  }

  /** 置信度：这条差异"有多可能是真的" */
  function confidenceOf(r, type, sys) {
    const base = (sys && typeof sys.confidence === "number" ? sys.confidence : 1);
    if (type === "number" || type === "date" || type === "code" || type === "phone") return 0.95 * base;
    if (type === "text" || type === "fuzzy") return 0.7 * base;
    return 0.6 * base;
  }

  /**
   * @param {object} input
   *   match   GD.match.run 的结果
   *   compare [{sysCi, ledCi, sysName, ledName, type, role}]
   *   opts    {statusEquivalence}
   */
  function build(input) {
    const m = input.match || {};
    const compare = (input.compare || []).filter((p) => p && p.sysCi != null && p.ledCi != null);
    const keys = (input.keyPairs || []).filter((p) => p && p.sysCi != null && p.ledCi != null);
    const o = input.opts || {};
    const diffs = [];
    let same = 0;
    let fuzzy = 0;
    let unread = 0;
    let comparedCells = 0;
    /** 数值相同、写法不同的格子先攒着，最后归并成一条，不逐条刷屏 */
    const formatOnly = [];

    // "这一条是谁"要用匹配键那一列（编号），不能用第一个内容列。
    // 否则多录/漏录的标题会变成电话号码，用户根本对不上是哪一条。
    const keySysCi = keys.length ? keys[0].sysCi : compare[0] ? compare[0].sysCi : 0;
    const keyLedCi = keys.length ? keys[0].ledCi : compare[0] ? compare[0].ledCi : 0;
    const keyName = keys.length ? keys[0].sysName || keys[0].ledName || "" : "";
    const keyAvailable = (rec, side) => {
      if (!keys.length) return true;
      return keys.every((p) => {
        const ci = side === "sys" ? p.sysCi : p.ledCi;
        return observedOf(rec, ci) && Boolean(cell(rec, ci));
      });
    };
    const keyUnobserved = (rec, side) =>
      keys.some((p) => !observedOf(rec, side === "sys" ? p.sysCi : p.ledCi));

    const identityProblem = (rec, side, type) => {
      const label = side === "sys" ? "网页" : "台账";
      const unread = type === TYPE.UNREAD;
      return {
        type: unread ? TYPE.UNREAD : TYPE.UNMATCHED,
        kind: unread ? KIND_OF.unread : KIND_OF.unmatched,
        orderId: cell(rec, side === "sys" ? keySysCi : keyLedCi) || "",
        field: {
          name: keyName || "对齐键",
          sysName: keyName || "",
          ledName: keyName || "",
          ledCi: keyLedCi,
        },
        systemValue: "",
        ledgerValue: "",
        how: unread ? "unread" : "empty_key",
        ruleNote: unread ? `${label}对齐键没有可靠识别，未参与漏录/忘删判定` : `${label}对齐键为空`,
        needReview: true,
        message: unread
          ? `${label}这一条的对齐键没有可靠识别，不能判定漏录或忘删`
          : `${label}这一条的对齐键为空，无法判断它对应哪一条记录`,
        suggestion: unread
          ? `${label}这条请回到预览补上对齐键，或重新采集后再核对`
          : `先在${label}数据里补上对齐键，再进行核对`,
        confidence: unread ? 0.35 : 0.5,
        evidence: {
          system: side === "sys" ? systemEvidence(rec) : null,
          ledger: side === "led" ? ledgerEvidence(rec, keyLedCi, keyName) : null,
          rule: "对齐键不可用时不下漏录/忘删结论",
        },
        systemOrder: side === "sys" ? rec : undefined,
        ledgerOrder: side === "led" ? rec : undefined,
      };
    };

    // ---------------- 配对成功的：逐字段比 ----------------
    for (const pair of m.pairs || []) {
      const s = pair.sys;
      const l = pair.led;
      let bad = 0;

      for (const p of compare) {
        const sv = cell(s, p.sysCi);
        const lv = cell(l, p.ledCi);
        const svObserved = observedOf(s, p.sysCi);
        const lvObserved = observedOf(l, p.ledCi);
        if (!svObserved || !lvObserved) {
          bad++;
          unread++;
          const fieldName = p.sysName || p.ledName || "";
          const side = !svObserved ? "网页" : "台账";
          diffs.push({
            type: TYPE.UNREAD,
            kind: KIND_OF.unread,
            orderId: s.orderId || cell(s, keySysCi),
            field: {
              name: fieldName,
              sysName: p.sysName || "",
              ledName: p.ledName || "",
              sysCi: p.sysCi,
              ledCi: p.ledCi,
            },
            systemValue: svObserved ? sv : "",
            ledgerValue: lvObserved ? lv : "",
            how: "unread",
            ruleNote: `${side}这一格没有可靠识别，未参与字段判错`,
            needReview: true,
            message: `「${fieldName}」${side}没有可靠识别，不能判定为不一致`,
            suggestion: `${side}这一格请回到预览里手工补值，或重新采集确认后再核对`,
            confidence: 0.35,
            evidence: {
              system: systemEvidence(s),
              ledger: ledgerEvidence(l, p.ledCi, p.ledName || fieldName),
              rule: "未识别不等于空值",
            },
            systemOrder: s,
            ledgerOrder: l,
            dup: Boolean(pair.dup),
          });
          continue;
        }
        const type = pickType(p.type, null);
        const r = rules.compare(sv, lv, type, {
          statusLike: p.role === "status",
          statusEquivalence: o.statusEquivalence,
        });
        comparedCells++;
        if (r.equal) {
          if (r.how === "fuzzy") fuzzy++;
          if (r.formatOnly) {
            formatOnly.push({
              orderId: s.orderId || cell(s, keySysCi),
              fieldName: p.sysName || p.ledName || "",
              sysValue: sv,
              ledValue: lv,
              ledgerRow: l.rowIndex || 0,
              ledgerColumn: p.ledName || p.sysName || "",
              systemOrder: s,
              ledgerOrder: l,
            });
          }
          continue;
        }
        bad++;

        const fieldName = p.sysName || p.ledName || "";
        const sysDisp = sv;
        const ledDisp = disp(l, p.ledCi);
        const isStatus = p.role === "status" || type === "status";

        let sug;
        if (!lv) {
          sug = `台账第${l.rowIndex}行的「${p.ledName || fieldName}」是空的，按网页值补上：${clip(sysDisp, 24)}`;
        } else if (!sv) {
          sug = `网页这一格没读到内容，先确认页面上有没有值，再决定改不改台账`;
        } else if (isStatus) {
          sug = `请把台账第${l.rowIndex}行的状态改成「${clip(sysDisp, 12)}」（现在是「${clip(ledDisp, 12)}」）`;
        } else {
          sug = `请核对台账第${l.rowIndex}行的「${p.ledName || fieldName}」`;
        }

        diffs.push({
          type: TYPE.FIELD,
          kind: KIND_OF.field_error,
          orderId: s.orderId || cell(s, 0),
          field: {
            name: fieldName,
            sysName: p.sysName || "",
            ledName: p.ledName || "",
            sysCi: p.sysCi,
            ledCi: p.ledCi,
          },
          fields: [{
            name: isStatus ? "status" : "custom",
            header: fieldName,
            systemValue: sv,
            ledgerValue: lv,
            similarity: r.sim,
          }],
          systemValue: sysDisp,
          ledgerValue: ledDisp,
          how: r.how,
          ruleNote: r.note || "",
          similarity: r.sim,
          needReview: Boolean(r.needReview),
          message: `「${fieldName}」不一致：网页「${clip(sysDisp, 26) || "空"}」，台账「${clip(ledDisp, 26) || "空"}」`,
          suggestion: sug,
          confidence: confidenceOf(r, type, s),
          evidence: {
            system: systemEvidence(s),
            ledger: ledgerEvidence(l, p.ledCi, p.ledName || fieldName),
            rule: r.note || "",
          },
          systemOrder: s,
          ledgerOrder: l,
          dup: Boolean(pair.dup),
        });
      }

      if (!bad) {
        same++;
        if (pair.dup) {
          // 内容完全一样的两行：是重复录入，但不用改内容
          diffs.push(duplicateDiff(pair, m, compare, true, keyLedCi, keyName));
        }
      } else if (pair.dup) {
        diffs.push(duplicateDiff(pair, m, compare, false, keyLedCi, keyName));
      }
    }

    // ---------------- 只是写法不同（数值一致）：归并成一条 ----------------
    //
    // 18.50% 与 18.5、3.5600 与 3.56 这类，数值是一样的，不该算错。
    // 但用户仍然想知道"台账里有两成没保留位数"——所以留一条提示：
    //   只有一处 → 单独说清是哪一格（可能就是忘了保留位数）；
    //   多处     → 合并成一条，写清多少处、涉及哪些字段，不逐条刷屏。
    if (formatOnly.length) {
      const fieldNames = [];
      for (const f of formatOnly) {
        if (f.fieldName && fieldNames.indexOf(f.fieldName) < 0) fieldNames.push(f.fieldName);
      }
      const samples = formatOnly.slice(0, 3).map(
        (f) => `「${clip(f.sysValue, 12) || "空"}」/「${clip(f.ledValue, 12) || "空"}」`
      );
      const onlyOne = formatOnly.length === 1;
      const one = formatOnly[0];

      diffs.push({
        type: TYPE.FORMAT,
        kind: KIND_OF.format_only,
        orderId: onlyOne ? one.orderId : `共 ${formatOnly.length} 处`,
        field: onlyOne
          ? {
              name: one.fieldName,
              sysName: one.fieldName,
              ledName: one.ledgerColumn,
              ledCi: -1,
            }
          : { name: fieldNames.join("、"), sysName: "", ledName: "", ledCi: -1 },
        systemValue: onlyOne ? one.sysValue : "",
        ledgerValue: onlyOne ? one.ledValue : "",
        how: "number",
        ruleNote: "数值相同，只是显示位数/写法不同，按一致处理",
        needReview: false,
        confidence: 1,
        message: onlyOne
          ? `「${one.fieldName}」数值一样、写法不同：网页「${clip(one.sysValue, 20)}」，台账「${clip(one.ledValue, 20)}」`
          : `${formatOnly.length} 处只是显示位数不同（如 ${samples.join("、")}），数值都一样`,
        suggestion: onlyOne
          ? `只有这一处，可能是台账忘了保留位数；不影响数值，确认一下要不要统一写法`
          : `涉及 ${fieldNames.length} 个字段：${clip(fieldNames.join("、"), 60)}。数值都一致，不用改数；` +
            `要统一的话，把台账这几列的显示位数设成和网页一致`,
        evidence: onlyOne
          ? {
              system: systemEvidence(one.systemOrder),
              ledger: ledgerEvidence(one.ledgerOrder, one.ledgerOrder ? 0 : 0, one.ledgerColumn),
              rule: "数值相同，只是写法不同",
            }
          : {
              system: systemEvidence(formatOnly[0].systemOrder),
              ledger: null,
              rule: "数值相同，只是写法不同",
            },
        formatGroup: {
          count: formatOnly.length,
          fields: fieldNames,
          samples: formatOnly.slice(0, 20).map((f) => ({
            orderId: f.orderId,
            field: f.fieldName,
            systemValue: f.sysValue,
            ledgerValue: f.ledValue,
            ledgerRow: f.ledgerRow,
          })),
        },
      });
    }

    // 没有配对的重复组（两边条数不同但某一边完全没配上）
    for (const g of m.duplicates || []) {
      if (g.pairs && g.pairs.length) continue;
      diffs.push({
        type: TYPE.DUPLICATE,
        kind: KIND_OF.duplicate,
        orderId: g.key.split("\u0001").join(" · "),
        message: `同一编号在页面上出现 ${g.sysCount} 次、台账里 ${g.ledCount} 次，但内容对不上，无法确认哪条对应哪条`,
        suggestion: "先确认这几行是不是同一条记录重复录入，再逐行核对",
        needReview: true,
        confidence: 0.5,
        evidence: {},
        duplicateGroup: { sysCount: g.sysCount, ledCount: g.ledCount },
      });
    }

    // ---------------- 名称对不上，但其实是同一条 ----------------
    for (const r of m.renamed || []) {
      const l = r.led;
      const same = Number(r.same);
      const total = Number(r.total);
      const by = r.by ? `按「${r.by}」认出是同一条` : "";
      let message;
      let suggestion;
      if (r.how === "secondary") {
        message =
          `名称对不上：网页「${clip(r.sysName, 24)}」，台账「${clip(r.ledName, 24)}」` +
          `（${by}；另有 ${total - same} 项不一致，见下）`;
        suggestion =
          `把台账第${l.rowIndex}行的名称改成「${clip(r.sysName, 24)}」，` +
          `其余对不上的格子按下面每一条改`;
      } else {
        message =
          `网页写「${clip(r.sysName, 24)}」，台账写「${clip(r.ledName, 24)}」——` +
          `名称不一致，但参与比对的 ${total} 项内容完全一样`;
        suggestion =
          `确认是不是同一项：是的话把台账第${l.rowIndex}行的名称改成「${clip(r.sysName, 24)}」。` +
          `这不是漏录也不是多录，改成一致以后就不会再报`;
      }
      diffs.push({
        type: TYPE.RENAME,
        kind: KIND_OF.key_name_mismatch,
        orderId: r.sysName || cell(r.sys, 0),
        message,
        suggestion,
        needReview: true,
        confidence: r.how === "secondary" ? 0.8 : 0.9,
        field: {
          name: keyName || "",
          sysName: r.sysName || "",
          ledName: r.ledName || "",
          sysCi: keySysCi,
          ledCi: keyLedCi,
        },
        evidence: {
          system: systemEvidence(r.sys),
          ledger: ledgerEvidence(l, keyLedCi, keyName),
        },
        systemOrder: r.sys,
        ledgerOrder: l,
        rename: { sysName: r.sysName, ledName: r.ledName, same, total, by: r.by || "", how: r.how || "" },
      });
    }

    // ---------------- 无法匹配（有疑似对象） ----------------
    const suspectBySys = new Map();
    for (const sp of m.suspects || []) suspectBySys.set(sp.sys, sp);
    const suspectLed = new Set((m.suspects || []).map((sp) => sp.led));
    const sysIdentityGap = (m.unmatchedSys || []).some(
      (item) => item && item.record && !keyAvailable(item.record, "sys")
    );
    const ledIdentityGap = (m.unmatchedLed || []).some(
      (item) => item && item.record && !keyAvailable(item.record, "led")
    );

    for (const sp of m.suspects || []) {
      const s = sp.sys;
      const l = sp.led;
      const ledOid = cell(l, keyLedCi) || cell(l, 0);
      diffs.push({
        type: TYPE.UNMATCHED,
        kind: KIND_OF.unmatched,
        orderId: s.orderId || cell(s, keySysCi) || cell(s, 0),
        message:
          `网页「${clip(s.orderId || cell(s, keySysCi) || cell(s, 0), 24)}」和台账第${l.rowIndex}行` +
          `（${clip(ledOid, 20)}）有 ${sp.same}/${sp.total} 项内容一致，但没有编号能确认是同一条`,
        suggestion:
          `先看台账第${l.rowIndex}行的编号是不是录错了（${clip(ledOid, 20)}），` +
          `确认改号后会重新匹配；如果确实是两条不同的记录，就分别补录/删除`,
        needReview: true,
        confidence: 0.5,
        similarity: sp.score,
        evidence: {
          system: systemEvidence(s),
          ledger: ledgerEvidence(l, keyLedCi, keyName),
        },
        systemOrder: s,
        ledgerOrder: l,
        suspect: { same: sp.same, total: sp.total, score: sp.score },
      });
    }

    // ---------------- 剩下的：漏录 / 多录 ----------------
    for (const item of m.unmatchedSys || []) {
      const s = item.record;
      if (suspectBySys.has(s)) continue;
      if (!keyAvailable(s, "sys")) {
        diffs.push(identityProblem(s, "sys", keyUnobserved(s, "sys") ? TYPE.UNREAD : TYPE.UNMATCHED));
        continue;
      }
      if (ledIdentityGap) {
        diffs.push({
          type: TYPE.UNMATCHED,
          kind: KIND_OF.unmatched,
          orderId: s.orderId || cell(s, keySysCi),
          message: "台账里有记录的对齐键没有识别，暂不判定这条是不是漏录",
          suggestion: "先回到预览补齐台账侧缺失的对齐键，再重新核对",
          needReview: true,
          confidence: 0.4,
          evidence: { system: systemEvidence(s), ledger: null, rule: "对齐键不完整时暂缓结论" },
          systemOrder: s,
        });
        continue;
      }
      diffs.push({
        type: TYPE.MISSING,
        kind: KIND_OF.missing_in_ledger,
        orderId: s.orderId || cell(s, 0),
        message: `网页上有、台账里没有：${clip(s.orderId || cell(s, 0), 26)}${briefText(s, compare, "sys")}`,
        suggestion: `在台账里补录这一条（匹配依据：${keyName || "—"} = ${cell(s, keySysCi) || "—"}）`,
        needReview: false,
        confidence: 0.95,
        evidence: { system: systemEvidence(s), ledger: null },
        systemOrder: s,
      });
    }

    for (const item of m.unmatchedLed || []) {
      const l = item.record;
      if (suspectLed.has(l)) continue;
      if (!keyAvailable(l, "led")) {
        diffs.push(identityProblem(l, "led", keyUnobserved(l, "led") ? TYPE.UNREAD : TYPE.UNMATCHED));
        continue;
      }
      if (sysIdentityGap) {
        diffs.push({
          type: TYPE.UNMATCHED,
          kind: KIND_OF.unmatched,
          orderId: cell(l, keyLedCi) || cell(l, 0),
          message: "网页有记录的对齐键没有识别，暂不判定这条是不是忘删",
          suggestion: "先回到预览补齐网页侧缺失的对齐键，再重新核对",
          needReview: true,
          confidence: 0.4,
          evidence: { system: null, ledger: ledgerEvidence(l, keyLedCi, keyName), rule: "对齐键不完整时暂缓结论" },
          ledgerOrder: l,
        });
        continue;
      }
      const oid = cell(l, keyLedCi) || cell(l, 0);
      diffs.push({
        type: TYPE.EXTRA,
        kind: KIND_OF.extra_in_ledger,
        orderId: oid,
        message: `台账里有、网页上没有：第${l.rowIndex}行 ${clip(oid, 22)}${briefText(l, compare, "led")}`,
        suggestion: l.hidden
          ? `这行在 Excel 里是隐藏的（可能被筛选掉了）。确认已经办结就从台账删掉`
          : `如果这条已经办结，从台账删掉第${l.rowIndex}行；如果页面上还有没翻到的页，先翻完再判`,
        needReview: Boolean(l.hidden),
        confidence: 0.9,
        evidence: { system: null, ledger: ledgerEvidence(l, keyLedCi, keyName) },
        ledgerOrder: l,
      });
    }

    /**
     * 整列小幅变动 = 疑似实时统计值（浏览数、评价数这种）。
     *
     * 判据：同一列里至少 5 处、且每一处两边的差的相对值都 ≤1%。
     * 这时逐条列"字段不符"只会把真问题淹掉（豆瓣一次就 39 条），
     * 所以归并成一条说明——差额、条数、涉及哪一列都写清楚，一样可复核。
     * 只要有一处差得多（比如 9.0 写成 8.1），它就不会被并进来。
     */
    const driftAway = new Set();
    const byField = new Map();
    for (const d of diffs) {
      if (d.type !== TYPE.FIELD) continue;
      const name = (d.field && d.field.name) || "";
      if (!name) continue;
      const x = GD.columns.parseNum(d.systemValue);
      const y = GD.columns.parseNum(d.ledgerValue);
      if (x === null || y === null) continue;
      const base = Math.max(Math.abs(x), Math.abs(y), 1);
      if (!byField.has(name)) byField.set(name, []);
      byField.get(name).push({ diff: d, x, y, rel: Math.abs(x - y) / base });
    }

    const drifted = [];
    const rels = (list) => list.map((it) => it.rel).sort((a, b) => a - b);

    /**
     * 这一列是不是"实时计数"（评价人数 / 浏览量 / 收藏数…）。
     *
     * 这类列不该按"字段错误"逐条报：豆瓣一屏就有好几本的「评价人数」涨了几个，
     * 页面上明明一切正常，报告里却像出错了。只要差得不多（≤10%），
     * 合并成一条"这一列在变"就够，用户一眼就知道是什么。
     */
    const COUNTER_HINT = /(评价|评分人数|浏览|阅读|收藏|点赞|在看|观看|播放|访问|下载|人数|热度|人气|关注)/;

    for (const [name, list] of byField) {
      const counter = COUNTER_HINT.test(name);
      // 计数列差 3 处就已经能看出规律；普通列仍要求 5 处，避免偶然碰巧
      if (list.length < (counter ? 3 : 5)) continue;
      const rs = rels(list);
      const p90 = rs[Math.min(rs.length - 1, Math.floor(rs.length * 0.9))];
      const maxRel = rs[rs.length - 1];
      // 整列都在变：九成以上都只差一点点（≤5%），最大也不超过 10%。
      // 这时才当"实时计数"归并；有一处差 90%（600 写成 60）就不符合，
      // 它会老老实实留在"字段不符"里。
      if (p90 > 0.05 || maxRel > 0.1) {
        // 退一步：只把"确实像计数抖动"的那些并起来，其余照报。
        // 计数列宽容到 10%（评价人数一天涨几个点很正常），普通列只宽容 1%。
        const lim = counter ? 0.1 : 0.01;
        const need = counter ? 3 : 5;
        const tiny = list.filter((it) => it.rel <= lim);
        if (tiny.length < need) continue;
        for (const it of tiny) driftAway.add(it.diff);
        drifted.push({
          name,
          count: tiny.length,
          maxPct: (Math.max.apply(null, tiny.map((it) => it.rel)) * 100).toFixed(1),
          sample: tiny.slice(0, 2).map((it) => `「${clip(it.diff.systemValue, 12)}」/「${clip(it.diff.ledgerValue, 12)}」`),
        });
        continue;
      }
      for (const it of list) driftAway.add(it.diff);
      drifted.push({
        name,
        count: list.length,
        maxPct: (maxRel * 100).toFixed(1),
        sample: list.slice(0, 2).map((it) => `「${clip(it.diff.systemValue, 12)}」/「${clip(it.diff.ledgerValue, 12)}」`),
      });
    }

    if (driftAway.size) {
      const kept = [];
      for (const d of diffs) if (!driftAway.has(d)) kept.push(d);
      diffs.length = 0;
      for (const d of kept) diffs.push(d);
      for (const g of drifted) {
        diffs.push({
          type: TYPE.DRIFT,
          kind: KIND_OF.value_drift,
          orderId: `共 ${g.count} 处`,
          field: { name: g.name, sysName: g.name, ledName: "", ledCi: -1 },
          systemValue: "",
          ledgerValue: "",
          how: "number",
          ruleNote: "整列都在小幅变化（疑似实时统计值），没有逐条列为差异",
          needReview: false,
          confidence: 0.8,
          message:
            `「${g.name}」这一列有 ${g.count} 处不同（如 ${g.sample.join("、")}），最大相差 ${g.maxPct}%，` +
            `整列一起在变，像页面上的实时计数`,
          suggestion: "这一列如果是随时会变的（浏览数、评价数），把它从核对字段里取消勾选；要逐个看就展开原始记录",
          evidence: { system: null, ledger: null },
        });
      }
    }

    const count = (t) => diffs.filter((d) => d.type === t).length;
    const stats = {
      systemCount: (m.stats && m.stats.sysCount) || 0,
      ledgerCount: (m.stats && m.stats.ledgerCount) || 0,
      matchedCount: (m.pairs || []).length,
      same,
      fuzzy,
      fieldError: count(TYPE.FIELD),
      missingInLedger: count(TYPE.MISSING),
      extraInLedger: count(TYPE.EXTRA),
      duplicate: count(TYPE.DUPLICATE),
      unmatched: count(TYPE.UNMATCHED),
      unread: count(TYPE.UNREAD),
      renamed: count(TYPE.RENAME),
      // 数值一致、只差写法：单独计数，不进「字段错误」
      formatOnly: formatOnly.length,
      valueDrift: count(TYPE.DRIFT),
      needReview: diffs.filter((d) => d.needReview).length,
      comparedFields: compare.length,
      comparedCells,
    };

    return { diffs, stats };
  }

  function briefText(rec, compare, side) {
    for (const p of compare) {
      const ci = side === "sys" ? p.sysCi : p.ledCi;
      const t = cell(rec, ci);
      if (t && t.length >= 2 && !/^\d+$/.test(t)) return `（${clip(t, 16)}）`;
    }
    return "";
  }

  function duplicateDiff(pair, m, compare, identical, keyLedCi, keyName) {
    const g = (m.duplicates || []).find((x) => x.key === pair.key) || { sysCount: 1, ledCount: 1 };
    return {
      type: TYPE.DUPLICATE,
      kind: KIND_OF.duplicate,
      orderId: pair.sys.orderId || cell(pair.sys, 0),
      message:
        `「${clip(pair.sys.orderId || cell(pair.sys, 0), 24)}」出现了 ${g.ledCount} 次（台账）` +
        `${g.sysCount !== g.ledCount ? `，页面上 ${g.sysCount} 次` : ""}` +
        `${identical ? "，内容完全相同" : "，内容不完全相同"}`,
      suggestion: identical
        ? "同一条记录被录了两遍，删掉台账里多出来的那一行"
        : "同一个编号对应两条不同内容，先确认哪条是对的，再删掉另一行",
      needReview: !identical,
      confidence: 0.9,
      evidence: {
        system: systemEvidence(pair.sys),
        ledger: ledgerEvidence(pair.led, keyLedCi, keyName || ""),
      },
      systemOrder: pair.sys,
      ledgerOrder: pair.led,
      duplicateGroup: { sysCount: g.sysCount, ledCount: g.ledCount, identical },
    };
  }

  GD.diff = { build, TYPE, TYPE_CN, KIND_OF, pickType };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.diff;
})(typeof globalThis !== "undefined" ? globalThis : this);
