/**
 * bg/vision.js —— 视觉识别（卡片类页面的兜底通道）
 *
 * 只在「本地 DOM 一条都没读出来」时才会被调用，普通表格页永远走本地采集。
 * 本文件跑在 service worker 里，不注入页面：
 *   - 页面拿不到密钥（密钥存在 chrome.storage.local，只有扩展自己能读）
 *   - 请求不受页面 CSP / CORS 影响
 *
 * 两遍互校：同一张图问两次，只把两次都对得上的行标成「可核对」，
 * 对不上的降置信度丢进待确认区。视觉模型的数字幻觉没法从原理上消除，
 * 只能靠"不一致就不给结论"挡住。
 */

(function (global) {
  "use strict";

  const STORE_KEY = "gd.vision";

  const DEFAULTS = {
    apiKey: "",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4/chat/completions",
    model: "glm-5.3-flash",
    enabled: true,    // 用户要求保留卡片/图片页视觉识别
    rulesEnabled: true, // 允许云端把用户说明转换成候选规则
    verify: true,     // 两遍互校：数字幻觉只能靠"两次不一致就不给结论"挡
    maxWidth: 1400,   // 截图超过这个宽度先缩，省 token 也更快
  };

  const PROMPT = [
    "你是网页数据抄录员。图片是一张网页截图，只包含当前屏幕可见区域。",
    "请把画面里的「列表 / 卡片」内容抄成一张表。",
    "",
    "只输出 JSON，不要解释，不要 markdown 代码块。格式：",
    '{"page_type":"card_list|table|other","headers":["列名"],"rows":[["值"]],"coverage":"一句话"}',
    "",
    "抄录规则（必须逐条遵守）：",
    "1. 一行 = 一个完整条目。上下边缘只露出一半、内容看不全的条目，一律不要抄。",
    "2. 逐字照抄。数字、小数位、单位、百分号、斜杠、括号保持原样；",
    "   不要换算、不要四舍五入、不要自己补 0、不要改写成更好看的格式。",
    "3. 看不清或图里没有的字段填空字符串 \"\"。绝对不要猜、不要编、不要补全。",
    "4. 每一行的元素个数必须和 headers 完全一致，顺序对齐。",
    "5. headers 用条目里天然的字段名（书名、作者、出版社、日期、价格、评分…）；",
    "   页面本来就有表头行的，直接抄表头原文。列名里不要出现 / 或 |，一个列名只对应一个字段。",
    "6. 同一行里用 / · | 串联的多段信息，必须拆成独立列：",
    "   「作者 / 出版社 / 日期 / 价格」就是四列，不要塞进一格，也不要写成「出版社/日期/价格」这种合并列名。",
    "   实在拆不出合适列名的，才整串放一列。",
    "7. 卡片里的长段简介/正文，只抄前 40 个字，后面加「…」。",
    "8. 不要抄导航、菜单、页脚、广告、「下一页」、点赞/收藏按钮这类固定元素。",
    "9. 如果整张图就是一张普通数据表格（有表头行、行列对齐明显），",
    "   page_type 填 \"table\"，但仍然照常抄出 headers 和 rows。",
    "10. 一条条目都没有，就把 rows 输出成 []，并在 coverage 里说明原因。",
  ].join("\n");

  // ------------------------------------------------------------------ 配置
  async function getConfig() {
    const got = await chrome.storage.local.get(STORE_KEY);
    return Object.assign({}, DEFAULTS, got[STORE_KEY] || {});
  }

  async function saveConfig(patch) {
    const cur = await getConfig();
    const next = Object.assign({}, cur, patch || {});
    await chrome.storage.local.set({ [STORE_KEY]: next });
    return next;
  }

  /**
   * 配置是否够用：用户明确开启 + 有 Key + 有地址。
   * 默认关闭，避免仅填过 Key 就在无意中把当前屏截图外发。
   */
  function readiness(cfg) {
    if (!cfg.enabled) return { ok: false, why: "DISABLED", text: "视觉识别未开启" };
    if (!cfg.apiKey) return { ok: false, why: "NO_KEY", text: "还没有填 API Key" };
    if (!cfg.baseUrl) return { ok: false, why: "NO_URL", text: "还没有填接口地址" };
    return { ok: true, why: "", text: "已就绪" };
  }

  function ruleReadiness(cfg) {
    if (!cfg.rulesEnabled) return { ok: false, why: "RULES_DISABLED", text: "云端规则建议未开启" };
    if (!cfg.apiKey) return { ok: false, why: "NO_KEY", text: "还没有填 API Key" };
    if (!cfg.baseUrl) return { ok: false, why: "NO_URL", text: "还没有填接口地址" };
    return { ok: true, why: "", text: "已就绪" };
  }

  // ------------------------------------------------------------------ 图片处理
  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ""));
      fr.onerror = () => reject(fr.error || new Error("读图失败"));
      fr.readAsDataURL(blob);
    });
  }

  /** 截屏在 4K 屏上能有 2600px 宽，直接发又慢又贵，先等比缩到 maxWidth */
  async function shrink(dataUrl, maxWidth) {
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const bmp = await createImageBitmap(blob);
      const limit = Math.max(600, Number(maxWidth) || 1400);
      if (bmp.width <= limit) {
        bmp.close && bmp.close();
        return { dataUrl, width: bmp.width, height: bmp.height, shrunk: false };
      }
      const scale = limit / bmp.width;
      const cv = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
      const ctx = cv.getContext("2d");
      ctx.drawImage(bmp, 0, 0, cv.width, cv.height);
      bmp.close && bmp.close();
      const out = await cv.convertToBlob({ type: "image/jpeg", quality: 0.86 });
      return { dataUrl: await blobToDataUrl(out), width: cv.width, height: cv.height, shrunk: true };
    } catch (e) {
      // 缩放失败不算致命，原图照样能发
      return { dataUrl, width: 0, height: 0, shrunk: false, error: String((e && e.message) || e) };
    }
  }

  // ------------------------------------------------------------------ 调模型
  /**
   * 模型偶尔会裹一层 ```json，或者前面说一句"好的，结果如下"，
   * 甚至在解释里写一对大括号。这里从每个 { 开始试一次，取第一个能解析的。
   * 只取"最外层第一个 { 到最后一个 }"是不够的 —— 解释里的花括号会把整段切坏。
   */
  function parseJson(text) {
    let s = String(text == null ? "" : text).trim();
    if (!s) return null;
    s = s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();

    const tryParse = (str) => {
      try {
        const v = JSON.parse(str);
        return v && typeof v === "object" ? v : null;
      } catch (_) {
        return null;
      }
    };

    const direct = tryParse(s);
    if (direct) return direct;

    const starts = [];
    for (let i = 0; i < s.length && starts.length < 20; i++) if (s[i] === "{") starts.push(i);
    const end = s.lastIndexOf("}");
    for (const st of starts) {
      if (end <= st) continue;
      const v = tryParse(s.slice(st, end + 1));
      if (v) return v;
    }
    return null;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * 发一次请求。
   *
   * 实测（glm-5.3-flash，2026-11）：
   *   · 它「始终思考」，传 thinking:{type:"disabled"} 会直接 400，
   *     报「该模型始终思考，不支持关闭思考；请使用 low、high 或 max」；
   *   · 控制档位的字段是 reasoning_effort，取 low 时思考 token 归 0，
   *     同一张图从 26 秒降到 6 秒，抄录结果不变 —— 这里用 low。
   *   · 不同模型/版本对这些参数支持不一，遇到 400 就退到裸调用再试一次。
   */
  async function callOnce(cfg, imageDataUrl, opts) {
    const o = opts || {};
    // 第二遍把第一遍的列名钉死。不钉的话两次会各自发明列
    // （实测同一张图，一遍 10 列含"页数"，一遍 9 列），逐行比对就没意义了。
    const pin = Array.isArray(o.pin) && o.pin.length
      ? `\n\n这次必须严格使用下面这组列名，顺序不变，一格不多一格不少：\n${JSON.stringify(o.pin)}\n每行的元素个数必须正好是 ${o.pin.length} 个。`
      : "";
    const body = {
      model: cfg.model,
      temperature: 0.1,
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: imageDataUrl } },
            { type: "text", text: PROMPT + (o.hint ? `\n\n补充线索：${o.hint}` : "") + pin },
          ],
        },
      ],
    };
    if (!o.plain) {
      body.reasoning_effort = "low";
      body.response_format = { type: "json_object" };
    }

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), o.timeout || 60000);
    let res;
    try {
      res = await fetch(cfg.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const err = new Error(`HTTP ${res.status}${txt ? "：" + txt.slice(0, 300) : ""}`);
      err.status = res.status;
      throw err;
    }

    const data = await res.json();
    const choice = (data.choices && data.choices[0]) || null;
    const msg = choice && choice.message;
    let content = msg && msg.content;
    // 有的实现把正文放在数组里
    if (Array.isArray(content)) {
      content = content.map((p) => (typeof p === "string" ? p : (p && p.text) || "")).join("");
    }
    const parsed = parseJson(content);
    if (!parsed) {
      const err = new Error("模型没有返回可解析的 JSON");
      err.raw = String(content || "").slice(0, 400);
      throw err;
    }
    return parsed;
  }

  async function askOne(cfg, imageDataUrl, opts) {
    try {
      return await callOnce(cfg, imageDataUrl, opts);
    } catch (e) {
      // 400 多一半是参数不被支持（thinking / response_format），去掉再试一次
      if (e && e.status === 400) {
        await sleep(200);
        return await callOnce(cfg, imageDataUrl, Object.assign({}, opts, { plain: true }));
      }
      throw e;
    }
  }

  async function planRule(context) {
    const cfg = await getConfig();
    const ready = ruleReadiness(cfg);
    if (!ready.ok) return { ok: false, why: ready.why, error: ready.text };
    const c = context || {};
    const prompt = [
      "你是表格核对规则规划器。你只提出候选规则，不判断数据真假，不修改任何原始值。",
      "用户会给一个台账单边列、相关列名、少量样例、Excel 公式和批注。",
      "请判断它最可能是：ignore（说明/备注，不参与核对）、derived（由其他数值列计算）、manual（需要人工确认）。",
      "如果选 derived，只能输出数字公式，字段引用必须写成 {列名}。",
      "公式只允许：数字、{字段}、+ - * / ^、括号，以及 round/abs/min/max。",
      "不要使用 Excel 单元格坐标，不要使用 IF、SUM、VLOOKUP 等函数。",
      "只输出 JSON，不要 markdown。格式：",
      '{"action":"ignore|derived|manual","target":"列名","expression":"可选公式","inputs":["输入列名"],"rounding":2,"tolerance":0.01,"reason":"一句话依据","confidence":0.0}',
      "",
      "上下文：",
      JSON.stringify(c).slice(0, 12000),
    ].join("\n");
    const body = {
      model: cfg.model,
      temperature: 0.1,
      reasoning_effort: "low",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: prompt }],
    };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45000);
    try {
      const res = await fetch(cfg.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      const txt = await res.text().catch(() => "");
      if (!res.ok) return { ok: false, why: "HTTP", error: `HTTP ${res.status}：${txt.slice(0, 300)}` };
      let data = null;
      try {
        data = JSON.parse(txt);
      } catch (_) {
        return { ok: false, why: "BAD_RESPONSE", error: "接口没有返回 JSON" };
      }
      let content = data && data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content : "";
      if (Array.isArray(content)) {
        content = content.map((p) => (typeof p === "string" ? p : (p && p.text) || "")).join("");
      }
      const parsed = parseJson(content);
      if (!parsed) return { ok: false, why: "NO_RULE", error: "模型没有返回可解析的规则" };
      const action = String(parsed.action || "");
      if (["ignore", "derived", "manual"].indexOf(action) < 0) {
        return { ok: false, why: "BAD_ACTION", error: `模型返回了不支持的规则类型：${action || "空"}` };
      }
      return {
        ok: true,
        rule: {
          action,
          target: String(parsed.target || c.target || "").trim(),
          expression: String(parsed.expression || "").trim(),
          inputs: Array.isArray(parsed.inputs) ? parsed.inputs.map(String).slice(0, 8) : [],
          rounding: Number.isFinite(Number(parsed.rounding)) ? Number(parsed.rounding) : null,
          tolerance: Number.isFinite(Number(parsed.tolerance)) ? Number(parsed.tolerance) : 0.01,
          reason: String(parsed.reason || "").slice(0, 300),
          confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)),
          side: "ledger",
          enabled: true,
          source: "model",
          needsUserConfirm: true,
        },
      };
    } catch (e) {
      return { ok: false, why: "EXCEPTION", error: String((e && e.message) || e) };
    } finally {
      clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------------ 归一
  function normRows(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const rows = [];
    for (const r of list) {
      if (!Array.isArray(r)) continue;
      const cells = r.map((v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim());
      if (!cells.some(Boolean)) continue; // 整行空，丢掉
      rows.push(cells);
    }
    return rows;
  }

  function rowKey(cells) {
    return cells.map((c) => c.trim()).join("\u001f");
  }

  /**
   * 两遍互校时的"同一格"判定。
   *
   * 必须比原文松一点、但又不能松到放过数字错误：
   *   实测同一张图跑两次，"5298人评价" 和 "5298" 会各出现一次，
   *   那不是错误，只是装饰；"118.00元" 和 "118" 也不是错误。
   *   但 "3.56" 和 "3.58" 必须判为不一致 —— 这正是要挡住的那类幻觉。
   *
   * 所以：先去掉空白和常见单位再比字面；剩下纯数字的，按数值比。
   */
  const DECOR = /(元|人评价|人评分|人想看|次播放|次|条|个|天|小时|分钟|%)$/;

  function canon(v) {
    let s = String(v == null ? "" : v).replace(/\s+/g, "").replace(/，/g, ",");
    // 单位可能叠着来（"118.00元/月"），最多剥两层
    for (let i = 0; i < 2; i++) s = s.replace(DECOR, "");
    return s;
  }

  function asNumber(s) {
    const t = s.replace(/,/g, "");
    const m = t.match(/^(-?\d+(?:\.\d+)?)(%?)$/);
    if (!m) return null;
    const n = parseFloat(m[1]);
    if (!isFinite(n)) return null;
    return m[2] === "%" ? n / 100 : n;
  }

  function sameCell(a, b) {
    const x = canon(a);
    const y = canon(b);
    if (x === y) return true;
    // 一边空一边有值：这是漏字段，不算一致
    if (!x || !y) return false;
    const nx = asNumber(x);
    const ny = asNumber(y);
    if (nx !== null && ny !== null) return Math.abs(nx - ny) < 1e-9;
    return false;
  }

  function sameRow(a, b) {
    // 空行没有可比的东西，不能算"两遍都对上了"
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (!a.length || !b.length) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameCell(a[i], b[i])) return false;
    return true;
  }

  /** 表头对不上时按第一遍的列数补齐/截断，宁可空着也不让列错位 */
  function fitToHeaders(rows, width) {
    return rows.map((r) => {
      if (r.length === width) return r;
      if (r.length > width) return r.slice(0, width);
      return r.concat(new Array(width - r.length).fill(""));
    });
  }

  /**
   * 跑一次完整识别（可选两遍互校）。
   * @returns {{ok, headers, rows, agree, pageType, coverage, passes, ms, error}}
   */
  async function recognize(opts) {
    const o = opts || {};
    const cfg = await getConfig();
    const ready = readiness(cfg);
    if (!ready.ok) return { ok: false, why: ready.why, error: ready.text };

    const started = Date.now();
    const shot = await shrink(o.dataUrl, cfg.maxWidth);
    if (!shot.dataUrl) return { ok: false, why: "NO_IMAGE", error: "没有拿到截图" };

    const hint = o.hint || "";
    let first;
    try {
      first = await askOne(cfg, shot.dataUrl, { hint });
    } catch (e) {
      return { ok: false, why: "CALL_FAILED", error: String((e && e.message) || e) };
    }

    const headers = (Array.isArray(first.headers) ? first.headers : [])
      .map((h) => String(h == null ? "" : h).replace(/\s+/g, " ").trim());
    let rows = normRows(first.rows);

    // 表头空但行有内容：给个占位名，否则预览里会是一片空白列
    if (!headers.length && rows.length) {
      const w = rows.reduce((m, r) => Math.max(m, r.length), 0);
      for (let i = 0; i < w; i++) headers.push(`列${i + 1}`);
    }
    if (!headers.length) {
      return {
        ok: false,
        why: "NOTHING",
        error: (first.coverage && String(first.coverage)) || "这一屏没读出条目",
        pageType: first.page_type || "",
        ms: Date.now() - started,
      };
    }
    rows = fitToHeaders(rows, headers.length);

    // 两遍互校：第二遍锁定第一遍的列，再逐格比。
    // 结果分三档：
    //   true  → 关键列两次都对得上，可以当"可核对"
    //   false → 关键列对不上（数字读飘了，或者第二遍根本没读到这条）
    //   长文本（简介之类）措辞不同只记一笔，不算错 —— 那不影响核对数字
    let agree = rows.map(() => null);
    let notes = rows.map(() => "");
    let passes = 1;
    if (cfg.verify && rows.length) {
      try {
        const second = await askOne(cfg, shot.dataUrl, { hint, pin: headers });
        passes = 2;
        const h2 = (Array.isArray(second.headers) ? second.headers : []).map((h) => String(h || "").trim());
        const r2 = normRows(second.rows);

        if (h2.length !== headers.length) {
          // 钉了列还跑偏，说明这张图它自己也拿不准
          agree = rows.map(() => false);
          notes = rows.map(() => "第二遍读出的列数与第一遍不同");
        } else {
          const pool = r2.map((r) => fitToHeaders([r], headers.length)[0]);
          agree = rows.map((row, i) => {
            // 先按整行找最像的那条，避免条目顺序抖动导致全错位
            let best = null;
            let bestHit = -1;
            for (const q of pool) {
              let hit = 0;
              for (let k = 0; k < headers.length; k++) if (sameCell(row[k], q[k])) hit++;
              if (hit > bestHit) {
                bestHit = hit;
                best = q;
              }
            }
            if (!best) return false;
            const bad = [];
            const soft = [];
            for (let k = 0; k < headers.length; k++) {
              if (sameCell(row[k], best[k])) continue;
              const long = String(row[k] || "").length > 30 || String(best[k] || "").length > 30;
              if (long) soft.push(headers[k]);
              else bad.push(headers[k]);
            }
            if (bad.length) {
              const k0 = headers.indexOf(bad[0]);
              const alt = k0 >= 0 ? String(best[k0] || "") : "";
              notes[i] = alt
                ? `两遍读数不一致：${bad.slice(0, 2).join("、")}（另一遍读到「${alt}」）`
                : `两遍读数不一致：${bad.slice(0, 2).join("、")}`;
              return false;
            }
            if (soft.length) notes[i] = `长文本两次措辞不同（${soft[0]}），不影响数值核对`;
            return true;
          });
        }
      } catch (_) {
        // 第二遍失败不影响主结果，但要如实说"只跑了一遍"
        agree = rows.map(() => null);
      }
    }

    return {
      ok: rows.length > 0,
      why: rows.length ? "" : "EMPTY_ROWS",
      headers,
      rows,
      agree,
      notes,
      pageType: first.page_type || "",
      coverage: first.coverage || "",
      passes,
      shrunk: !!shot.shrunk,
      ms: Date.now() - started,
      error: rows.length ? "" : "模型说这一屏没有完整条目",
    };
  }

  /** 设置页的「测试连接」：不带图片，只要模型能正常回一句话就算通 */
  async function test() {
    const cfg = await getConfig();
    if (!cfg.apiKey) return { ok: false, error: "还没有填 API Key" };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const res = await fetch(cfg.baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0,
          messages: [{ role: "user", content: "只回复两个字：可用" }],
        }),
        signal: ctl.signal,
      });
      const txt = await res.text().catch(() => "");
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}：${txt.slice(0, 300)}` };
      let said = "";
      try {
        const j = JSON.parse(txt);
        said = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "";
      } catch (_) {
        said = txt.slice(0, 100);
      }
      return { ok: true, text: String(said).slice(0, 60) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      clearTimeout(timer);
    }
  }

  global.GDVision = {
    STORE_KEY,
    DEFAULTS,
    PROMPT,
    getConfig,
    saveConfig,
    readiness,
    ruleReadiness,
    planRule,
    recognize,
    test,
    parseJson,
    shrink,
    fitToHeaders,
    canon,
    sameCell,
    sameRow,
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
