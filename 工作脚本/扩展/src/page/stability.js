/**
 * stability.js —— 采集过程的节流、上限与急停
 *
 * 页面上有轮播、时钟、广告时，DOM 会一直变，原来的做法是"变了就重扫"，
 * 于是同一屏被反复解析，有时候还读到渲染到一半的表。
 *
 * 这里的规则：
 *   1. 静默窗口：连续 700ms 没有新变化才解析一次（原来是每次变化都排一个定时器，
 *      虽然也会合并，但"变化不断"时永远不触发，看起来像卡住）；
 *   2. 最小间隔：两次解析至少隔 600ms，防止大面积重绘把主线程拖住；
 *   3. 上限：最多扫 N 次 / N 页，超了就停并说明原因，不能无限跑；
 *   4. 急停：用户点「停止」立刻停，不再自动重扫；
 *   5. 超时：整轮超过 10 分钟自动停。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const DEFAULTS = {
    silenceMs: 700,      // 静默窗口
    minIntervalMs: 600,  // 两次解析的最小间隔
    maxScans: 800,       // 单轮最多扫多少次（滚动定速采样会额外计数，300 不够用）
    maxPages: 500,       // 单轮最多认到第几页
    timeoutMs: 10 * 60 * 1000, // 单轮最长 10 分钟
  };

  function now() {
    return Date.now();
  }

  function create(opts) {
    const cfg = Object.assign({}, DEFAULTS, opts || {});
    const st = {
      scans: 0,
      pages: 0,
      startedAt: now(),
      lastFireAt: 0,
      stopped: false,
      stopReason: "",
      timer: null,
      pending: false,
    };

    function status() {
      return {
        scans: st.scans,
        pages: st.pages,
        stopped: st.stopped,
        stopReason: st.stopReason,
        elapsed: now() - st.startedAt,
        cfg: cfg,
      };
    }

    /** 还能不能继续扫；不能则给出人话原因 */
    function canScan() {
      if (st.stopped) return { ok: false, reason: st.stopReason || "已停止" };
      if (st.scans >= cfg.maxScans) {
        return { ok: false, reason: `本轮已识别 ${cfg.maxScans} 次，先停一下。确认无误可点「清空」重来。` };
      }
      if (st.pages > cfg.maxPages) {
        return { ok: false, reason: `本轮已认到第 ${st.pages} 页，超过上限。` };
      }
      if (now() - st.startedAt > cfg.timeoutMs) {
        return { ok: false, reason: "本轮已超过 10 分钟，为免卡顿先停止自动识别。" };
      }
      return { ok: true };
    }

    function stop(reason) {
      st.stopped = true;
      st.stopReason = reason || "已手动停止";
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      st.pending = false;
    }

    function reset() {
      st.scans = 0;
      st.pages = 0;
      st.startedAt = now();
      st.lastFireAt = 0;
      st.stopped = false;
      st.stopReason = "";
      st.pending = false;
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
    }

    /** 记一次解析 */
    function countScan() {
      st.scans++;
      st.lastFireAt = now();
      return status();
    }

    function countPage(n) {
      if (n) st.pages = n;
      else st.pages++;
    }

    /**
     * 页面有变化时调用。静默窗口内反复调用只会重置计时器。
     * @param {Function} fire 静默到点后要执行的动作
     */
    function schedule(fire) {
      if (st.stopped) return false;
      if (st.timer) clearTimeout(st.timer);
      st.timer = setTimeout(() => {
        st.timer = null;
        const wait = cfg.minIntervalMs - (now() - st.lastFireAt);
        if (wait > 0) {
          // 刚解析过，稍等再来，避免大面积重绘时连着跑
          st.timer = setTimeout(() => {
            st.timer = null;
            fire();
          }, wait);
          return;
        }
        fire();
      }, cfg.silenceMs);
      return true;
    }

    return { status, canScan, stop, reset, countScan, countPage, schedule, cfg };
  }

  GD.stability = { create, DEFAULTS };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.stability;
})(typeof globalThis !== "undefined" ? globalThis : this);
