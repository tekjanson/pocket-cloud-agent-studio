"use strict";

function getByPath(obj, dotPath) {
  if (obj === null || obj === undefined) return undefined;
  const clean = String(dotPath || "").trim();
  if (!clean) return obj;
  const tokens = [];
  for (const part of clean.split(".")) {
    if (!part) continue;
    const re = /([^[\]]+)|\[(\d+)\]/g;
    let m;
    while ((m = re.exec(part)) !== null) {
      if (m[1] !== undefined) tokens.push(m[1]);
      else if (m[2] !== undefined) tokens.push(Number(m[2]));
    }
  }
  let cur = obj;
  for (const tok of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof tok === "string" && (tok === "__proto__" || tok === "constructor" || tok === "prototype")) {
      return undefined;
    }
    cur = cur[tok];
  }
  return cur;
}

function renderTemplate(str, ctx = {}) {
  if (typeof str !== "string") return str;
  return str.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawPath) => {
    const val = getByPath(ctx, rawPath);
    if (val === undefined || val === null) return "";
    if (typeof val === "object") {
      try {
        return JSON.stringify(val);
      } catch {
        return "";
      }
    }
    return String(val);
  });
}

function renderDeep(val, ctx = {}) {
  if (typeof val === "string") return renderTemplate(val, ctx);
  if (Array.isArray(val)) return val.map((item) => renderDeep(item, ctx));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = renderDeep(v, ctx);
    }
    return out;
  }
  return val;
}

function evaluateRule(rule, ctx) {
  if (!rule || typeof rule !== "object") return true;
  if (Array.isArray(rule.all)) {
    return rule.all.every((sub) => evaluateRule(sub, ctx));
  }
  if (Array.isArray(rule.any)) {
    return rule.any.some((sub) => evaluateRule(sub, ctx));
  }
  if (rule.path !== undefined) {
    const actual = getByPath(ctx, rule.path);
    const op = String(rule.op || "eq").toLowerCase();
    const expected = rule.value;
    switch (op) {
      case "eq":
        return actual === expected || (actual !== undefined && expected !== undefined && String(actual) === String(expected));
      case "neq":
        return !(actual === expected || (actual !== undefined && expected !== undefined && String(actual) === String(expected)));
      case "gt":
        return Number(actual) > Number(expected);
      case "gte":
        return Number(actual) >= Number(expected);
      case "lt":
        return Number(actual) < Number(expected);
      case "lte":
        return Number(actual) <= Number(expected);
      case "contains":
        if (Array.isArray(actual)) return actual.includes(expected);
        return String(actual ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
      case "not_contains":
        if (Array.isArray(actual)) return !actual.includes(expected);
        return !String(actual ?? "").toLowerCase().includes(String(expected ?? "").toLowerCase());
      case "regex":
        try {
          return new RegExp(String(expected || ""), rule.flags || "i").test(String(actual ?? ""));
        } catch {
          return false;
        }
      case "exists": {
        const present = actual !== undefined && actual !== null && actual !== "";
        return expected === false ? !present : present;
      }
      default:
        return true;
    }
  }
  // Flat shorthand: { "data.status": "ok", ... }
  for (const [key, expected] of Object.entries(rule)) {
    const actual = getByPath(ctx, key);
    if (expected && typeof expected === "object" && !Array.isArray(expected) && expected.op) {
      if (!evaluateRule({ path: key, ...expected }, ctx)) return false;
      continue;
    }
    if (actual !== expected && String(actual ?? "") !== String(expected ?? "")) {
      return false;
    }
  }
  return true;
}

function evaluateFilter(filter, ctx = {}) {
  if (!filter) return true;
  if (typeof filter !== "object") return true;
  if (Object.keys(filter).length === 0) return true;
  return evaluateRule(filter, ctx);
}

function parseCronField(field, min, max) {
  const out = new Set();
  const clean = String(field || "*").trim();
  if (!clean) return out;
  for (const part of clean.split(",")) {
    const tok = part.trim();
    if (!tok) continue;
    let rangePart = tok;
    let step = 1;
    if (tok.includes("/")) {
      const [r, s] = tok.split("/");
      rangePart = r || "*";
      step = Math.max(1, parseInt(s, 10) || 1);
    }
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-");
        start = Math.max(min, parseInt(a, 10));
        end = Math.min(max, parseInt(b, 10));
      } else {
        const single = parseInt(rangePart, 10);
        if (!Number.isFinite(single)) continue;
        start = single;
        end = tok.includes("/") ? max : single;
      }
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    for (let v = start; v <= end; v += step) {
      if (v >= min && v <= max) out.add(v);
    }
  }
  return out;
}

function matchesCron(expr, date = new Date()) {
  const fields = String(expr || "").trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return false;
  const [minF, hourF, domF, monF, dowF] = fields;
  const minutes = parseCronField(minF, 0, 59);
  const hours = parseCronField(hourF, 0, 23);
  const doms = parseCronField(domF, 1, 31);
  const mons = parseCronField(monF, 1, 12);
  const dows = parseCronField(dowF.replace(/7/g, "0"), 0, 6);
  if (!minutes.has(d.getMinutes())) return false;
  if (!hours.has(d.getHours())) return false;
  if (!mons.has(d.getMonth() + 1)) return false;
  const domAny = domF === "*";
  const dowAny = dowF === "*";
  const domOk = doms.has(d.getDate());
  const dowOk = dows.has(d.getDay());
  if (!domAny && !dowAny) return domOk || dowOk;
  return domOk && dowOk;
}

function computeNextRun(config = {}, fromMs = Date.now()) {
  const cron = String(config.cron || "").trim();
  if (cron && cron.split(/\s+/).length === 5) {
    // Advance minute-by-minute up to 31 days
    const startMin = Math.floor(fromMs / 60000) * 60000 + 60000;
    const maxIter = 31 * 24 * 60;
    for (let i = 0; i < maxIter; i++) {
      const candidate = new Date(startMin + i * 60000);
      if (matchesCron(cron, candidate)) return candidate.toISOString();
    }
    return null;
  }
  const intervalSec = Math.max(5, Number(config.intervalSec || 3600) || 3600);
  return new Date(fromMs + intervalSec * 1000).toISOString();
}

function tryParseJson(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractLineJson(text, marker) {
  const idx = text.indexOf(marker);
  if (idx < 0) return null;
  const after = text.slice(idx + marker.length).trimStart();
  if (!after.startsWith("{")) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = 0; i < after.length; i++) {
    const ch = after[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return tryParseJson(after.slice(0, i + 1));
      }
    }
  }
  return null;
}

function extractStructuredBlocks(text) {
  const src = String(text || "");
  let metrics = null;
  let memory = null;

  const metricsFence = src.match(/```metrics-json\s*([\s\S]*?)```/i);
  if (metricsFence) metrics = tryParseJson(metricsFence[1]);
  if (!metrics) metrics = extractLineJson(src, "METRICS_JSON:");

  const memoryFence = src.match(/```memory-json\s*([\s\S]*?)```/i);
  if (memoryFence) memory = tryParseJson(memoryFence[1]);
  if (!memory) memory = extractLineJson(src, "MEMORY_JSON:");

  return { metrics, memory };
}

module.exports = {
  getByPath,
  renderTemplate,
  renderDeep,
  evaluateFilter,
  parseCronField,
  matchesCron,
  computeNextRun,
  extractStructuredBlocks,
};
