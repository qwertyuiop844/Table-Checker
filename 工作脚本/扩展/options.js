/**
 * options.js —— 设置页
 *
 * 只有三项：Key、接口地址、模型。
 * 没有"是否使用 AI"的开关：用不用由采集流程自己判断（本地一条都读不到才走视觉），
 * 用户不可能知道哪一屏本地读不出来。想彻底不联网，把 Key 清空即可。
 *
 * 密钥只走 chrome.storage.local，不写死在任何文件里。
 * 这样源码、打包 zip、git 历史里都不会出现它。
 */

const STORE_KEY = "gd.vision";
const DEFAULTS = {
  apiKey: "",
  baseUrl: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
  model: "glm-5.3-flash",
  verify: true,
  maxWidth: 1400,
};

const $ = (id) => document.getElementById(id);

function setStatus(text, tone) {
  const el = $("status");
  el.textContent = text || "";
  el.className = "status" + (tone ? " " + tone : "");
}

function fill(cfg) {
  $("key").value = cfg.apiKey || "";
  $("baseUrl").value = cfg.baseUrl || DEFAULTS.baseUrl;
  $("model").value = cfg.model || DEFAULTS.model;
}

function collect() {
  return {
    apiKey: $("key").value.trim(),
    baseUrl: $("baseUrl").value.trim() || DEFAULTS.baseUrl,
    model: $("model").value.trim() || DEFAULTS.model,
    verify: DEFAULTS.verify,
    maxWidth: DEFAULTS.maxWidth,
  };
}

async function load() {
  const got = await chrome.storage.local.get(STORE_KEY);
  fill(Object.assign({}, DEFAULTS, got[STORE_KEY] || {}));
}

async function save() {
  const cfg = collect();
  await chrome.storage.local.set({ [STORE_KEY]: cfg });
  setStatus(cfg.apiKey ? "已保存" : "已保存；没填 Key，程序不会联网", "ok");
  setTimeout(() => setStatus(""), 2400);
}

async function test() {
  await chrome.storage.local.set({ [STORE_KEY]: collect() });
  setStatus("正在测试…");
  $("test").disabled = true;
  try {
    const r = await chrome.runtime.sendMessage({ type: "GD_VISION_TEST" });
    if (r && r.ok) setStatus("通了，模型回：" + (r.text || "（空）"), "ok");
    else setStatus("失败：" + ((r && r.error) || "没有响应"), "err");
  } catch (e) {
    setStatus("失败：" + String((e && e.message) || e), "err");
  } finally {
    $("test").disabled = false;
  }
}

$("peek").addEventListener("click", () => {
  const k = $("key");
  const show = k.type === "password";
  k.type = show ? "text" : "password";
  $("peek").textContent = show ? "隐藏" : "显示";
});

$("save").addEventListener("click", save);
$("test").addEventListener("click", test);

load();
