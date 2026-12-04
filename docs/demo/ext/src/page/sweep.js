/**
 * sweep.js —— 替用户把整个列表滚一遍
 *
 * 为什么需要它：
 *   虚拟列表（vxe / el-table / 同花顺这类）只渲染"屏幕上那几行"，滚过去就没了。
 *   靠"用户自己滚 + 我们偷空读一屏"这种方式，读得到多少完全取决于用户滚多快、
 *   我们恰好在哪一刻采样——手滑快一点就漏，慢一点也可能整个静默窗口都等不到。
 *   这是采样命中率问题，调参调不出确定性。
 *
 *   所以换个思路：不用采样，用"遍历"。程序自己按固定步长滚，每滚一屏就读一屏，
 *   滚到底再复原。每一步都是确定的，漏不漏由步长决定，不由运气决定。
 *
 * 三条硬约束（页面是用户的，不能乱来）：
 *   1. 步长取可视高度的 65%：宁可重叠，绝不跨行；
 *   2. 用户在滚的过程中自己动了手，立刻停手让给用户；
 *   3. 结束时一定把滚动位置复原，不把用户的页面留在半路。
 */
(function (global) {
  "use strict";

  const GD = global.__GD || (global.__GD = {});

  const STEP_RATIO = 0.65;  // 每步滚多少屏
  const SETTLE_MS = 90;     // 滚完等一下，让虚拟列表把新行渲染出来
  const MAX_STEPS = 400;    // 兜底上限：滚动到底但内容一直长的页面（无限流）
  const IDLE_STEPS = 3;     // 连着几步都没读到新行，就当到底了

  /** 这个元素能不能滚 */
  function scrollable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement) return false;
    const st = global.getComputedStyle ? getComputedStyle(el) : null;
    if (!st) return false;
    const oy = st.overflowY;
    if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") return false;
    return el.scrollHeight - el.clientHeight > 8;
  }

  /**
   * 找"滚哪个元素可以让表格换行"。
   * 先从表格自己往上找祖先；找不到就全页找——但优先找"里面真有表"的那个，
   * 页面上常有好几个能滚的容器（侧边栏、广告位），滚错就白读了。
   */
  function findScroller(el) {
    let n = el;
    while (n && n.nodeType === 1) {
      if (scrollable(n)) return n;
      n = n.parentElement;
    }

    let best = null;
    let bestScore = 0;
    const all = document.querySelectorAll("div,section,main,article");
    const cap = Math.min(all.length, 3000);
    for (let i = 0; i < cap; i++) {
      const e = all[i];
      if (!scrollable(e)) continue;
      const over = e.scrollHeight - e.clientHeight;
      // 里面有表格：这块才是列表本身，优先
      const hasTable = e.querySelector("table,tbody,[role=row]") ? 1 : 0;
      const score = over * (hasTable ? 4 : 1);
      if (score > bestScore) {
        bestScore = score;
        best = e;
      }
    }
    if (best) return best;

    const se = document.scrollingElement || document.documentElement;
    if (se && se.scrollHeight - se.clientHeight > 8) return se;
    return null;
  }

  const nextFrame = () =>
    new Promise((r) => {
      if (global.requestAnimationFrame) requestAnimationFrame(() => requestAnimationFrame(r));
      else setTimeout(r, 16);
    });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * 滚一遍。
   * opts.el          以哪张表为基准找滚动容器
   * opts.onStep(p)   每滚一屏调一次，返回值里带 added 就用来判"有没有新东西"
   * opts.onProgress  进度回调（文字由调用方决定怎么显示）
   * opts.isStopped   返回 true 就立刻停（用户点了停止）
   */
  async function run(opts) {
    opts = opts || {};
    const onStep = opts.onStep || (() => null);
    const onProgress = opts.onProgress || (() => {});
    const isStopped = opts.isStopped || (() => false);

    const sc = findScroller(opts.el);
    if (!sc) {
      return { ok: false, steps: 0, reason: "这一页没有可滚动的内容，整张表应该已经在页面里了" };
    }

    const isDoc = sc === document.documentElement || sc === document.scrollingElement || sc === document.body;
    const read = () => (isDoc ? global.scrollY || document.documentElement.scrollTop || 0 : sc.scrollTop);
    const write = (v) => {
      if (isDoc) global.scrollTo(0, v);
      else sc.scrollTop = v;
    };
    const view = () => (isDoc ? global.innerHeight || 600 : sc.clientHeight);
    const full = () => {
      if (!isDoc) return sc.scrollHeight;
      const d = document.documentElement;
      const b = document.body;
      return Math.max(d ? d.scrollHeight : 0, b ? b.scrollHeight : 0);
    };

    const start = read();
    const stepPx = Math.max(120, Math.round(view() * STEP_RATIO));

    // 用户自己动手就收手：我们滚一半他再滚一下，页面会来回跳，很难受
    let tookOver = false;
    const grab = () => {
      tookOver = true;
    };
    const events = ["wheel", "touchstart", "keydown"];
    for (const ev of events) global.addEventListener(ev, grab, true);

    let steps = 0;
    let idle = 0;
    let at = start;
    let lastAdded = 0;
    let ended = "max";

    try {
      for (; steps < MAX_STEPS; steps++) {
        if (isStopped() || tookOver) {
          ended = tookOver ? "user" : "stopped";
          break;
        }
        const before = at;
        const bottom = full() - view();
        at = Math.min(before + stepPx, Math.max(bottom, 0));
        write(at);
        await nextFrame();
        await sleep(SETTLE_MS);
        if (isStopped() || tookOver) {
          ended = tookOver ? "user" : "stopped";
          break;
        }

        let res = null;
        try {
          res = onStep({ step: steps + 1, at, total: Math.max(bottom, 0) });
        } catch (e) {
          if (global.console && console.warn) console.warn("[自动读取] 这一屏读失败：", e);
        }
        lastAdded = res && res.added > 0 ? res.added : 0;
        /**
         * idle 只在"已经滚到底"时才累加。
         *
         * 原来是无条件累加：连续三步没读出新行就当到底。这条在"已经读过一遍"的页面上
         * 是错的——重读时每一屏的记录都在了，added 恒为 0，滚三步就停，等于什么都没补。
         * 而序号断档的提示恰恰是让用户"再读一遍"，照做却补不回来，提示就成了骗人的。
         * 现在只有位置真的走不动了才算到底；无限下拉靠 MAX_STEPS 兜底。
         */
        const atBottom = at >= Math.max(bottom, 0) - 1;
        idle = atBottom && lastAdded === 0 ? idle + 1 : 0;
        onProgress({
          step: steps + 1,
          at,
          total: Math.max(bottom, 0),
          added: lastAdded,
        });

        // 真的到底了：位置没变、也没有新行
        if (at <= before + 1) {
          ended = "bottom";
          break;
        }
        if (idle >= IDLE_STEPS) {
          ended = "idle";
          break;
        }
      }
    } finally {
      for (const ev of events) global.removeEventListener(ev, grab, true);
      // 复原：用户滚到哪，看完还回哪
      write(start);
      await nextFrame();
    }

    return {
      ok: true,
      steps: steps,
      end: at,
      start: start,
      tookOver: tookOver,
      reason:
        ended === "user"
          ? "你手动滚了一下，已停下并把页面还给你"
          : ended === "bottom" || ended === "idle"
            ? "已经到底"
            : ended === "stopped"
              ? "已手动停止"
              : "到上限了，可能这页是无限下拉",
    };
  }

  GD.sweep = { run, findScroller, scrollable };
})(typeof window !== "undefined" ? window : this);
