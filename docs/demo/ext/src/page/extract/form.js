/**
 * extract/form.js —— 表单控件的真实值
 *
 * 现在采集只用 textContent。遇到"可编辑表格"（单元格里是 input/select）
 * 就会读出空串——用户看到的是"这一列全是空的"，然后报成假缺失。
 *
 * 这个模块只做一件事：给定一个元素，判断它"看得见的文字"到底是什么。
 * 表格、卡片、键值区都应该走它，这样控件值在哪儿都不会漏。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const U = GD.extractUtil;
  if (!GD.extractUtil) throw new Error("[采集] extract/util.js 必须先加载");

  const CONTROLS = "input, select, textarea, [contenteditable='true']";

  /** 单个控件当前的值 */
  function readControlValue(el) {
    if (!el || !el.tagName) return "";
    const tag = el.tagName;

    if (tag === "SELECT") {
      const opts = el.selectedOptions || (el.options ? Array.from(el.options).filter((o) => o.selected) : []);
      return U.clean(Array.from(opts || []).map((o) => o.textContent).join(" "));
    }

    if (tag === "INPUT") {
      const type = String(el.type || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        if (!el.checked) return "";
        // 没有 value 或 value 是默认 on，就当作"是"
        const v = U.clean(el.value);
        return v && v !== "on" ? v : "是";
      }
      if (type === "hidden" || type === "file" || type === "password") return "";
      return U.clean(el.value);
    }

    if (tag === "TEXTAREA") return U.clean(el.value);

    if (el.getAttribute && el.getAttribute("contenteditable") === "true") {
      return U.text(el, 400);
    }
    return "";
  }

  /** 元素里所有控件的值（按 DOM 顺序，去重后拼起来） */
  function controlValues(el) {
    if (!el.querySelectorAll) return [];
    const nodes = el.querySelectorAll(CONTROLS);
    const out = [];
    for (const n of nodes) {
      if (n.tagName === "INPUT" && String(n.type || "").toLowerCase() === "hidden") continue;
      if (!U.hasBox(n) && n.tagName !== "SELECT") continue;
      const v = readControlValue(n);
      if (v && out.indexOf(v) === -1) out.push(v);
    }
    return out;
  }

  /** 元素的占位提示，用来判断"读到的文字是不是假内容" */
  function placeholderOf(el) {
    if (!el || !el.querySelectorAll) return "";
    const n = el.querySelector("input, textarea");
    if (!n) return "";
    return U.clean(n.getAttribute("placeholder") || "");
  }

  /**
   * 一个元素"看得见的文字"。
   * 有控件且控件里有值时优先取控件值——这样可编辑表格不会读成空。
   */
  function cellText(el) {
    if (!el) return "";
    const plain = U.visibleText(el, 400);
    const hasControl = el.querySelector ? el.querySelector(CONTROLS) : null;
    if (!hasControl) return plain;

    const values = controlValues(el);
    if (!values.length) return plain;

    const joined = values.join(" ");
    // 下拉框只有选中项算数：它的 textContent 包含全部选项，绝不能拿它当值
    if (el.querySelector && el.querySelector("select")) return joined;
    // 文字本身就是控件值（浏览器里 span 与 input 并存时常见），直接用
    if (plain && (plain === joined || plain.indexOf(joined) !== -1)) return plain;
    // 文字是占位提示或空，说明真实内容在控件里
    const ph = placeholderOf(el);
    if (!plain || (ph && plain === ph)) return joined;
    // 文字与控件值都非空且不同：可能是"显示值 + 隐藏值"，取文字（用户看到的就是它）
    return plain;
  }

  GD.extractForm = {
    readControlValue,
    controlValues,
    cellText,
    placeholderOf,
    CONTROLS,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.extractForm;
})(typeof globalThis !== "undefined" ? globalThis : this);
