/**
 * core/coverage.js —— 漏采体检
 *
 * 现在只有一句"已累计 N 条"，用户没法知道"够不够"。翻到第 3 页时，
 * 如果有人漏翻一页，或者某屏的表格根本没读到，界面看起来一切正常。
 *
 * 这里用三个互相独立的信号做体检，任一不通过就在面板上报出来：
 *   1. 结构预期：探测器看见 N 个行元素，却只解析出 M 条（M < N）；
 *   2. 页面声明：分页器写着"共 137 条"，累计只有 120 条；
 *   3. 翻页进度：分页器写着"共 13 页"，只认了 9 页。
 *
 * 三个信号都可能误报（页面自己写的数就可能是错的），所以措辞一律是
 * "可能"和"请确认"，不下结论——和"没看完不下结论"那条铁律一致。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const LEVELS = { OK: "ok", WARN: "warn", ALARM: "alarm" };

  function num(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * @param {object} input
   * @param {number} input.parsed    本次从页面解析出的记录数
   * @param {number} input.expected  探测器看到的行元素数（不知道就传 0）
   * @param {object} input.pagination 分页器解析结果 {total, pages, page}
   * @param {number} input.collected 累计已采集条数
   * @param {number} input.pagesScanned 已经认过的页数
   * @param {number} input.dupCount  内容重复的条数
   */
  function check(input) {
    const o = input || {};
    const msgs = [];
    let level = LEVELS.OK;

    const bump = (lv) => {
      if (lv === LEVELS.ALARM) level = LEVELS.ALARM;
      else if (lv === LEVELS.WARN && level !== LEVELS.ALARM) level = LEVELS.WARN;
    };

    const parsed = num(o.parsed) || 0;
    const expected = num(o.expected) || 0;
    const pg = o.pagination || {};
    const collected = num(o.collected) || 0;
    const pagesScanned = num(o.pagesScanned) || 0;
    const dup = num(o.dupCount) || 0;

    // 1) 结构预期
    if (expected > 0 && parsed > 0 && parsed < expected) {
      const miss = expected - parsed;
      // 差一条可能是表头/合计行被正确跳过，差多了才报
      if (miss >= 2) {
        msgs.push(`页面上有 ${expected} 行，只读出 ${parsed} 条，可能漏了 ${miss} 条。`);
        bump(LEVELS.WARN);
      }
    }

    // 2) 页面声明总数
    const total = num(pg.total);
    if (total !== null && total > 0 && collected > 0) {
      if (collected < total) {
        const gap = total - collected;
        msgs.push(`页面说共 ${total} 条，当前累计 ${collected} 条，还差 ${gap} 条。`);
        bump(gap > total * 0.2 ? LEVELS.ALARM : LEVELS.WARN);
      } else if (collected > total) {
        msgs.push(`累计 ${collected} 条，比页面声明的 ${total} 条多，可能有重复：${dup} 条内容雷同。`);
        bump(LEVELS.WARN);
      }
    }

    // 3) 翻页进度
    const pages = num(pg.pages);
    if (pages !== null && pages > 0 && pagesScanned > 0 && pagesScanned < pages) {
      msgs.push(`页面共 ${pages} 页，已识别 ${pagesScanned} 页，还有 ${pages - pagesScanned} 页没翻。`);
      bump(LEVELS.WARN);
    }

    return {
      level,
      messages: msgs,
      numbers: { parsed, expected, collected, total, pages, pagesScanned, dup },
    };
  }

  /** 一行摘要，给面板显示 */
  function summary(result) {
    const r = result || {};
    const n = r.numbers || {};
    const bits = [`已采 ${n.collected || 0} 条`];
    if (n.total) bits.push(`页面声明 ${n.total} 条`);
    if (n.pages) bits.push(`第 ${n.pagesScanned || 1}/${n.pages} 页`);
    return bits.join(" · ");
  }

  GD.coverage = { check, summary, LEVELS };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.coverage;
})(typeof globalThis !== "undefined" ? globalThis : this);
