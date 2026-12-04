/**
 * session.js —— 翻页/滚动时的记录累积与横向列合并
 *
 * 这一层只做纯数据运算，不碰 DOM，方便单元测试。
 * 它解决三个真实问题：
 *   1. 软键（class-name / classname）不能用工单号归一化去重；
 *   2. 同一编号确实可能出现两条记录（同一客户多笔、同一属性多段），不能互相覆盖；
 *   3. 左右滑动时页面只渲染一部分列，要把同一条记录的不同列按表头拼回一行。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const nz = GD.norm;

  const text = (v) => String(v == null ? "" : v).trim();

  function headerKey(name, ci) {
    const n = GD.columns && GD.columns.normHeader
      ? GD.columns.normHeader(name)
      : nz.normalizeText(name);
    // 空表头没有稳定的跨页身份，只能按当前位置区分，避免把两列空表头硬拼在一起。
    return n || `blank:${ci}`;
  }

  /**
   * 把当前页的列并入累积布局，返回规范列与“当前页列号 → 规范列号”的映射。
   * 已有列的位置永远不变，新列追加在右边，所以用户手动配好的列不会因横向滚动失效。
   */
  function mergeLayout(layout, pageMeta) {
    const next = (layout || []).map((c) => Object.assign({}, c, {
      samples: Array.isArray(c.samples) ? c.samples.slice() : [],
      values: Array.isArray(c.values) ? c.values.slice() : [],
    }));
    const byKey = new Map(next.map((c) => [c.layoutKey, c]));
    const pageMap = [];
    const occurrences = new Map();

    for (const pm of pageMeta || []) {
      const base = headerKey(pm.name, pm.ci);
      const n = (occurrences.get(base) || 0) + 1;
      occurrences.set(base, n);
      const key = `${base}\u0001${n}`;

      let cm = byKey.get(key);
      if (!cm) {
        cm = Object.assign({}, pm, {
          ci: next.length,
          layoutKey: key,
          samples: [],
          values: [],
        });
        next.push(cm);
        byKey.set(key, cm);
      }
      pageMap[pm.ci] = cm.ci;
      mergeMeta(cm, pm);
    }

    return { meta: next, map: pageMap };
  }

  function mergeMeta(target, src) {
    if (!target.name && src.name) target.name = src.name;
    if ((!target.type || target.type === "empty") && src.type) target.type = src.type;
    if (!target.role && src.role) target.role = src.role;
    target.filled = Math.max(Number(target.filled) || 0, Number(src.filled) || 0);
    target.uniqueRate = Math.max(Number(target.uniqueRate) || 0, Number(src.uniqueRate) || 0);

    const addUnique = (dst, vals, limit) => {
      const seen = new Set(dst.map((v) => nz.normalizeText(v)).filter(Boolean));
      for (const v of vals || []) {
        const k = nz.normalizeText(v);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        dst.push(v);
        if (dst.length >= limit) break;
      }
    };
    addUnique(target.samples, src.samples, 12);
    addUnique(target.values, src.values, 600);
  }

  /** 当前页列号 → 累积列号；复合键返回数组，行序返回 -1 */
  function remapKey(spec, map) {
    if (Array.isArray(spec)) {
      return spec.map((ci) => map[ci]).filter((ci) => Number.isInteger(ci) && ci >= 0);
    }
    if (Number.isInteger(spec) && spec >= 0) {
      return Number.isInteger(map[spec]) ? map[spec] : -1;
    }
    return spec;
  }

  /** 把一条记录从“当前页列位”搬到“累积列位” */
  function alignOrder(order, pageMeta, pageMap, width) {
    const cells = new Array(Math.max(0, width || 0)).fill("");
    const observed = new Array(Math.max(0, width || 0)).fill(false);
    const src = order.cells || [];
    const srcObserved = Array.isArray(order.observed) ? order.observed : null;
    for (let pci = 0; pci < (pageMeta || []).length; pci++) {
      const target = pageMap[pci];
      if (!Number.isInteger(target) || target < 0) continue;
      cells[target] = text(src[pci]);
      observed[target] = srcObserved ? srcObserved[pci] !== false : pci < src.length;
    }
    return Object.assign({}, order, { cells, observed });
  }

  function mergeCells(oldCells, newCells) {
    const n = Math.max((oldCells || []).length, (newCells || []).length);
    const out = new Array(n).fill("");
    for (let i = 0; i < n; i++) {
      out[i] = text((newCells || [])[i]);
      if (!out[i]) out[i] = text((oldCells || [])[i]);
    }
    return out;
  }

  function mergeObserved(oldObserved, newObserved, width) {
    const out = new Array(Math.max(width || 0, (oldObserved || []).length, (newObserved || []).length))
      .fill(false);
    for (let i = 0; i < out.length; i++) {
      out[i] = Boolean((newObserved || [])[i] || (oldObserved || [])[i]);
    }
    return out;
  }

  function mergeRecord(oldOrder, newOrder) {
    const cells = mergeCells(oldOrder && oldOrder.cells, newOrder && newOrder.cells);
    return Object.assign({}, oldOrder, newOrder, {
      cells,
      observed: mergeObserved(
        oldOrder && oldOrder.observed,
        newOrder && newOrder.observed,
        cells.length
      ),
      rowIndex: newOrder.rowIndex || (oldOrder && oldOrder.rowIndex) || 0,
    });
  }

  function baseKey(order) {
    const raw = text(order && order.orderId);
    const id = order && order.softKey ? raw : nz.normalizeOrderId(raw);
    return `${order && order.softKey ? "soft" : "id"}:${id}`;
  }

  function fingerprint(order) {
    return (order && order.cells ? order.cells : [])
      .map((c) => text(c).replace(/\u001f/g, " "))
      .join("\u001f");
  }

  function compatible(a, b) {
    const ac = (a && a.cells) || [];
    const bc = (b && b.cells) || [];
    let overlap = 0;
    let equal = 0;
    for (let i = 0; i < Math.max(ac.length, bc.length); i++) {
      const x = text(ac[i]);
      const y = text(bc[i]);
      if (!x || !y) continue;
      overlap++;
      if (x === y) equal++;
      else return false; // 同一位置同时有值却不同，说明不是同一条
    }
    return overlap > 0 && equal > 0;
  }

  /**
   * 把一批已经对齐到累积列位的记录并入 session。
   * 普通唯一编号按编号更新；软键/同页重复编号按内容保留，避免互相覆盖。
   */
  function addPage(session, orders) {
    const list = orders || [];
    const counts = new Map();
    for (const o of list) {
      const b = baseKey(o);
      counts.set(b, (counts.get(b) || 0) + 1);
    }

    const contentSeen = new Map();
    const dupSeen = new Map();
    const usedDupKeys = new Set();
    let added = 0;
    let updated = 0;

    for (const o of list) {
      const b = baseKey(o);
      const duplicateInPage = (counts.get(b) || 0) > 1;
      let key = b;

      if (o.softKey) {
        // 横向滚动时，同一条软键记录会分几次出现：有共同列且无冲突就合并。
        // 不同分段里同名但内容冲突的记录，用内容指纹分开保存。
        const candidate = session.get(b);
        if (!duplicateInPage && candidate && compatible(candidate, o)) {
          session.set(b, mergeRecord(candidate, o));
          updated++;
          continue;
        }
        const fb = `${b}\u001e${fingerprint(o)}`;
        const n = (contentSeen.get(fb) || 0) + 1;
        contentSeen.set(fb, n);
        key = n > 1 ? `${fb}\u001e${n}` : fb;
      } else if (duplicateInPage) {
        // 同一编号在同一页出现多次是合法的“多条记录”，不能像唯一编号那样覆盖。
        // 横滑后内容指纹会因为多出一列而变化，所以键要按“同编号下的稳定序号”保存；
        // 重扫时先用已有内容找最像的那一条，避免把旧记录当成新记录再加一遍。
        dupSeen.set(b, (dupSeen.get(b) || 0) + 1);
        let matched = null;
        const candidates = [b].concat(Array.from(session.keys()).filter((k) => k !== b && k.startsWith(`${b}\u001e#`)));
        for (const k of candidates) {
          if (usedDupKeys.has(k)) continue;
          const old = session.get(k);
          if (old && compatible(old, o)) { matched = k; break; }
        }
        if (matched) {
          key = matched;
        } else {
          let n = Math.max(1, dupSeen.get(b) || 1);
          key = `${b}\u001e#${n}`;
          while (usedDupKeys.has(key) || session.has(key)) key = `${b}\u001e#${++n}`;
        }
        usedDupKeys.add(key);
      }

      const old = session.get(key);
      if (old) {
        session.set(key, mergeRecord(old, o));
        updated++;
      } else {
        session.set(key, o);
        added++;
      }
    }

    return { added, updated };
  }

  /** 页面指纹要包含单元格内容：同一批编号但状态变了，也必须重新核对 */
  function pageSignature(orders, layoutMeta) {
    return JSON.stringify({
      headers: (layoutMeta || []).map((c) => text(c.name)),
      rows: (orders || []).map((o) => [
        o.softKey ? "s" : "n",
        text(o.orderId),
        (o.cells || []).map(text),
      ]),
    });
  }

  GD.session = {
    mergeLayout,
    remapKey,
    alignOrder,
    addPage,
    pageSignature,
    baseKey,
    fingerprint,
    compatible,
    mergeCells,
    mergeObserved,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.session;
})(typeof globalThis !== "undefined" ? globalThis : this);
