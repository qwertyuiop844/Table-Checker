/**
 * core/preview.js —— 采集预览的状态层
 *
 * 为什么单独一层：
 *   预览界面要做的事不只是"把数组画出来"。用户会改值、删行、补行，
 *   翻页时页面还会继续往同一份结果里塞新记录。这些操作的规则
 *   （谁覆盖谁、删掉的行会不会被重采复活、确认之后又改了怎么办）
 *   如果写在界面代码里，就只能靠鼠标点着试，没法验证。
 *
 * 所以规则全在这里，界面只管画：
 *   - 累积用 rid 去重（同一个 DOM 位置被重扫 = 同一条，覆盖值）；
 *   - 人工改过的记录打 pinned，后面再采到同一位置也不再覆盖；
 *   - 删除是软删除（保留数据），并且也打 pinned，重采不会复活；
 *   - 每次编辑 revision+1，确认时记下 revision；之后又改了就要求重确认。
 *
 * 与 record.js 的分工：record 管"一条记录长什么样"，这里管"一堆记录怎么变"。
 * 本文件是纯逻辑，不碰 DOM，可直接用 node 跑测试。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});

  const text = (v) => String(v == null ? "" : v).trim();

  /** 低于这个置信度算"要人看一眼"，和 ui.js 里的 CONFIDENT_MIN 保持一致 */
  const LOW_CONF = 0.7;

  function cloneFields(fields) {
    return (fields || []).map((f) => ({
      k: f.k,
      ci: f.ci,
      v: f.v,
      raw: f.raw,
      role: f.role,
      edited: !!f.edited,
      observed: f.observed !== false,
    }));
  }

  /**
   * 合并两批字段：新值有内容就覆盖，新值是空就保留旧值。
   *
   * 只读屏幕上有的之后，每一屏只带一部分列——横滑到右边时，
   * 左边那几列在这一屏是空的。若直接整批替换，往右滑一次
   * 就把前面采到的值全抹了，回到左边又得重采。
   */
  function mergeFields(oldList, newList) {
    const a = oldList || [];
    const b = newList || [];
    const n = Math.max(a.length, b.length);
    const out = [];
    for (let i = 0; i < n; i++) {
      const o = a[i];
      const s = b[i];
      const nv = String((s && s.v) == null ? "" : s.v);
      const ov = String((o && o.v) == null ? "" : o.v);
      const base = s || o || { k: "", ci: i, v: "", raw: "" };
      // 新屏明确看到了这一格时，即使值为空也要覆盖旧值；
      // 只有新屏没看到这一列时才保留旧值。
      const seenNow = !!(s && s.observed !== false);
      const oldSeen = !!(o && o.observed !== false);
      const v = seenNow ? nv : ov;
      out.push({
        k: base.k,
        ci: base.ci === undefined ? i : base.ci,
        v,
        raw: base.raw === undefined ? v : base.raw || v,
        role: base.role,
        edited: !!(base.edited || (o && o.edited)),
        observed: seenNow || oldSeen,
      });
    }
    return out;
  }

  function cloneRecord(r) {
    return {
      rid: r.rid,
      seq: r.seq,
      fields: cloneFields(r.fields),
      id: { raw: text(r.id && r.id.raw), soft: !!(r.id && r.id.soft) },
      extras: Object.assign({}, r.extras || {}),
      origin: Object.assign({}, r.origin || {}),
      conf: typeof r.conf === "number" ? r.conf : 1,
      review: !!r.review,
      state: r.state || "observed",
      pinned: !!r.pinned,
      dup: null,
      note: text(r.note),
      deleted: !!r.deleted,
    };
  }

  function create() {
    return {
      records: [],
      pages: {},          // { 页号: {at, count, url, detector, region} }
      anomalies: [],      // [{level, text, page, at, hits}]
      confirmed: false,
      confirmedRevision: -1,
      confirmedAt: 0,
      revision: 0,
      startedAt: Date.now(),
      seq: 0,             // 手工补录编号 / 没有 rid 的兜底编号
      droppedCols: [],    // 用户手动删掉的列名（采集再加回来也不显示、不参与核对）
    };
  }

  function find(pv, rid) {
    if (!pv || !rid) return null;
    return (pv.records || []).find((r) => r.rid === rid) || null;
  }

  /** 内容指纹：优先用 record.js 的，保证两边判"雷同"的口径一致 */
  function signatureOf(r) {
    if (GD.record && GD.record.signature) return GD.record.signature(r);
    return (r.fields || []).map((f) => text(f.v).replace(/\s+/g, " ")).join("\u001f");
  }

  function fieldsText(r) {
    return (r.fields || []).map((f) => text(f.v)).join(" | ");
  }

  /**
   * 重算"疑似重复"。
   * 必须在每次增删改之后整批重算，而不是只标新来的那一批：
   * 用户把两条改成一样了，也要能立刻提示出来。
   */
  function recomputeDup(pv) {
    const active = (pv.records || []).filter((r) => !r.deleted);
    for (const r of active) r.dup = null;
    const first = new Map();
    let n = 0;
    for (const r of active) {
      const sig = signatureOf(r);
      // 全空的记录不参与重复判定，否则一片空行会互相标重复
      if (!sig.replace(/\u001f/g, "")) continue;
      const hit = first.get(sig);
      if (!hit) {
        first.set(sig, r);
        continue;
      }
      if (hit.rid && r.rid && hit.rid === r.rid) continue;
      r.dup = hit.rid || null;
      n++;
    }
    return n;
  }

  /**
   * 把一屏新记录并进预览。
   *
   * 命中同 rid 时分两种：
   *   没被人工改过 → 用新值覆盖（这是重扫，页面可能刚补了数据）；
   *   被人工改过   → 一个字段都不动，只记下"这次自动识别得到的是这些"，
   *                  并放进 conflicts 让界面提示用户，避免静默覆盖。
   */
  function upsert(pv, incoming, opts) {
    const o = opts || {};
    const list = incoming || [];
    const page = Math.max(1, Number(o.page) || 1);
    const now = Date.now();
    let added = 0;
    let updated = 0;
    let kept = 0;
    const conflicts = [];

    for (const src of list) {
      if (!src) continue;
      const r = cloneRecord(src);
      if (!r.rid) {
        pv.seq = (pv.seq || 0) + 1;
        r.rid = "u" + pv.seq;
      }
      const hit = find(pv, r.rid);
      if (!hit) {
        pv.records.push(r);
        added++;
        continue;
      }

      /**
       * 行号被复用了：rid 由「来源 + 表格路径 + 页号 + 行号」组成，
       * 虚拟列表滚动半屏时页号不变、行号又从 1 开始，
       * 新一屏的第 1 行会和上一屏第 1 行撞同一个 rid。
       * 撞上但编号不同、内容也不同 —— 那是另一条记录，不能拿它覆盖旧的，
       * 否则滚过去的记录会一条条消失，最后核对时全被当成"忘删"。
       */
      const oldId = (hit.id && String(hit.id.raw || "").trim()) || "";
      const newId = (r.id && String(r.id.raw || "").trim()) || "";
      if (!hit.pinned && oldId && newId && oldId !== newId && fieldsText(hit) !== fieldsText(r)) {
        pv.seq = (pv.seq || 0) + 1;
        r.rid = `${r.rid}~${pv.seq}`;
        pv.records.push(r);
        added++;
        continue;
      }

      if (hit.pinned) {
        // 人工改过：留一份自动识别的值供对照，但不覆盖
        hit.auto = hit.auto || {
          fields: cloneFields(r.fields),
          conf: r.conf,
          at: now,
        };
        hit.seen = (hit.seen || 1) + 1;
        hit.lastSeenAt = now;
        // 重新采集会先把页号清成 0，这里补回这次真正看到的页
        if (hit.origin && !hit.origin.page) hit.origin.page = page;
        kept++;
        if (fieldsText(hit) !== fieldsText(r)) {
          conflicts.push({ rid: hit.rid, auto: fieldsText(r) });
        }
        continue;
      }
      // 只有内容真的变了才算一次更新。页面每秒重绘一次、每绘一次都算"变了"的话，
      // 用户的确认会被自己反复作废，最后只能一直点确认。
      const before = `${fieldsText(hit)}|${hit.conf}|${hit.id && hit.id.raw}`;
      // 只读屏幕上有的之后，每一屏只带一部分列（横滑过去的那几列这一屏是空的）。
      // 新值是空、旧值有内容就保留旧值，否则往右滑一下就把左边采到的列清空了。
      hit.fields = mergeFields(hit.fields, r.fields);
      hit.id = r.id;
      hit.conf = r.conf;
      hit.review = r.review;
      hit.extras = r.extras || hit.extras;
      hit.origin = Object.assign({}, hit.origin, r.origin, {
        // 页号认第一次看见的那一页：同一行在后续页里被重扫时页号不该跳
        page: hit.origin && hit.origin.page ? hit.origin.page : page,
      });
      hit.lastSeenAt = now;
      if (before !== `${fieldsText(hit)}|${hit.conf}|${hit.id && hit.id.raw}`) updated++;
    }

    if (!pv.pages) pv.pages = {};
    const slot = pv.pages[page] || { at: now, count: 0, url: "", detector: "", region: "" };
    slot.at = now;
    slot.count = Math.max(Number(slot.count) || 0, list.length);
    if (o.url) slot.url = o.url;
    if (o.detector) slot.detector = o.detector;
    if (o.region) slot.region = o.region;
    pv.pages[page] = slot;

    recomputeDup(pv);
    // 没变化就不动 revision：否则用户刚确认完，页面重绘一次就得重新确认
    if (added || updated || conflicts.length) pv.revision++;
    return { added, updated, kept, conflicts, total: pv.records.length };
  }

  /**
   * 采集过程中的异常。
   * 同一句话只留一条（页面上每屏都报"还差 37 条"，用户会被刷屏），
   * 但累加次数，让用户知道这个问题一直存在。
   */
  function addAnomaly(pv, level, message, page) {
    const msg = text(message);
    if (!msg) return null;
    if (!pv.anomalies) pv.anomalies = [];
    const lv = level === "alarm" || level === "warn" ? level : "info";
    const hit = pv.anomalies.find((a) => a.text === msg);
    if (hit) {
      hit.hits = (hit.hits || 1) + 1;
      hit.at = Date.now();
      if (lv === "alarm") hit.level = "alarm";
      else if (lv === "warn" && hit.level !== "alarm") hit.level = "warn";
      return hit;
    }
    const item = { level: lv, text: msg, page: Number(page) || 0, at: Date.now(), hits: 1 };
    pv.anomalies.push(item);
    return item;
  }

  /** 用户改一个字段。第一次改之前把机器识别的值冻结到 auto 里，供"看原始证据"用。 */
  function editField(pv, rid, ci, value) {
    const r = find(pv, rid);
    if (!r) return { ok: false, why: "找不到这条记录" };
    const idx = Number(ci);
    if (!(idx >= 0) || !r.fields || !r.fields[idx]) return { ok: false, why: "找不到这个字段" };

    const f = r.fields[idx];
    const v = text(value);
    if (f.v === v) return { ok: true, changed: false, record: r };

    if (!r.pinned) {
      r.auto = { fields: cloneFields(r.fields), conf: r.conf, at: Date.now() };
    }
    // raw 是"机器读到的原文"，用户改的是 v；raw 只在第一次被改时固定，
    // 之后再改也不会把原始值冲掉——证据链只该有一条。
    if (!f.edited) f.raw = f.v;
    f.v = v;
    f.edited = true;
    f.observed = true;

    // 对齐键被改：跟着更新 id.raw，否则核对时还是拿旧编号去匹配
    const isKey = f.role === "key" || (!hasKeyField(r) && idx === 0);
    if (isKey && r.id) r.id.raw = v;

    r.pinned = true;
    r.state = r.state === "manual" ? "manual" : "confirmed";
    r.editedAt = Date.now();
    r.seen = r.seen || 1;

    recomputeDup(pv);
    pv.revision++;
    return { ok: true, changed: true, record: r, isKey };
  }

  function hasKeyField(r) {
    return (r.fields || []).some((f) => f.role === "key");
  }

  /** 软删除：数据留着，随时能撤销；同时打 pinned，重采不会把这条又拉回来 */
  function deleteRecord(pv, rid) {
    const r = find(pv, rid);
    if (!r) return { ok: false, why: "找不到这条记录" };
    r.deleted = true;
    r.pinned = true;
    r.deletedAt = Date.now();
    recomputeDup(pv);
    pv.revision++;
    return { ok: true, record: r };
  }

  function restoreRecord(pv, rid) {
    const r = find(pv, rid);
    if (!r) return { ok: false, why: "找不到这条记录" };
    r.deleted = false;
    r.deletedAt = 0;
    recomputeDup(pv);
    pv.revision++;
    return { ok: true, record: r };
  }

  /**
   * 手工补一条。
   * data.fields 是 [{k, v}]，顺序就是显示顺序；data.keyCi 指定哪一格是对齐键。
   * 人工填的值给 conf=1：这是用户自己确认过的，不该被当成低可信度。
   */
  function addManual(pv, data) {
    const d = data || {};
    const raw = Array.isArray(d.fields) ? d.fields : [];
    const fields = [];
    let keyCi = Number.isInteger(d.keyCi) ? d.keyCi : 0;
    raw.forEach((f, i) => {
      const v = text(f && f.v);
      fields.push({
        k: text(f && f.k) || `列${i + 1}`,
        ci: i,
        v,
        raw: v,
        role: i === keyCi ? "key" : "",
        edited: true,
        observed: true,
      });
    });
    if (!fields.length) return { ok: false, why: "没有字段" };
    if (keyCi >= fields.length || keyCi < 0) keyCi = 0;
    const key = fields[keyCi] ? fields[keyCi].v : "";
    if (!key) return { ok: false, why: "用来对齐的那一列不能为空" };

    pv.seq = (pv.seq || 0) + 1;
    const rec = {
      rid: "m" + pv.seq,
      seq: pv.records.length + 1,
      fields,
      id: { raw: key, soft: false },
      extras: {},
      origin: {
        detector: "manual",
        source: "user",
        path: "",
        region: "手工补录",
        page: Math.max(1, Object.keys(pv.pages || {}).length || 1),
        scan: 0,
        row: 0,
        url: d.url || "",
        at: Date.now(),
      },
      conf: 1,
      review: false,
      state: "manual",
      pinned: true,
      dup: null,
      note: "手工补录",
      deleted: false,
    };
    pv.records.push(rec);
    recomputeDup(pv);
    pv.revision++;
    return { ok: true, record: rec };
  }

  /** 一条记录是不是"要人看一眼"：结构不完整、探测器自己没把握、或置信度太低 */
  function isSuspect(r) {
    if (!r || r.deleted) return false;
    if (r.review) return true;
    if (typeof r.conf === "number" && r.conf < 0.5) return true;
    if ((r.fields || []).some((f) => f.observed === false)) return true;
    if (GD.record && GD.record.validate) {
      const bad = GD.record.validate(r);
      // "缺少来源探测器"对人工补录不成立，别把它算成识别失败
      return bad.some((m) => m.indexOf("来源探测器") < 0);
    }
    return false;
  }

  function stats(pv) {
    const all = (pv && pv.records) || [];
    const active = all.filter((r) => !r.deleted);
    let fail = 0;
    let lowConf = 0;
    let dup = 0;
    let edited = 0;
    let manual = 0;
    for (const r of active) {
      if (isSuspect(r)) fail++;
      if (typeof r.conf === "number" && r.conf < LOW_CONF) lowConf++;
      if (r.dup) dup++;
      if (r.state === "manual") manual++;
      else if (r.pinned) edited++;
    }
    return {
      total: all.length,
      active: active.length,
      deleted: all.length - active.length,
      pages: Object.keys((pv && pv.pages) || {}).length,
      fail,
      lowConf,
      dup,
      edited,
      manual,
      anomalies: ((pv && pv.anomalies) || []).length,
      alarms: ((pv && pv.anomalies) || []).filter((a) => a.level === "alarm").length,
      confirmed: !!(pv && pv.confirmed),
      startedAt: (pv && pv.startedAt) || 0,
    };
  }

  /**
   * 能不能去核对。
   * block 是硬门槛（一条都没有），warn 只提示不拦——
   * 拦得太死会逼用户为了点"确认"去删掉本来该保留的存疑记录。
   */
  function issues(pv) {
    const s = stats(pv);
    const out = [];
    if (!s.total) {
      out.push({ level: "block", text: "还没有采集到任何记录，先翻页采集再进预览。" });
    } else if (!s.active) {
      out.push({ level: "block", text: "所有记录都被删掉了，没有可以核对的内容。" });
    }
    if (s.fail) {
      out.push({
        level: "warn",
        text: `${s.fail} 条记录识别不完整（缺对齐键或字段为空），核对时这些多半会被当成差异，建议先补齐或删掉。`,
      });
    }
    if (s.dup) {
      out.push({
        level: "warn",
        text: `${s.dup} 条记录与别的记录内容完全一样。如果系统里确实重复录入就留着，否则删掉。`,
      });
    }
    for (const a of (pv && pv.anomalies) || []) {
      if (a.level === "alarm") out.push({ level: "warn", text: a.text });
    }
    return out;
  }

  function canConfirm(pv) {
    return !issues(pv).some((i) => i.level === "block");
  }

  function confirm(pv) {
    const list = issues(pv);
    if (list.some((i) => i.level === "block")) {
      return { ok: false, issues: list, why: list[0].text };
    }
    pv.confirmed = true;
    pv.confirmedRevision = pv.revision;
    pv.confirmedAt = Date.now();
    return { ok: true, issues: list };
  }

  /** 确认之后又改过东西：不能拿旧确认当数，得让用户再看一眼 */
  function needsReconfirm(pv) {
    return !!(pv && pv.confirmed) && pv.revision !== pv.confirmedRevision;
  }

  /**
   * 重新采集。
   * 只清掉"机器采的、人没碰过的"记录；人工改过的和手工补的全部留下，
   * 否则用户辛苦修了半小时，换个筛选条件一点全没了——这是最不能接受的结果。
   */
  function recollect(pv) {
    const before = pv.records.length;
    pv.records = pv.records.filter((r) => r.pinned);
    // 页号保留不动的理由：清成 0 会让记录在重采后、下一次扫描前短暂"没有来源页"，
    // 用户这时打开预览会看到一堆"来源非法"。重采一般从第一页开始，旧页号基本对得上。
    for (const r of pv.records) r.dup = null;
    pv.anomalies = [];
    pv.pages = {};
    pv.confirmed = false;
    pv.confirmedRevision = -1;
    pv.confirmedAt = 0;
    pv.startedAt = Date.now();
    recomputeDup(pv);
    pv.revision++;
    return { kept: pv.records.length, dropped: before - pv.records.length };
  }

  /**
   * 删掉一整列。
   *
   * 为什么不直接 splice 掉字段：cells 是**按位置**跟台账配对的（第 3 列对第 3 列），
   * 删掉一格会让后面所有列整体左移，核对结果全错。
   * 所以标记 dropped，取值时当空串——位置不错，这一列也不再参与比对。
   *
   * 名字要记进 pv.droppedCols：不记的话下一屏采集又把这列加回来，
   * 用户删一次、滚一下又出现，等于没删。
   */
  function dropColumn(pv, name) {
    const k = text(name);
    if (!pv || !k) return { ok: false, why: "没有指定列名" };
    if (!Array.isArray(pv.droppedCols)) pv.droppedCols = [];
    if (pv.droppedCols.indexOf(k) < 0) pv.droppedCols.push(k);
    let touched = 0;
    for (const r of pv.records || []) {
      for (const f of r.fields || []) {
        if (text(f.k) === k && !f.dropped) {
          f.dropped = true;
          touched++;
        }
      }
    }
    recomputeDup(pv);
    pv.revision++;
    return { ok: true, touched, name: k };
  }

  /**
   * 改列名。
   *
   * 卡片列表里有些数字旁边只有图标、没有文字，程序认不出它叫什么，
   * 只能先叫「数值 1」「数值 2」。用户自己知道那是"浏览人数"，
   * 改成台账里的叫法，列配对就能对上——不用等改代码。
   *
   * 必须改所有记录里的这个字段：只改表头不改数据，列会裂成两列。
   */
  function renameColumn(pv, from, to) {
    const a = text(from);
    const b = text(to);
    if (!pv || !a || !b) return { ok: false, why: "列名不能为空" };
    if (a === b) return { ok: true, renamed: 0, name: a };
    if (fieldNames(pv).indexOf(b) >= 0) return { ok: false, why: `已经有「${b}」这一列了` };
    let n = 0;
    for (const r of pv.records || []) {
      for (const f of r.fields || []) {
        if (text(f.k) === a) {
          f.k = b;
          n++;
        }
      }
    }
    if (!n) return { ok: false, why: "没有这一列" };
    if (Array.isArray(pv.droppedCols)) {
      const i = pv.droppedCols.indexOf(a);
      if (i >= 0) pv.droppedCols[i] = b;
    }
    pv.revision++;
    return { ok: true, renamed: n, name: b };
  }

  /** 把删掉的列全部恢复（用户反悔时用） */
  function restoreColumns(pv) {    if (!pv) return 0;
    const n = (pv.droppedCols || []).length;
    for (const r of pv.records || []) {
      for (const f of r.fields || []) if (f.dropped) delete f.dropped;
    }
    pv.droppedCols = [];
    pv.revision++;
    return n;
  }

  function isDroppedCol(pv, name) {
    const k = text(name);
    return !!(k && pv && Array.isArray(pv.droppedCols) && pv.droppedCols.indexOf(k) >= 0);
  }

  /** 活动记录 → 核对层认识的 order。softKey / rowIndex / source 都在 toOrder 里还原 */
  function toOrders(pv) {
    if (!GD.record || !GD.record.toOrder) return [];
    const dropped = new Set((pv && pv.droppedCols) || []);
    return ((pv && pv.records) || [])
      .filter((r) => !r.deleted)
      .map((r) => {
        if (!dropped.size) return GD.record.toOrder(r);
        // 删掉的列置空再转：位置不变（不能 splice），但这一列不参与核对
        const copy = Object.assign({}, r, {
          fields: (r.fields || []).map((f) =>
            dropped.has(text(f.k)) ? Object.assign({}, f, { v: "" }) : f
          ),
        });
        return GD.record.toOrder(copy);
      })
      .filter((o) => text(o.orderId) || (o.cells || []).some((c) => text(c)));
  }

  /** 表头：所有活动记录的字段名并集，按首次出现顺序，预览表格按它出列 */
  function fieldNames(pv) {
    const dropped = new Set((pv && pv.droppedCols) || []);
    const names = [];
    for (const r of (pv && pv.records) || []) {
      if (r.deleted) continue;
      for (const f of r.fields || []) {
        const k = text(f.k);
        if (k && !dropped.has(k) && names.indexOf(k) < 0) names.push(k);
      }
    }
    return names;
  }

  function describe(pv) {
    const s = stats(pv);
    if (!s.total) return "还没有采集到记录";
    const bits = [`${s.active} 条`];
    if (s.pages) bits.push(`${s.pages} 页`);
    if (s.edited) bits.push(`人工改 ${s.edited}`);
    if (s.manual) bits.push(`手工补 ${s.manual}`);
    if (s.deleted) bits.push(`已删 ${s.deleted}`);
    if (s.fail) bits.push(`待确认 ${s.fail}`);
    return bits.join(" · ");
  }

  GD.preview = {
    LOW_CONF,
    create,
    find,
    upsert,
    addAnomaly,
    editField,
    deleteRecord,
    restoreRecord,
    addManual,
    isSuspect,
    stats,
    issues,
    canConfirm,
    confirm,
    needsReconfirm,
    recollect,
    toOrders,
    fieldNames,
    dropColumn,
    renameColumn,
    restoreColumns,
    isDroppedCol,
    describe,
    recomputeDup,
    signatureOf,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.preview;
})(typeof globalThis !== "undefined" ? globalThis : this);
