/**
 * formula.js —— 受控派生列公式
 *
 * 模型或用户只能生成下面这种受限公式：
 *   {体重} / ({身高} / 100) ^ 2
 *
 * 支持数字、{字段名}、+ - * / ^、括号，以及 round/abs/min/max。
 * 不执行 JavaScript，不读取系统字段，不修改原始记录。
 */

(function (global) {
  "use strict";

  const GD = (global.__GD = global.__GD || {});
  const FUNCS = new Set(["round", "abs", "min", "max"]);

  function tokenize(source) {
    const s = String(source == null ? "" : source);
    const out = [];
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "{") {
        const end = s.indexOf("}", i + 1);
        if (end < 0) throw new Error("字段引用缺少右花括号");
        const name = s.slice(i + 1, end).trim();
        if (!name) throw new Error("字段引用不能为空");
        out.push({ type: "field", value: name });
        i = end + 1;
        continue;
      }
      if (/[0-9.]/.test(ch)) {
        const m = s.slice(i).match(/^(?:\d+\.?\d*|\.\d+)/);
        if (!m) throw new Error(`数字格式错误：${s.slice(i, i + 12)}`);
        out.push({ type: "number", value: Number(m[0]) });
        i += m[0].length;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const m = s.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/);
        out.push({ type: "name", value: m[0] });
        i += m[0].length;
        continue;
      }
      if ("+-*/^(),".indexOf(ch) >= 0) {
        out.push({ type: ch });
        i++;
        continue;
      }
      throw new Error(`公式里有不支持的字符：${ch}`);
    }
    out.push({ type: "eof" });
    return out;
  }

  function parse(source) {
    const tokens = tokenize(source);
    let pos = 0;
    const peek = () => tokens[pos];
    const take = (type) => {
      if (peek().type !== type) throw new Error(`公式缺少 ${type}`);
      return tokens[pos++];
    };

    function primary() {
      const t = peek();
      if (t.type === "number") {
        pos++;
        return { type: "number", value: t.value };
      }
      if (t.type === "field") {
        pos++;
        return { type: "field", name: t.value };
      }
      if (t.type === "name") {
        pos++;
        const name = t.value.toLowerCase();
        if (!FUNCS.has(name)) throw new Error(`不支持的函数：${t.value}`);
        take("(");
        const args = [];
        if (peek().type !== ")") {
          args.push(expr());
          while (peek().type === ",") {
            pos++;
            args.push(expr());
          }
        }
        take(")");
        return { type: "call", name, args };
      }
      if (t.type === "(") {
        pos++;
        const n = expr();
        take(")");
        return n;
      }
      throw new Error("公式结构不完整");
    }

    function power() {
      let left = primary();
      if (peek().type === "^") {
        pos++;
        left = { type: "binary", op: "^", left, right: power() };
      }
      return left;
    }

    function unary() {
      if (peek().type === "+" || peek().type === "-") {
        const op = tokens[pos++].type;
        return { type: "unary", op, value: unary() };
      }
      return power();
    }

    function term() {
      let left = unary();
      while (peek().type === "*" || peek().type === "/") {
        const op = tokens[pos++].type;
        left = { type: "binary", op, left, right: unary() };
      }
      return left;
    }

    function expr() {
      let left = term();
      while (peek().type === "+" || peek().type === "-") {
        const op = tokens[pos++].type;
        left = { type: "binary", op, left, right: term() };
      }
      return left;
    }

    const root = expr();
    if (peek().type !== "eof") throw new Error("公式末尾有多余内容");
    return root;
  }

  function evaluateAst(node, values) {
    if (!node) return null;
    if (node.type === "number") return node.value;
    if (node.type === "field") {
      const v = values[node.name];
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    }
    if (node.type === "unary") {
      const v = evaluateAst(node.value, values);
      if (v == null) return null;
      return node.op === "-" ? -v : v;
    }
    if (node.type === "binary") {
      const a = evaluateAst(node.left, values);
      const b = evaluateAst(node.right, values);
      if (a == null || b == null) return null;
      if (node.op === "+") return a + b;
      if (node.op === "-") return a - b;
      if (node.op === "*") return a * b;
      if (node.op === "/") return b === 0 ? null : a / b;
      if (node.op === "^") return Math.pow(a, b);
    }
    if (node.type === "call") {
      const args = node.args.map((x) => evaluateAst(x, values));
      if (args.some((x) => x == null)) return null;
      if (node.name === "round") {
        const digits = args.length > 1 ? Math.max(0, Math.min(8, Math.round(args[1]))) : 0;
        return Number(args[0].toFixed(digits));
      }
      if (node.name === "abs") return Math.abs(args[0]);
      if (node.name === "min") return Math.min.apply(null, args);
      if (node.name === "max") return Math.max.apply(null, args);
    }
    return null;
  }

  function fieldsOf(source) {
    return tokenize(source).filter((t) => t.type === "field").map((t) => t.value);
  }

  function validateRule(rule, ledModel) {
    const r = rule || {};
    if (r.action !== "derived") return { ok: r.action === "ignore" || r.action === "manual", errors: [] };
    const errors = [];
    if (!r.target) errors.push("缺少目标列");
    if (!String(r.expression || "").trim()) errors.push("缺少公式");
    const colMap = new Map();
    for (const c of (ledModel && ledModel.columns) || []) {
      if (c && c.name) colMap.set(GD.columns.normHeader(c.name), c);
    }
    if (r.target && !colMap.has(GD.columns.normHeader(r.target))) errors.push(`台账里没有「${r.target}」列`);
    let ast = null;
    if (String(r.expression || "").trim()) {
      try {
        ast = parse(r.expression);
      } catch (e) {
        errors.push(`公式错误：${(e && e.message) || e}`);
      }
    }
    if (ast) {
      for (const f of fieldsOf(r.expression)) {
        if (r.target && GD.columns.normHeader(f) === GD.columns.normHeader(r.target)) {
          errors.push("公式不能引用目标列自身");
          continue;
        }
        if (!colMap.has(GD.columns.normHeader(f))) errors.push(`公式引用了不存在的列「${f}」`);
      }
    }
    return { ok: errors.length === 0, errors, ast };
  }

  function rowValues(rec, ledModel) {
    const out = {};
    for (const c of (ledModel && ledModel.columns) || []) {
      if (!c || !c.name) continue;
      const n = GD.columns.parseNum(rec.cells && rec.cells[c.ci]);
      if (n == null) continue;
      out[c.name] = n;
      out[GD.columns.normHeader(c.name)] = n;
    }
    return out;
  }

  function fieldCi(name, ledModel) {
    const key = GD.columns.normHeader(name);
    const col = (ledModel.columns || []).find((c) => c && GD.columns.normHeader(c.name) === key);
    return col ? col.ci : -1;
  }

  function checkRules(ledger, ledModel, rules) {
    const diffs = [];
    const warnings = [];
    let checks = 0;
    for (const rule of rules || []) {
      if (!rule || rule.enabled === false || rule.action !== "derived") continue;
      const v = validateRule(rule, ledModel);
      if (!v.ok) {
        warnings.push(`派生列「${rule.target || "未命名"}」规则未启用：${v.errors.join("；")}`);
        continue;
      }
      const targetCi = fieldCi(rule.target, ledModel);
      const tolerance = Number.isFinite(Number(rule.tolerance)) ? Math.abs(Number(rule.tolerance)) : 0.01;
      let checked = 0;
      const misses = [];
      for (const rec of ledger || []) {
        const values = rowValues(rec, ledModel);
        const got = evaluateAst(v.ast, values);
        if (got == null) continue;
        let expected = got;
        if (rule.rounding != null) {
          const d = Math.max(0, Math.min(8, Math.round(Number(rule.rounding) || 0)));
          expected = Number(expected.toFixed(d));
        }
        const stored = GD.columns.parseNum(rec.cells && rec.cells[targetCi]);
        if (stored == null) continue;
        checked++;
        checks++;
        if (Math.abs(stored - expected) <= tolerance) continue;
        const shown = rec.display && rec.display[targetCi] != null
          ? String(rec.display[targetCi])
          : String(rec.cells && rec.cells[targetCi] != null ? rec.cells[targetCi] : stored);
        misses.push({ rec, expected, stored, shown });
      }
      if (!checked) {
        warnings.push(`派生列「${rule.target}」没有找到可计算的完整数值行`);
        continue;
      }
      for (const m of misses.slice(0, 100)) {
        diffs.push({
          type: "derived_error",
          kind: "derived_error",
          orderId: m.rec.cells && m.rec.cells[0] ? String(m.rec.cells[0]) : "",
          field: { name: rule.target, sysName: "", ledName: rule.target, ledCi: targetCi },
          systemValue: "",
          ledgerValue: m.shown,
          computedValue: String(m.expected),
          how: "derived",
          ruleNote: `按公式 ${rule.expression} 计算应为 ${m.expected}`,
          needReview: true,
          confidence: 0.8,
          message: `台账「${rule.target}」第${m.rec.rowIndex}行保存为 ${m.shown}，按公式计算应为 ${m.expected}`,
          suggestion: `检查这一行的输入列，或修改该列保存值。公式：${rule.expression}`,
          evidence: {
            system: null,
            ledger: {
              sheet: ledModel.name,
              row: m.rec.rowIndex,
              column: rule.target,
              colIndex: targetCi + 1,
              value: m.shown,
            },
            rule: rule.expression,
          },
          ledgerOrder: m.rec,
          derivedRule: rule,
        });
      }
      if (misses.length > 100) warnings.push(`派生列「${rule.target}」差异超过 100 行，只列前 100 行`);
    }
    return { diffs, warnings, checks };
  }

  GD.formula = {
    tokenize,
    parse,
    fieldsOf,
    evaluateAst,
    validateRule,
    checkRules,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = GD.formula;
})(typeof globalThis !== "undefined" ? globalThis : this);
