/**
 * extract/cards.js —— 卡片列表探测器（没有冒号、没有 <table>）
 *
 * 网页上"一张卡片 = 一条记录"的列表都归这里：
 *
 *   <li class="subject-item">                        ← 豆瓣图书
 *     <h2><a title="秦二世必须死">秦二世必须死</a></h2>
 *     <div class="pub">马伯庸 / 民主与建设出版社 / 2026-4 / 118.00元</div>
 *     <div class="star"><span>6.7</span><span>(5322人评价)</span></div>
 *     <p>简介…</p>
 *   </li>
 *
 *   <div class="job-card">                           ← 招聘 / 需求卡片
 *     <div class="hd"><span>广州星扬博通营销顾问有限公司</span><span>¥5k - 8k</span></div>
 *     <div class="tt">家电电商详情页</div>
 *     <div class="meta">项目：广东/广州  截止时间 2026-12-31</div>
 *     <div class="desc">高质量家电详情页设计</div>
 *     <div class="ft"><span>1小时前</span><span>37</span><span>99</span></div>
 *   </div>
 *
 * 上一版的问题：列名是写死的豆瓣九列（标题/作者/出版社/日期/价格/评分/评价人数/简介/纸质版价格）。
 * 遇到招聘卡片，只有「标题」「简介」对得上，剩下的全落进「评分」——
 * 而「评分」取的是行首 1~2 位数字，`¥100k以上` 被读成 10、`¥1k-3k` 被读成 1。
 * 于是预览里出现一列毫无意义的"评分"，公司名、截止时间、两个人数一个都没采到。
 *
 * 现在改成**先认结构、再命名**：
 *   1. 把卡片拆成文本块（blockTexts），再按行内空白炸开「1小时前 37 99」这种合在一起的页脚；
 *   2. 每个块按"长得像什么"归位：标签对（项目：X）、公司名、薪资、相对时间、纯数字计数；
 *   3. 剩下没归位的才走豆瓣那套：元信息串（/ · |）、评分+人数、购买价、简介；
 *   4. 列名跟着内容走，不再硬套九列；认不出名字的数字老老实实叫「数值 1」，
 *      不再冒充"评分"（用户可以在预览里点列名改掉）。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const U = GD.extractUtil;
  if (!GD.extractUtil) throw new Error("[采集] extract/util.js 必须先加载");

  const MIN_CARDS = 3;
  const MAX_CARDS = 400;

  /**
   * 列的顺序。前面几个是"卡片列表常见的、有明确含义的字段"，
   * 认不出来的列按出现顺序追加在后面。
   * 顺序固定是为了同一页面多次采集列序一致，不会这次在前面下次跑到后面。
   */
  const COLS = [
    "公司名", "薪资", "标题", "项目", "截止时间",
    "作者", "出版社", "日期", "价格", "评分", "评价人数",
    "感兴趣人数", "浏览人数", "评论数", "更新时间",
    "简介", "纸质版价格",
  ];

  // ------------------------------------------------------------------ 纯逻辑
  const RE_DATE = /\b((?:19|20)\d{2})[-\/.](\d{1,2})(?:[-\/.](\d{1,2}))?\b/;
  const RE_PRICE = /^[¥￥$]?\s*\d+(?:\.\d+)?\s*元?$/;
  const RE_PRICE_IN = /([¥￥])?\s*(\d+(?:\.\d+)?)\s*元/;
  const RE_COUNT = /(\d[\d,]*)\s*人(?:评价|评分|参与|收藏)?/;
  const RE_SEP = /\s+[/·|｜]\s+/;
  /** 单独一个年份（豆瓣元信息里常见「1994 / 美国 / 犯罪 剧情」） */
  const RE_YEAR = /^(?:19|20)\d{2}$/;
  /** 「1小时前」「3天前」「昨天 12:30」——发布时间，不是截止时间 */
  const RE_REL = /^(刚刚|\d+\s*(?:秒|分钟|小时|天|周|个月|年)前|昨天(?:\s*\d{1,2}:\d{2})?|前天|\d{2}-\d{2}\s+\d{2}:\d{2})$/;
  /** 公司名尾巴 —— 只认"这是个单位"的写法，不认"…设计"这种标题 */
  const RE_ORG_END = /(有限责任公司|股份有限公司|有限公司|公司|集团|工作室|事务所|研究院|研究所|设计中心|传媒|文化|科技|电商|厂|店|商行|协会|中心)$/;

  /** 一段文字是不是"元信息行"：至少两段被 / · | 分开 */
  function splitMeta(text) {
    const t = U.clean(text);
    if (!t) return null;
    if (!RE_SEP.test(t)) return null;
    const parts = t.split(RE_SEP).map((x) => U.clean(x)).filter(Boolean);
    if (parts.length < 2) return null;
    // 「2026-4」这种不会被 / 切开，没问题；但整段太长说明是简介
    if (t.length > 160) return null;
    // 分隔符串起来的必须真的是"元信息"：日期 / 价格 / 出版社。
    // 否则「AI 设计 / 插画师」这种**标题里带斜杠**的会被当成作者+出版社，
    // 标题反而没了着落，最后把用户名顶上来当标题。
    if (!(RE_DATE.test(t) || /(?:19|20)\d{2}/.test(t) || RE_PRICE.test(t) || RE_PUBLISHER.test(t))) return null;
    return parts;
  }

  const RE_PUBLISHER = /出版社|书局|印书馆|出版公司|出版集团|文化|传媒|文艺|人民出版|大学出版/;

  /**
   * 把一段元信息按内容归位。
   * 不按位置硬套（第 1 段一定是作者），因为不同站点顺序不同：
   *   豆瓣是  作者 / 译者 / 出版社 / 日期 / 价格   ← 译者常常有、有时没有，位置会变
   *   电商是  店铺 / 规格 / 价格
   * 所以日期、价格、出版社都按"像什么"来认，剩下的才按顺序填作者。
   */
  function classifyMeta(parts, out) {
    const left = [];
    for (const p of parts) {
      if (!out.日期 && RE_DATE.test(p) && p.replace(RE_DATE, "").trim().length <= 3) {
        out.日期 = p;
        continue;
      }
      if (!out.价格 && RE_PRICE.test(p) && /\d/.test(p)) {
        out.价格 = p;
        continue;
      }
      left.push(p);
    }
    // 出版社按关键词认：「梁卿」是译者，不该占掉出版社
    for (let i = 0; i < left.length; i++) {
      if (!out.出版社 && RE_PUBLISHER.test(left[i])) {
        out.出版社 = left[i];
        left.splice(i, 1);
        break;
      }
    }
    for (const p of left) {
      if (!out.作者) {
        out.作者 = p;
        continue;
      }
      if (!out.出版社) {
        out.出版社 = p;
        continue;
      }
      break;
    }
    return out;
  }

  /**
   * 从「6.7 (5322人评价)」这种混在一起的文字里抠评分和人数。
   *
   * 必须整段就是一个数（可带小数），不能用"行首数字"去凑：
   * 招聘卡片的 `¥100k以上`、`1k-3k` 行首也是数字，一凑就把薪资读成了评分
   * （用户看到的那列 5 / 10 / 1 就是这么来的）。
   */
  function pickRatingCount(text, out) {
    const t = U.clean(text);
    if (!t) return out;
    if (!out.评价人数) {
      const m = t.match(RE_COUNT);
      if (m) out.评价人数 = m[1].replace(/,/g, "");
    }
    if (!out.评分) {
      const m = t.match(/(?:^|[\s(（])(\d{1,2}(?:\.\d{1,2})?)\s*(?:分|\/\s*10)/);
      if (m) out.评分 = m[1];
      else if (/^\d{1,2}(?:\.\d{1,2})?$/.test(t) && Number(t) <= 10) out.评分 = t;
    }
    return out;
  }

  /** 薪资：`¥5k-8k`、`100k以上`、`5千-8千`、`面议`。单独一个 `5` 不算（那是计数） */
  function looksSalary(text) {
    const s = U.clean(text).replace(/\s+/g, "");
    if (!s || s.length > 24) return false;
    if (/面议/.test(s)) return true;
    const hasCur = /[¥￥]/.test(s);
    const body = s.replace(/[¥￥]/g, "");
    const hasUnit = /[kK千万]/.test(body);
    const hasRange = /\d[-~—–至]\d/.test(body);
    if (!hasCur && !hasUnit && !hasRange) return false;
    return /^\d{1,4}(?:\.\d+)?[kK千万]?(?:[-~—–至]\d{1,4}(?:\.\d+)?[kK千万]?)?(?:以上|以下|起|内)?$/.test(body);
  }

  /** 公司名：以"有限公司/工作室/集团/传媒…"收尾，长度像名字，不带句读 */
  function looksCompany(text) {
    const s = U.clean(text);
    if (s.length < 4 || s.length > 40) return false;
    if (/[，。；：,;:！？]/.test(s)) return false;
    return RE_ORG_END.test(s);
  }

  /** 纯计数：`37`、`1.2万` */
  function looksCount(text) {
    const s = U.clean(text);
    return /^\d{1,7}$/.test(s) || /^\d+(?:\.\d+)?\s*(?:万|w|W)$/.test(s);
  }

  const BARE_LABELS = /(截止时间|截止日期|报名截止时间|报名截止|结束时间)\s*(?![:：])\s*(?=\S)/g;
  const CANON_LABEL = {
    截止日期: "截止时间",
    报名截止: "截止时间",
    报名截止时间: "截止时间",
    结束时间: "截止时间",
    工作地点: "地点",
    城市: "地点",
    报酬: "薪资",
    薪资待遇: "薪资",
    发布时间: "更新时间",
    刷新时间: "更新时间",
  };

  /**
   * 「项目：广东/广州 截止时间 2026-12-31」→ [[项目,广东/广州],[截止时间,2026-12-31]]
   *
   * 两个要求：
   *  - 标签必须在开头（`项目合作需求 1、负责…` 这种句子不能被拆成"项目=合作需求…"）；
   *  - 整段不能长（长的就是简介，里面出现的冒号是标点，不是字段）。
   */
  function splitLabeled(text) {
    let t = U.clean(text);
    if (!t || t.length > 60) return null;
    t = t.replace(BARE_LABELS, "$1：");
    const re = /([\u4e00-\u9fa5A-Za-z]{2,6})\s*[：:]\s*/g;
    const hits = [];
    let m;
    while ((m = re.exec(t))) hits.push({ label: m[1], start: m.index, valStart: re.lastIndex });
    if (!hits.length) return null;
    if (hits[0].start > 0) return null;
    const pairs = [];
    for (let i = 0; i < hits.length; i++) {
      const end = i + 1 < hits.length ? hits[i + 1].start : t.length;
      const v = U.clean(t.slice(hits[i].valStart, end));
      if (!v) continue;
      // 值必须是"短值"：城市、日期、薪资、几个人数。
      // 「项目合作需求：负责亚马逊跨境平台产品VI…」开头也是"标签：值"的形状，
      // 但右边是一整句话，那是简介，不是字段。
      if (v.length > 30 || /[。；;]/.test(v)) return null;
      pairs.push([CANON_LABEL[hits[i].label] || hits[i].label, v]);
    }
    if (pairs.length > 3) return null;
    return pairs.length ? pairs : null;
  }

  // ------------------------------------------------------ 数字列的"名字"从哪来
  function clsOf(el) {
    if (!el || !el.getAttribute) return "";
    let s = "";
    const c = el.className;
    if (typeof c === "string") s += " " + c;
    else if (c && typeof c.baseVal === "string") s += " " + c.baseVal;
    s += " " + (el.getAttribute("class") || "");
    s += " " + (el.getAttribute("id") || "");
    s += " " + (el.getAttribute("aria-label") || "");
    s += " " + (el.getAttribute("title") || "");
    s += " " + (el.getAttribute("data-icon") || "");
    return s;
  }

  /**
   * 图标类名 / svg 引用里带什么词，这个数字就是什么。
   * 用词边界匹配：`preview` 里也有 view，不能算"浏览"。
   */
  function hintOf(sig) {
    const s = String(sig || "").toLowerCase();
    if (/(?:^|[^a-z])(eye|eyes|view|views|watch|browse|pv)(?:[^a-z]|$)/.test(s) || /(浏览|阅读|查看)/.test(s)) return "浏览人数";
    if (/(?:^|[^a-z])(like|likes|heart|zan|praise|thumb|thumbs|fav|favorite|collect|interest|interested|star|stars)(?:[^a-z]|$)/.test(s) || /(点赞|收藏|喜欢|感兴趣|关注)/.test(s)) return "感兴趣人数";
    if (/(?:^|[^a-z])(comment|comments|reply|replies|msg|message)(?:[^a-z]|$)/.test(s) || /(评论|留言|回复)/.test(s)) return "评论数";
    return "";
  }

  /** 顺着"数字自己 → 兄弟图标 → 父级"找线索，找不到就返回空 */
  function countName(b, card) {
    const probes = [];
    const push = (e) => {
      if (e && probes.indexOf(e) < 0 && card && card.contains && card.contains(e)) probes.push(e);
    };
    push(b.el);
    if (b.el) {
      push(b.el.previousElementSibling);
      push(b.el.parentElement);
      if (b.el.parentElement) push(b.el.parentElement.previousElementSibling);
    }
    for (const p of probes) {
      let sig = clsOf(p);
      const inner = p.querySelectorAll ? p.querySelectorAll("i,svg,use,em") : [];
      for (let i = 0; i < inner.length && i < 6; i++) {
        const x = inner[i];
        sig += " " + clsOf(x);
        if (x.getAttribute) {
          sig += " " + (x.getAttribute("href") || "");
          sig += " " + (x.getAttribute("xlink:href") || "");
        }
      }
      const nm = hintOf(sig);
      if (nm) return nm;
    }
    return "";
  }

  /** 卡片里的"文本块"列表：一直往下走到没有块级子元素为止 */
  function isBlockish(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName;
    if (/^(DIV|P|SECTION|ARTICLE|LI|UL|OL|DL|DT|DD|TABLE|TR|H[1-6]|HEADER|FOOTER|ASIDE|FIGURE|BLOCKQUOTE|FORM|FIELDSET)$/.test(tag)) {
      return true;
    }
    try {
      const d = global.getComputedStyle ? global.getComputedStyle(el).display : "";
      return /^(block|flex|grid|list-item|table|table-row|table-cell)$/.test(d || "");
    } catch (_) {
      return false;
    }
  }

  function blockTexts(root, cap) {
    const out = [];
    const limit = cap || 40;
    const walk = (el, depth) => {
      if (out.length >= limit || depth > 12) return;
      const kids = Array.from(el.children || []);
      // 元素自己的文字（不含子元素里的）。
      // 「<i class="icon-eye"></i>99」这种人看是两段、DOM 里是一段文字 + 一个空图标，
      // 只往下钻会把这个 99 丢掉——图标被 flex 块级化了，当成 block 钻进去，里面什么都没有。
      const ownText = U.clean(
        Array.from(el.childNodes || [])
          .filter((n) => n.nodeType === 3)
          .map((n) => n.nodeValue)
          .join(" ")
      );
      if (!kids.length) {
        const t = U.clean(el.textContent);
        if (t) out.push({ el, text: t });
        return;
      }
      if (ownText && U.clean(el.textContent).length <= 60) {
        out.push({ el, text: U.clean(el.textContent) });
        return;
      }
      const hasBlock = kids.some(isBlockish);
      if (!hasBlock) {
        const t = U.clean(el.textContent);
        if (t) out.push({ el, text: t });
        return;
      }
      for (const k of kids) walk(k, depth + 1);
    };
    for (const k of Array.from(root.children || [])) walk(k, 0);
    return out;
  }

  /**
   * 页脚常常是一整段「1小时前 37 99」——三个东西挤在一个块里。
   * 只有每一段都能单独认出来（时间 / 纯数字 / 薪资）才炸开，否则当一句话处理。
   */
  function explode(blocks) {
    const out = [];
    for (const b of blocks) {
      // 1) 块里还有几个短小的子元素 → 每个子元素就是一个 token。
      //    页脚「头像名 1小时前 37 99」往往是四个 <span> 挤在一个 flex 里，
      //    拆开了才知道 37 旁边挂的是 like 图标、99 旁边是 eye 图标。
      const kids = b.el && b.el.children ? Array.from(b.el.children) : [];
      if (kids.length >= 2 && b.text.length <= 80) {
        const texts = kids.map((k) => U.clean(k.textContent)).filter(Boolean);
        const joined = texts.join(" ");
        if (texts.length >= 2 && texts.every((t) => t.length <= 20) && joined.length >= b.text.length * 0.5) {
          for (const k of kids) {
            const t = U.clean(k.textContent);
            if (t) out.push({ el: k, text: t });
          }
          continue;
        }
      }

      const parts = b.text.split(/\s+/).filter(Boolean);
      if (b.text.length > 40 || parts.length < 2) {
        out.push(b);
        continue;
      }
      const ok = parts.every((p) => RE_REL.test(p) || looksCount(p) || looksSalary(p));
      if (!ok) {
        out.push(b);
        continue;
      }
      for (const p of parts) out.push({ el: b.el, text: p });
    }
    return out;
  }

  function fontSize(el) {
    try {
      const st = global.getComputedStyle ? global.getComputedStyle(el) : null;
      return st ? parseFloat(st.fontSize) || 0 : 0;
    } catch (_) {
      return 0;
    }
  }

  /**
   * 标题：h1~h4 优先；没有标题标签时，挑卡片里**字号最大**的那段短文本。
   * 不能"第一个短文本"——招聘卡片第一段是公司名。
   */
  function pickTitle(card, blocks, taken) {
    const heads = card.querySelectorAll("h1, h2, h3, h4, h5");
    for (const h of heads) {
      const a = h.querySelector("a[title]");
      if (a && U.clean(a.getAttribute("title"))) return { text: U.clean(a.getAttribute("title")), el: h };
      const t = U.clean(h.textContent);
      if (t) return { text: t, el: h };
    }
    const titled = card.querySelector("a[title]");
    if (titled) {
      const t = U.clean(titled.getAttribute("title"));
      if (t) return { text: t, el: titled };
    }
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (taken.has(b)) continue;
      const t = b.text;
      if (t.length < 2 || t.length > 80) continue;
      if (looksSalary(t) || looksCount(t)) continue;
      // 「9.7 3369696人评价」这种块字号往往最大，不能让评分/人数把标题顶掉
      if (RE_COUNT.test(t) || /^\d+(?:\.\d+)?\s*$/.test(t)) continue;
      // 字号差 1px 就该压倒一切；同字号时靠前的优先（标题在简介上面）。
      // 不能拿长度当罚项：豆瓣的标题（带原名）比下面的短评长，
      // 罚下去之后"希望让人自由。"会被当成标题。
      const s = fontSize(b.el) * 1000 - i * 0.01;
      if (s > bestScore) {
        bestScore = s;
        best = b;
      }
    }
    return best ? { text: best.text, el: best.el } : null;
  }

  /** 一张卡片 → 一行字段 */
  function fieldsOfCard(card) {
    const out = Object.create(null);
    const raw = blockTexts(card);
    const blocks = explode(raw);
    const taken = new Set();

    // ---- 第一遍：有明确写法的字段（标签对 / 公司名 / 薪资 / 时间 / 纯数字）
    const counts = [];
    let salaryBlock = null;
    for (const b of blocks) {
      const t = b.text;
      if (!t) continue;

      const pairs = splitLabeled(t);
      if (pairs) {
        for (const [k, v] of pairs) if (!out[k]) out[k] = v;
        taken.add(b);
        continue;
      }
      if (!out.公司名 && looksCompany(t)) {
        out.公司名 = t;
        taken.add(b);
        continue;
      }
      if (!out.薪资 && looksSalary(t)) {
        out.薪资 = t;
        salaryBlock = b;
        taken.add(b);
        continue;
      }
      if (!out.更新时间 && RE_REL.test(t)) {
        out.更新时间 = t;
        taken.add(b);
        continue;
      }
      if (looksCount(t)) {
        // 旁边写着"人评价"的先留给评分/评价人数，别抢成匿名计数
        const ctx = U.clean(((b.el && b.el.parentElement) || card).textContent || "");
        if (/人(?:评价|评分|参与|收藏)|评价人数/.test(ctx) && ctx.length <= 24) {
          taken.add(b);
          continue;
        }
        counts.push({ b, text: t });
      }
    }

    // 公司名兜底：招聘卡片的第一行是「公司 —— 薪资」，
    // 所以薪资左边那一格就是公司名。有些站把公司写成「隐私发布」「个人」这种
    // 不带"有限公司"尾巴的写法，靠后缀认不出来，位置能认出来。
    if (!out.公司名 && salaryBlock && salaryBlock.el) {
      const prev = salaryBlock.el.previousElementSibling;
      const t = prev ? U.clean(prev.textContent) : "";
      if (t && t.length >= 2 && t.length <= 40 && !looksSalary(t) && !/\d{3,}/.test(t)) {
        out.公司名 = t;
      }
    }

    // ---- 计数列的名字：先看图标，认不出就叫「数值 N」（不冒充评分）
    let anon = 0;
    for (const c of counts) {
      const nm = countName(c.b, card);
      if (nm && !out[nm]) {
        out[nm] = c.text;
        taken.add(c.b);
        continue;
      }
      // 卡片最前面那个孤立数字多半是名次（豆瓣 Top250 的 1、2、3…）：
      // 旁边没有图标说明它是什么，又排在标题之前，不当成一列数据
      if (blocks.indexOf(c.b) === 0) {
        taken.add(c.b);
        continue;
      }
      anon++;
      const key = `数值${anon}`;
      if (!out[key]) {
        out[key] = c.text;
        taken.add(c.b);
      }
    }

    // ---- 标题先定下来，再从剩下的块里找作者/评分/简介。
    // 顺序很重要：豆瓣的标题块是「书名 / 原名 / 港台译名」，
    // 先找元信息的话，它会被当成"作者 / 出版社"整段吃掉，标题反而没有着落。
    const title = pickTitle(card, blocks, taken);
    if (title) {
      out.标题 = title.text;
      for (const b of blocks) if (b.text === title.text) taken.add(b);
    }

    // ---- 第二遍：豆瓣那套（元信息串 / 评分人数 / 购买价）
    let longest = "";
    for (const b of blocks) {
      if (taken.has(b)) continue;
      const t = b.text;
      if (!t) continue;

      if (/^(纸质版|电子版|平装|精装|购买|去看看)/.test(t)) {
        const m = t.match(RE_PRICE_IN) || t.match(/(\d+(?:\.\d+)?)\s*元/);
        if (m && !out.纸质版价格) {
          out.纸质版价格 = (m[2] || m[1]) + "元";
          taken.add(b);
          continue;
        }
      }

      const meta = splitMeta(t);
      if (meta && !out.作者) {
        classifyMeta(meta, out);
        taken.add(b);
        continue;
      }

      pickRatingCount(t, out);
      if (t.length > longest.length) longest = t;
    }

    if (longest && longest.length >= 24 && longest !== out.标题) out.简介 = longest;

    // 价格兜底：剩下的块里第一个"带钱"的独立文本。
    // 必须带 ¥/元，否则「9.7」这种纯数字会被当成价格（它其实是评分）。
    if (!out.价格) {
      for (const b of blocks) {
        if (taken.has(b)) continue;
        const t = b.text;
        if (RE_PRICE.test(t) && /[¥￥]|元/.test(t) && t !== out.标题) {
          out.价格 = t;
          break;
        }
      }
    }
    return out;
  }

  function nonEmpty(v) {
    return String(v == null ? "" : v).trim() !== "";
  }

  /** 一组合格数据 → rows（第 0 行是列名） */
  function buildRows(fieldsList) {
    const list = (fieldsList || []).filter((f) => nonEmpty(f.标题));
    if (list.length < MIN_CARDS) return null;

    const need = Math.max(2, Math.floor(list.length * 0.3));
    const keys = [];
    for (const f of list) {
      for (const k of Object.keys(f)) {
        if (keys.indexOf(k) < 0 && nonEmpty(f[k])) keys.push(k);
      }
    }
    // 只用真的出现过的列，避免整列空着干扰映射
    const keep = keys.filter((k) => list.filter((f) => nonEmpty(f[k])).length >= need);
    const ordered = COLS.filter((c) => keep.indexOf(c) >= 0)
      .concat(keep.filter((c) => COLS.indexOf(c) < 0));
    if (ordered.length < 2) return null;

    const rows = [ordered.slice()];
    for (const f of list) rows.push(ordered.map((c) => (nonEmpty(f[c]) ? String(f[c]) : "")));
    return rows;
  }

  // -------------------------------------------------------------- DOM 适配
  function signatureOf(el) {
    const cls = typeof el.className === "string"
      ? el.className.split(/\s+/).filter(Boolean).slice(0, 2).join(".")
      : "";
    return `${el.tagName}|${cls}`;
  }

  /**
   * 找"一批长得一样、每张都有好几段文字"的兄弟元素。
   * 返回按卡片数从多到少排好的候选。
   */
  function findCardGroups(root) {
    const doc = root || global.document;
    if (!doc || !doc.querySelectorAll) return [];
    const pool = doc.querySelectorAll("ul, ol, div, section, main, article, tbody");
    const limit = Math.min(pool.length, 3000);
    const out = [];

    for (let i = 0; i < limit; i++) {
      const el = pool[i];
      if (el.closest && el.closest("nav, header, footer, aside")) continue;
      const kids = Array.from(el.children || []);
      if (kids.length < MIN_CARDS) continue;

      const sig = signatureOf(kids[0]);
      const same = kids.filter((k) => signatureOf(k) === sig);
      if (same.length < MIN_CARDS) continue;
      if (same.length < Math.floor(kids.length * 0.8)) continue;

      // 每张卡片都得有实际尺寸和像样的文本量
      const usable = same.filter((k) => {
        if (!U.hasBox(k)) return false;
        const r = k.getBoundingClientRect();
        if (!r || r.height < 30 || r.width < 80) return false;
        const t = U.clean(k.textContent);
        return t.length >= 8;
      });
      if (usable.length < MIN_CARDS) continue;
      if (usable.length < Math.floor(same.length * 0.8)) continue;

      out.push({ el, cards: usable.slice(0, MAX_CARDS) });
    }
    // 卡片多的优先（外层容器会把整页算成一组，卡片数一样时取更内层的）
    out.sort((a, b) => b.cards.length - a.cards.length || b.el.querySelectorAll("*").length - a.el.querySelectorAll("*").length);
    return out;
  }

  function score(fieldsList, cards) {
    const list = fieldsList.filter((f) => nonEmpty(f.标题));
    if (list.length < MIN_CARDS) return { ok: false, reason: "带标题的卡片不足 3 张" };

    const filled = list.map((f) => Object.keys(f).filter((k) => nonEmpty(f[k])).length);
    const avg = filled.reduce((s, n) => s + n, 0) / filled.length;
    // 平均每张卡片至少 3 个字段：2 个的话多半是"封面 + 标题"的导航格子
    if (avg < 3) return { ok: false, reason: "每张卡片平均只剩不到 3 个字段" };

    // 标题重复率太高 → 更像导航菜单（每项都叫"更多"）
    const titles = list.map((f) => f.标题);
    const uniq = new Set(titles).size;
    if (uniq / titles.length < 0.5) return { ok: false, reason: "标题大量重复，像导航列表" };

    // 起点故意给得比 detectGrid 高（0.62~0.8）：
    // 同一批卡片往往也会被当成"重复网格"，但网格只会切出 2 列
    // （封面 + 一整段文字），cards 能切出多个语义字段，应该让 cards 赢。
    let conf = 0.82;
    if (avg >= 5) conf += 0.05;
    if (list.length >= 10) conf += 0.03;
    if (uniq / titles.length >= 0.9) conf += 0.02;
    return { ok: true, conf: Math.min(0.93, conf), cards: list.length, avgFields: avg };
  }

  /**
   * @returns {Array<{detector, el, rows, conf, region, rowCount, expected}>}
   */
  function detect(root) {
    const groups = findCardGroups(root);
    const out = [];
    const seen = [];
    for (const g of groups) {
      if (out.length >= 3) break;
      const fields = g.cards.map(fieldsOfCard);
      const s = score(fields, g.cards);
      if (!s.ok) continue;
      const rows = buildRows(fields);
      if (!rows || rows.length < MIN_CARDS + 1) continue;
      // 已经收过一个覆盖同一片区域的，跳过
      if (seen.some((e) => e.contains(g.el) || g.el.contains(e))) continue;
      seen.push(g.el);
      out.push({
        detector: "cards",
        el: g.el,
        rows,
        // rows[0] 是我们自己拼出来的列名，不是页面上的某一行。
        // 标出来，下游就不能再拿"表头检测"去猜——豆瓣这类页面会被猜成第 6 张卡片。
        hasHeader: true,
        conf: s.conf,
        region: U.regionName(g.el) || "卡片列表",
        rowCount: s.cards,
        expected: s.cards,
        cardFields: s.avgFields,
      });
    }
    return out;
  }

  GD.extractCards = {
    detect,
    fieldsOfCard,
    buildRows,
    splitMeta,
    classifyMeta,
    pickRatingCount,
    splitLabeled,
    looksSalary,
    looksCompany,
    looksCount,
    blockTexts,
    explode,
    hintOf,
    COLS,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.extractCards;
})(typeof globalThis !== "undefined" ? globalThis : this);
