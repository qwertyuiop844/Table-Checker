/**
 * core/seqcheck.js —— 序号连续性检查
 *
 * 要解决的事：
 *   虚拟列表只渲染"屏幕上那几行"，滚多快就直接决定读到多少。程序自己按 65%
 *   屏高滚，理论上不会跨行，但页面卡顿、组件把新行渲染慢一拍、用户半路自己
 *   滚了一下，都可能整屏漏掉。漏了以后页面不会报错，工具也不会报错——
 *   只是少了几条记录，核对时全被当成「漏录」，用户要一条条去对，还以为是
 *   Excel 里的数据错了。
 *
 *   所以补一道体检：如果第一列（或左边某列）是连号的，读完看一眼号有没有断。
 *   断了就说明中间有一屏没读全，提示用户重读一次就行——不用用户自己去数。
 *
 * 判"哪一列是序号"要保守，宁可判不出来，也不能把金额、人数、代码当序号乱报：
 *   1. 非空率 ≥ 80%，值全是纯整数（不带小数点、不带千分位），长度 ≤ 6 位；
 *   2. 按"后一行比前一行小"切段（分页表格每页从 1 重数），段内不能有重号——
 *      人数、金额这类会大量重复；
 *   3. 紧凑度 = 行数 ÷ 值域跨度 ≥ 0.5：连号的列接近 1，金额列小到千分之一；
 *   4. 相邻值上升的占 60% 以上——倒序表紧凑度满分，得靠这个挡掉；
 *   5. 只在最左 6 列里找，序号不会长在中间。
 *
 * 已知测不出来的情况（写在这里免得以后以为是 bug）：
 *   分页表格每页从 1 重新编号时，"整体少了一页"和"这一页本来就短"分不开，
 *   只能查每页内部的断档。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const text = (v) => String(v == null ? "" : v).trim();

  const MAX_COLS = 6;      // 只看最左 6 列
  const MIN_ROWS = 4;      // 少于 4 条，规律无从谈起
  const FILL_RATIO = 0.8;  // 这一列至少 80% 的行有值
  const GAP_LIMIT = 0.34;  // 断档处数超过行数的 1/3，说明这列根本不是序号
  const MIN_MISSING = 2;   // 只缺一两个号多半是页面自己的分组行，不打扰用户

  const RE_INT = /^\d{1,6}$/;

  function activeOf(pv) {
    return ((pv && pv.records) || []).filter((r) => !r.deleted);
  }

  /** 取一条记录里某一列的值（跳过被用户删掉的列） */
  function valueOf(r, name) {
    for (const f of r.fields || []) {
      if (f.dropped) continue;
      if (text(f.k) === name) return text(f.v);
    }
    return "";
  }

  /**
   * 找序号列。
   * 返回 { name, nums, droppedNums } —— droppedNums 是被用户删掉的行的号，
   * 用来把"用户自己删了一行"和"漏读了一屏"分开。
   */
  function pickColumn(pv) {
    const active = activeOf(pv);
    if (active.length < MIN_ROWS) return null;
    const names = (GD.preview && GD.preview.fieldNames && GD.preview.fieldNames(pv)) || [];

    for (let i = 0; i < Math.min(names.length, MAX_COLS); i++) {
      const name = names[i];
      const nums = [];
      const droppedNums = new Set();
      let filled = 0;
      let junk = false;

      for (const r of pv.records || []) {
        const v = valueOf(r, name);
        if (!v) continue;
        if (!RE_INT.test(v)) {
          junk = true;
          break;
        }
        if (r.deleted) {
          droppedNums.add(Number(v));
          continue;
        }
        filled++;
        nums.push(Number(v));
      }
      if (junk) continue;
      if (filled < Math.max(MIN_ROWS, active.length * FILL_RATIO)) continue;
      if (nums.length < MIN_ROWS) continue;

      /**
       * 切段：后一行比前一行小，就当是换了一页（分页表格每页从 1 重数）。
       * 段太多说明顺序本来就是乱的，不是序号列。
       */
      const segs = [];
      let cur = [nums[0]];
      for (let j = 1; j < nums.length; j++) {
        if (nums[j] <= nums[j - 1]) {
          segs.push(cur);
          cur = [nums[j]];
        } else {
          cur.push(nums[j]);
        }
      }
      segs.push(cur);
      if (segs.length > Math.max(2, nums.length * 0.5)) continue;

      // 段内不能有重号：人数、数量这类列会大量重复，重复多就不是序号
      let dupInSeg = false;
      for (const s of segs) {
        if (new Set(s).size !== s.length) {
          dupInSeg = true;
          break;
        }
      }
      if (dupInSeg) continue;

      /**
       * 紧凑度 = 行数 / 值域跨度。
       * 连号的列一定接近 1（断了三五处也有 0.7 上下）；金额、流水号隔着几十上百，
       * 这个比值会小到千分之一。用比值而不是"差分为 1 的占比"——后者在只有四五行的
       * 小表上太脆：断一处就把比例拖到 0.5 以下，真漏读反而查不出来。
       */
      let min = nums[0];
      let max = nums[0];
      let up = 0;
      for (let j = 0; j < nums.length; j++) {
        if (nums[j] < min) min = nums[j];
        if (nums[j] > max) max = nums[j];
        if (j && nums[j] > nums[j - 1]) up++;
      }
      const span = max - min + 1;
      if (span > 1 && nums.length / span < 0.5) continue;

      // 方向必须往上走：倒序表（100…1）差值全是 -1，紧凑度却是满分
      if (nums.length > 1 && up / (nums.length - 1) < 0.6) continue;

      return { name, nums, droppedNums };
    }
    return null;
  }

  /**
   * 找断档：把号从小到大排好，看相邻两个号之间跳了多少。
   *
   * 为什么按"排好的号"而不是"采集顺序"：
   *   补读一屏之后，新采到的记录是追加在数组末尾的，不是插回原来的位置。
   *   按采集顺序看，就会看到「119 → 137」和「300 → 120」这种假断档——
   *   明明已经补齐了，却还在报缺口。序号列的价值本来就是"号齐不齐"，
   *   跟它在页面上的先后无关。
   *
   * 重复的号直接跳过：分页表格每页从 1 重数时，排好序就是 1,1,2,2…，不该报。
   */
  function gapsOf(nums, droppedNums) {
    const sorted = nums.slice().sort((a, b) => a - b);
    const gaps = [];
    let prev = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const n = sorted[i];
      if (n === prev) continue;
      const d = n - prev;
      if (d > 1) {
        // 缺的号是不是全在"用户删掉的行"里？是的话这是用户自己删的，不是漏读
        let allDropped = true;
        for (let k = prev + 1; k < n; k++) {
          if (!droppedNums.has(k)) {
            allDropped = false;
            break;
          }
        }
        if (!allDropped) gaps.push({ from: prev, to: n, missing: d - 1 });
      }
      prev = n;
    }
    return { gaps, back: 0 };
  }

  function message(rep) {
    const list = rep.gaps.slice(0, 2).map((g) => `${g.from}→${g.to}`);
    const more = rep.gaps.length > 2 ? " 等" : "";
    if (rep.gaps.length === 1) {
      return `「${rep.col}」是连号的，但 ${list[0]} 之间缺了 ${rep.missing} 条，可能有一屏没读全，建议重新「自动读全表」`;
    }
    return `「${rep.col}」是连号的，但断了 ${rep.gaps.length} 处（${list.join("、")}${more}），共缺 ${rep.missing} 条，可能有一屏没读全，建议重新「自动读全表」`;
  }

  /**
   * 跑一次检查，把结论挂到 pv.anomalies（tag=seq，只留一条）。
   *
   * 返回 { col, checked, gaps, missing, text, sig }；sig 是本次缺口的指纹，
   * 调用方拿它判断"是不是刚出现的新问题"，决定要不要弹提示。
   * 判不出序号列（卡片页、价格表、纯文本表）时返回 null，一句话都不说。
   */
  function apply(pv) {
    if (!pv) return null;

    // 上一轮的结论先撤掉：补读一遍之后缺口可能已经填上了，
    // 留着一条"断了"会让用户在核对时看到已经不存在的警告。
    if (Array.isArray(pv.anomalies)) {
      pv.anomalies = pv.anomalies.filter((a) => a.tag !== "seq");
    }

    const picked = pickColumn(pv);
    if (!picked) {
      pv.seqReport = null;
      pv.seqSig = "";
      return null;
    }

    const { gaps } = gapsOf(picked.nums, picked.droppedNums);
    const denom = picked.nums.length;
    const rep = {
      col: picked.name,
      checked: denom,
      gaps,
      missing: gaps.reduce((s, g) => s + g.missing, 0),
    };

    // 缺口多到不像话：这列不是序号（或者页面把号打散了），宁可不报，
    // 也不能让用户在核对结果里看见一堆假警告。
    if (gaps.length > Math.max(3, denom * GAP_LIMIT)) {
      rep.ignored = "缺口过多，不像连号";
      pv.seqReport = rep;
      pv.seqSig = "";
      return rep;
    }

    pv.seqReport = rep;
    /**
     * 只缺一两个号就沉默。
     * 页面自己的分组行、小计行本来就不占号；为了这点事弹一条"可能漏读"，
     * 用户点一次重读也补不回来（本来就没这行），下次就不信这个提示了。
     * 漏一整屏不可能只缺一条——真漏了就是十几条起。
     */
    if (!gaps.length || rep.missing < MIN_MISSING) {
      pv.seqSig = "";
      return rep;
    }

    rep.text = message(rep);
    rep.sig = gaps.map((g) => `${g.from}>${g.to}`).join(",");
    if (!Array.isArray(pv.anomalies)) pv.anomalies = [];
    pv.anomalies.push({
      level: "alarm",
      tag: "seq",
      text: rep.text,
      page: 0,
      at: Date.now(),
      hits: 1,
    });
    pv.seqSig = rep.sig;
    return rep;
  }

  GD.seqcheck = { apply, pickColumn, gapsOf, message };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.seqcheck;
})(typeof globalThis !== "undefined" ? globalThis : this);
