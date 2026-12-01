/**
 * background.js —— 扩展的后台服务
 *
 * 两件事：
 *   1. 点击工具栏图标时，把面板注入当前页面；
 *   2. 视觉识别通道：卡片类页面读不出来时，由这里截图 + 调模型。
 *      密钥只存在 chrome.storage.local，页面脚本永远拿不到它。
 *
 * 为什么不在 manifest 里用 content_scripts 自动注入所有网页：
 *   那样安装时会要求「读取您访问的所有网站上的数据」，权限提示吓人，
 *   而且等于让工具在你看银行、看邮箱时也站在旁边。
 *   这里用 activeTab —— 只有你亲手点了图标，它才获得这一页的读取权。
 */

importScripts("/src/bg/vision.js");

const FILES = [
  "src/core/normalize.js",
  "src/core/xlsx.js",
  "src/core/ledger.js",
  "src/core/columns.js",
  "src/core/workbook.js",
  "src/core/mapping.js",
  "src/core/rules.js",
  "src/core/match.js",
  "src/core/diff.js",
  "src/core/formula.js",
  "src/core/engine.js",
  "src/core/record.js",
  "src/core/identity.js",
  "src/core/preview.js",
  "src/core/session.js",
  "src/core/coverage.js",
  "src/core/reconcile.js",
  "src/core/report.js",
  "src/page/extract/util.js",
  "src/page/extract/form.js",
  "src/page/extract/card.js",
  "src/page/extract/cards.js",
  "src/page/extract/kv.js",
  "src/page/extract/registry.js",
  "src/page/stability.js",
  "src/page/pager.js",
  "src/page/scan.js",
  "src/page/sweep.js",
  "src/page/vision.js",
  "src/page/ui.js",
  "src/page/preview.js",
  "src/page/main.js",
];

/** 这些页面浏览器不允许注入脚本，提前拦掉，给个明确提示 */
const BLOCKED_PREFIXES = [
  "edge://", "chrome://", "about:", "devtools://", "view-source:",
  "https://microsoftedge.microsoft.com/", "https://chrome.google.com/webstore",
  "https://chromewebstore.google.com/",
];

function isBlocked(url) {
  if (!url) return true;
  return BLOCKED_PREFIXES.some((p) => url.startsWith(p));
}

async function flashBadge(tabId, text) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#A32D2D" });
    setTimeout(() => chrome.action.setBadgeText({ tabId, text: "" }), 2500);
  } catch (_) {
    /* 标签页可能已关闭，忽略 */
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  const tabId = tab && tab.id;
  if (typeof tabId !== "number") return;

  if (isBlocked(tab.url)) {
    await flashBadge(tabId, "✕");
    return;
  }

  try {
    // 已经注入过就只切换显示，避免重复建面板
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => Boolean(window.__GONGDAN_ASSIST),
    });

    if (probe && probe.result) {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => window.__GONGDAN_ASSIST.toggle(),
      });
      return;
    }

    await chrome.scripting.executeScript({ target: { tabId }, files: FILES });
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => window.__GONGDAN_ASSIST.start(),
    });
  } catch (err) {
    // 常见原因：页面处于内网隔离区、被企业策略限制、或标签页刚被关掉
    console.warn("[表格核对助手] 注入失败：", err && err.message);
    await flashBadge(tabId, "!");
  }
});

// ------------------------------------------------------------ 视觉识别通道
/**
 * 页面脚本（content script）只能发这三种消息：
 *   GD_VISION_CONFIG  问配置够不够用（不回传 Key）
 *   GD_VISION         要一次识别：这里负责截图并调模型
 *   GD_VISION_TEST    设置页的连通性测试
 * 截图放在 background 做，因为 captureVisibleTab 只有扩展上下文能调。
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const type = msg && msg.type;
  if (!type || type.indexOf("GD_") !== 0) return false;

  if (type === "GD_OPEN_OPTIONS") {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return true;
  }

  if (type === "GD_VISION_TEST") {
    GDVision.test()
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (type === "GD_VISION_CONFIG") {
    GDVision.getConfig()
      .then((cfg) => {
        const ready = GDVision.readiness(cfg);
        sendResponse({
          ok: true,
          ready: ready.ok,
          text: ready.text,
          rulesReady: GDVision.ruleReadiness(cfg).ok,
          rulesText: GDVision.ruleReadiness(cfg).text,
          model: cfg.model,
          verify: !!cfg.verify,
        });
      })
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (type === "GD_RULE_PLAN") {
    GDVision.planRule(msg.context || {})
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  }

  if (type === "GD_VISION") {
    (async () => {
      const tabId = sender && sender.tab && sender.tab.id;
      if (typeof tabId !== "number") return { ok: false, why: "NO_TAB", error: "找不到当前标签页" };
      let dataUrl = "";
      try {
        dataUrl = await chrome.tabs.captureVisibleTab(sender.tab.windowId, {
          format: "jpeg",
          quality: 88,
        });
      } catch (e) {
        return {
          ok: false,
          why: "NO_CAPTURE",
          error: "截不到屏：" + String((e && e.message) || e),
        };
      }
      return GDVision.recognize({ dataUrl, hint: (msg && msg.hint) || "" });
    })()
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, why: "EXCEPTION", error: String((e && e.message) || e) }));
    return true; // 异步回复
  }

  return false;
});

