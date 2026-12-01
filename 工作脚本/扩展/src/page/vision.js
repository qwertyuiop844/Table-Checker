/**
 * page/vision.js —— 视觉通道的页面侧
 *
 * 触发条件写死在这里，避免别处随手调用：
 *   · 只有「本地 DOM 一条都没读出来」的屏才会走到这里；
 *   · 视觉识别结果一律标 detector:"vision"、低置信度，进预览后是黄标，
 *     必须人看一眼才能进结论。它永远不会悄悄替换本地读到的数据。
 *
 * 截图由 background 做，本文件只负责：藏起自己的浮层 → 请后台截 → 还原。
 * 不藏浮层的话，浮层会被拍进图里，模型会把面板上的字也抄进来。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const SOURCE_PATH = "vision://viewport";

  /** 问后台：视觉通道配置好了没有（不含 Key） */
  async function config() {
    // 没有扩展环境（离线测试、页面被注入到别处）时不要抛，界面上写"未配置"就行，
    // 否则面板那一行会显示一串 "Cannot read properties of undefined"
    if (!global.chrome || !global.chrome.runtime || !global.chrome.runtime.sendMessage) {
      return { ok: true, ready: false, text: "未配置" };
    }
    try {
      const r = await chrome.runtime.sendMessage({ type: "GD_VISION_CONFIG" });
      return r || { ok: false, ready: false, text: "后台没有响应" };
    } catch (e) {
      return { ok: false, ready: false, text: "连不上扩展后台，刷新页面再试" };
    }
  }

  function openOptions() {
    try {
      if (global.chrome && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ type: "GD_OPEN_OPTIONS" });
      }
    } catch (_) {
      /* 用户自己可以去扩展详情页打开选项 */
    }
  }

  // ------------------------------------------------------------ 藏自己的浮层
  function ownHosts() {
    const out = [];
    try {
      document.querySelectorAll(".host").forEach((h) => out.push(h));
    } catch (_) {
      /* 某些页面 querySelectorAll 被改写过，忽略 */
    }
    return out;
  }

  function hideOwnUI() {
    const restore = [];
    for (const h of ownHosts()) {
      restore.push([h, h.style.visibility]);
      h.style.visibility = "hidden";
    }
    return () => {
      for (const [h, v] of restore) h.style.visibility = v || "";
    };
  }

  const nextPaint = () =>
    new Promise((r) => {
      if (typeof requestAnimationFrame !== "function") return setTimeout(r, 60);
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40)));
    });

  /**
   * 要一次识别。
   * @param {{hint?:string}} opts hint 只是给模型的一句线索（比如页面标题）
   */
  async function harvest(opts) {
    const o = opts || {};
    const restore = hideOwnUI();
    await nextPaint();
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: "GD_VISION", hint: o.hint || "" });
    } catch (e) {
      res = { ok: false, why: "MSG_FAILED", error: String((e && e.message) || e) };
    } finally {
      restore();
    }
    return res || { ok: false, why: "NO_RESULT", error: "后台没有返回结果" };
  }

  async function planRule(context) {
    if (!global.chrome || !global.chrome.runtime || !global.chrome.runtime.sendMessage) {
      return { ok: false, why: "NO_EXTENSION", error: "当前环境没有扩展后台" };
    }
    try {
      const r = await chrome.runtime.sendMessage({ type: "GD_RULE_PLAN", context: context || {} });
      return r || { ok: false, error: "后台没有返回规则建议" };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  // ------------------------------------------------------------ 结果 → 记录
  function hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  /**
   * 视觉结果转成统一记录。
   *
   * rid 用「表头 + 每一格内容」的指纹，而不是行号：
   * 重跑一次识别、或者同一屏再扫一遍，内容没变就是同一条记录，
   * 不会在预览里堆出一份重复。
   */
  function toRecords(res, ctx) {
    if (!GD.record) return [];
    const c = ctx || {};
    const headers = (res.headers || []).map((h, i) => String(h || "").trim() || `列${i + 1}`);
    const rows = res.rows || [];
    const agree = res.agree || [];
    const width = headers.length;

    const orders = rows.map((cells) => {
      const list = (cells || []).slice(0, width);
      return {
        orderId: "",
        cells: list,
        // 模型输出空串既可能是真实空值，也可能是它没看清。
        // 这种格子不能进"字段不一致"，只能进"识别不完整"。
        observed: list.map((v) => String(v == null ? "" : v).trim() !== ""),
      };
    });

    const confOf = (i) => {
      const a = agree[i];
      // 两次都对得上才敢说"可核对"；只跑了一遍给中间值；对不上直接压到疑似区
      const base = a === true ? 0.85 : a === false ? 0.4 : 0.65;
      const filled = (rows[i] || []).filter((x) => String(x == null ? "" : x).trim()).length;
      if (width && filled / width < 0.5) return Math.min(base, 0.5);
      return base;
    };

    const records = GD.record.fromOrders(orders, {
      headers,
      roles: headers.map(() => ""),
      keyCols: [],
      conf: (o, i) => confOf(i),
      review: true,
      origin: {
        detector: "vision",
        source: "system",
        path: SOURCE_PATH,
        region: "视觉识别",
        page: Math.max(1, Number(c.page) || 1),
        scan: Number(c.scan) || 0,
        url: (global.location && global.location.href) || "",
        at: Date.now(),
      },
    });

    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      r.rid = "v" + hash(headers.join("\u001f") + "\u001e" + (rows[i] || []).join("\u001f"));
      const note = (res.notes || [])[i];
      if (note) r.note = note;
      else if (agree[i] === false) r.note = "两遍识别结果不一致，需人工核对";
    }
    return records;
  }

  /** 表头转成 scan.js 那套 columnMeta，让字段映射能对上 */
  function toColumnMeta(headers) {
    return (headers || []).map((name, ci) => ({
      ci,
      name: String(name || "").trim() || `列${ci + 1}`,
      type: "",
      role: "",
    }));
  }

  GD.vision = {
    config,
    openOptions,
    harvest,
    planRule,
    toRecords,
    toColumnMeta,
    hideOwnUI,
    SOURCE_PATH,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
