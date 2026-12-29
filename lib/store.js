"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_DATA_DIR = path.join(os.homedir(), ".cluster", "data", "agent-studio");
const MAX_RUNS = 300;
const MAX_EVENTS = 200;
const MAX_METRICS = 500;
const MAX_SEEN_KEYS = 500;

function sanitizeId(raw, fallbackPrefix = "item") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (cleaned) return cleaned;
  return `${fallbackPrefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
}

function defaultState() {
  return {
    version: 1,
    globalPaused: false,
    triggers: [],
    agents: [],
    runs: [],
    events: [],
    metrics: [],
  };
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function createAgentStudioStore({ dataDir = DEFAULT_DATA_DIR } = {}) {
  const statePath = path.join(dataDir, "state.json");
  let state = loadState();

  function loadState() {
    try {
      if (!fs.existsSync(statePath)) return defaultState();
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (!raw || typeof raw !== "object") return defaultState();
      return {
        version: 1,
        globalPaused: Boolean(raw.globalPaused),
        triggers: Array.isArray(raw.triggers) ? raw.triggers : [],
        agents: Array.isArray(raw.agents) ? raw.agents : [],
        runs: Array.isArray(raw.runs) ? raw.runs.slice(-MAX_RUNS) : [],
        events: Array.isArray(raw.events) ? raw.events.slice(-MAX_EVENTS) : [],
        metrics: Array.isArray(raw.metrics) ? raw.metrics.slice(-MAX_METRICS) : [],
      };
    } catch {
      return defaultState();
    }
  }

  function persist() {
    state.runs = state.runs.slice(-MAX_RUNS);
    state.events = state.events.slice(-MAX_EVENTS);
    state.metrics = state.metrics.slice(-MAX_METRICS);
    writeJsonAtomic(statePath, state);
  }

  function getGlobalPaused() {
    return Boolean(state.globalPaused);
  }

  function setGlobalPaused(paused) {
    state.globalPaused = Boolean(paused);
    persist();
    return state.globalPaused;
  }

  // ---- Triggers ----
  function normalizeTrigger(input = {}, existing = null) {
    const now = new Date().toISOString();
    const id = existing ? existing.id : sanitizeId(input.id || input.name, "trg");
    const kind = ["schedule", "http-poll", "webhook"].includes(input.kind)
      ? input.kind
      : existing
        ? existing.kind
        : "schedule";
    const config = input.config && typeof input.config === "object"
      ? { ...(existing && existing.config ? existing.config : {}), ...input.config }
      : existing && existing.config
        ? { ...existing.config }
        : {};
    if (kind === "webhook" && !config.hookId) {
      config.hookId = id;
    }
    const seenKeys = Array.isArray(input.seenKeys)
      ? input.seenKeys.slice(-MAX_SEEN_KEYS)
      : existing && Array.isArray(existing.seenKeys)
        ? existing.seenKeys.slice(-MAX_SEEN_KEYS)
        : [];
    return {
      id,
      name: String(input.name !== undefined ? input.name : (existing ? existing.name : id)).trim().slice(0, 120) || id,
      description: String(input.description !== undefined ? input.description : (existing ? existing.description : "")).trim().slice(0, 500),
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing ? Boolean(existing.enabled) : true),
      kind,
      mqttTopic: String(
        input.mqttTopic !== undefined
          ? input.mqttTopic
          : (existing ? existing.mqttTopic : (kind === "webhook" ? `pocketcloud/v1/hooks/${config.hookId || id}` : `pocketcloud/v1/triggers/${id}`))
      ).trim(),
      config,
      seenKeys,
      lastFingerprint: input.lastFingerprint !== undefined ? input.lastFingerprint : (existing ? existing.lastFingerprint : null),
      lastFiredAt: input.lastFiredAt !== undefined ? input.lastFiredAt : (existing ? existing.lastFiredAt : null),
      nextRunAt: input.nextRunAt !== undefined ? input.nextRunAt : (existing ? existing.nextRunAt : null),
      fireCount: Number(input.fireCount !== undefined ? input.fireCount : (existing ? existing.fireCount : 0)) || 0,
      lastError: input.lastError !== undefined ? input.lastError : (existing ? existing.lastError : null),
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
  }

  function listTriggers() {
    return state.triggers.map((t) => ({ ...t, seenKeys: (t.seenKeys || []).slice() }));
  }

  function getTrigger(id) {
    return state.triggers.find((t) => t.id === id) || null;
  }

  function upsertTrigger(input = {}) {
    const targetId = input.id ? sanitizeId(input.id, "trg") : null;
    const idx = targetId ? state.triggers.findIndex((t) => t.id === targetId) : -1;
    const existing = idx >= 0 ? state.triggers[idx] : null;
    const next = normalizeTrigger({ ...input, id: existing ? existing.id : (targetId || undefined) }, existing);
    if (idx >= 0) state.triggers[idx] = next;
    else state.triggers.push(next);
    persist();
    return next;
  }

  function patchTrigger(id, patch = {}) {
    const idx = state.triggers.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    const existing = state.triggers[idx];
    const next = normalizeTrigger(patch, existing);
    state.triggers[idx] = next;
    persist();
    return next;
  }

  function deleteTrigger(id) {
    const before = state.triggers.length;
    state.triggers = state.triggers.filter((t) => t.id !== id);
    if (state.triggers.length === before) return false;
    persist();
    return true;
  }

  // ---- Agents ----
  function normalizeAgent(input = {}, existing = null) {
    const now = new Date().toISOString();
    const id = existing ? existing.id : sanitizeId(input.id || input.name, "agt");
    const prevSub = (existing && existing.subscription) || {};
    const inSub = (input.subscription && typeof input.subscription === "object") ? input.subscription : {};
    const prevGuard = (existing && existing.guardrails) || {};
    const inGuard = (input.guardrails && typeof input.guardrails === "object") ? input.guardrails : {};
    const prevAct = (existing && existing.action) || {};
    const inAct = (input.action && typeof input.action === "object") ? input.action : {};
    const prevDone = (existing && existing.onComplete) || {};
    const inDone = (input.onComplete && typeof input.onComplete === "object") ? input.onComplete : {};
    const prevStats = (existing && existing.stats) || {
      totalRuns: 0,
      okRuns: 0,
      failedRuns: 0,
      lastRunAt: null,
      lastStatus: null,
      lastDurationSec: null,
    };

    const actionKind = ["agy", "http", "mqtt", "pipeline"].includes(inAct.kind)
      ? inAct.kind
      : (["agy", "http", "mqtt", "pipeline"].includes(prevAct.kind) ? prevAct.kind : "agy");

    return {
      id,
      name: String(input.name !== undefined ? input.name : (existing ? existing.name : id)).trim().slice(0, 120) || id,
      description: String(input.description !== undefined ? input.description : (existing ? existing.description : "")).trim().slice(0, 600),
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing ? Boolean(existing.enabled) : true),
      tags: Array.isArray(input.tags)
        ? input.tags.map((t) => String(t || "").trim()).filter(Boolean).slice(0, 20)
        : (existing && Array.isArray(existing.tags) ? existing.tags.slice() : []),
      subscription: {
        mqttTopic: String(inSub.mqttTopic !== undefined ? inSub.mqttTopic : (prevSub.mqttTopic || `pocketcloud/v1/triggers/${id}`)).trim(),
        filter: inSub.filter !== undefined ? inSub.filter : (prevSub.filter || null),
      },
      guardrails: {
        cooldownSec: Math.max(0, Number(inGuard.cooldownSec !== undefined ? inGuard.cooldownSec : (prevGuard.cooldownSec ?? 30)) || 0),
        maxRunsPerHour: Math.max(0, Number(inGuard.maxRunsPerHour !== undefined ? inGuard.maxRunsPerHour : (prevGuard.maxRunsPerHour ?? 20)) || 0),
        maxRunsPerDay: Math.max(0, Number(inGuard.maxRunsPerDay !== undefined ? inGuard.maxRunsPerDay : (prevGuard.maxRunsPerDay ?? 100)) || 0),
        maxConcurrent: Math.max(1, Number(inGuard.maxConcurrent !== undefined ? inGuard.maxConcurrent : (prevGuard.maxConcurrent ?? 1)) || 1),
        dedupeKeyTemplate: String(inGuard.dedupeKeyTemplate !== undefined ? inGuard.dedupeKeyTemplate : (prevGuard.dedupeKeyTemplate || "")).trim(),
        dedupeTtlSec: Math.max(0, Number(inGuard.dedupeTtlSec !== undefined ? inGuard.dedupeTtlSec : (prevGuard.dedupeTtlSec ?? 0)) || 0),
      },
      action: {
        ...prevAct,
        ...inAct,
        kind: actionKind,
      },
      onComplete: {
        emitMqttTopic: String(
          inDone.emitMqttTopic !== undefined
            ? inDone.emitMqttTopic
            : (prevDone.emitMqttTopic || "")
        ).trim(),
        emitOnErrorTopic: String(
          inDone.emitOnErrorTopic !== undefined
            ? inDone.emitOnErrorTopic
            : (prevDone.emitOnErrorTopic || "")
        ).trim(),
        metricChannel: String(
          inDone.metricChannel !== undefined
            ? inDone.metricChannel
            : (prevDone.metricChannel || "")
        ).trim(),
        metricMap: inDone.metricMap !== undefined ? inDone.metricMap : (prevDone.metricMap || null),
      },
      memory: input.memory && typeof input.memory === "object"
        ? { ...input.memory }
        : (existing && existing.memory && typeof existing.memory === "object" ? { ...existing.memory } : {}),
      stats: { ...prevStats, ...(input.stats && typeof input.stats === "object" ? input.stats : {}) },
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
  }

  function listAgents() {
    return state.agents.map((a) => ({ ...a }));
  }

  function getAgent(id) {
    return state.agents.find((a) => a.id === id) || null;
  }

  function upsertAgent(input = {}) {
    const targetId = input.id ? sanitizeId(input.id, "agt") : null;
    const idx = targetId ? state.agents.findIndex((a) => a.id === targetId) : -1;
    const existing = idx >= 0 ? state.agents[idx] : null;
    const next = normalizeAgent({ ...input, id: existing ? existing.id : (targetId || undefined) }, existing);
    if (idx >= 0) state.agents[idx] = next;
    else state.agents.push(next);
    persist();
    return next;
  }

  function patchAgent(id, patch = {}) {
    const idx = state.agents.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const existing = state.agents[idx];
    const next = normalizeAgent(patch, existing);
    state.agents[idx] = next;
    persist();
    return next;
  }

  function updateAgentMemory(id, memoryPatch = {}, { replace = false } = {}) {
    const idx = state.agents.findIndex((a) => a.id === id);
    if (idx < 0) return null;
    const existing = state.agents[idx];
    const safePatch = memoryPatch && typeof memoryPatch === "object" && !Array.isArray(memoryPatch) ? memoryPatch : {};
    existing.memory = replace ? { ...safePatch } : { ...(existing.memory || {}), ...safePatch };
    existing.updatedAt = new Date().toISOString();
    persist();
    return existing;
  }

  function deleteAgent(id) {
    const before = state.agents.length;
    state.agents = state.agents.filter((a) => a.id !== id);
    if (state.agents.length === before) return false;
    persist();
    return true;
  }

  // ---- Runs ----
  function addRun(run = {}) {
    const nowMs = Date.now();
    const rec = {
      id: run.id || `run_${nowMs}_${crypto.randomBytes(3).toString("hex")}`,
      agentId: run.agentId || "",
      agentName: run.agentName || run.agentId || "",
      triggerTopic: run.triggerTopic || "",
      eventId: run.eventId || "",
      status: run.status || "running",
      manual: Boolean(run.manual),
      skippedReason: run.skippedReason || null,
      dedupeKey: run.dedupeKey ? String(run.dedupeKey).slice(0, 300) : null,
      actionKind: run.actionKind || "",
      startedAt: run.startedAt || new Date(nowMs).toISOString(),
      finishedAt: run.finishedAt || null,
      durationSec: run.durationSec !== undefined ? run.durationSec : null,
      summary: String(run.summary || "").slice(0, 600),
      outputPreview: String(run.outputPreview || "").slice(0, 2000),
      steps: Array.isArray(run.steps) ? run.steps : [],
      extractedMetrics: run.extractedMetrics || null,
      extractedMemory: run.extractedMemory || null,
      chainedTopic: run.chainedTopic || null,
      error: run.error || null,
      hopCount: Number(run.hopCount || 0) || 0,
    };
    state.runs.push(rec);
    persist();
    return rec;
  }

  function updateRun(id, patch = {}) {
    const idx = state.runs.findIndex((r) => r.id === id);
    if (idx < 0) return null;
    state.runs[idx] = { ...state.runs[idx], ...patch };
    persist();
    return state.runs[idx];
  }

  function listRuns({ agentId = "", status = "", limit = 100 } = {}) {
    const lim = Math.max(1, Math.min(MAX_RUNS, Number(limit) || 100));
    let arr = state.runs.slice().reverse();
    if (agentId) arr = arr.filter((r) => r.agentId === agentId);
    if (status) arr = arr.filter((r) => r.status === status);
    return arr.slice(0, lim);
  }

  function getRun(id) {
    return state.runs.find((r) => r.id === id) || null;
  }

  // ---- Events ----
  function addEvent(evt = {}) {
    const nowMs = Date.now();
    const rec = {
      id: evt.id || `evt_${nowMs}_${crypto.randomBytes(3).toString("hex")}`,
      ts: typeof evt.ts === "number" ? evt.ts : nowMs,
      iso: evt.iso || new Date(nowMs).toISOString(),
      topic: String(evt.topic || "").trim(),
      source: String(evt.source || "mqtt").trim(),
      summary: String(evt.summary || "").slice(0, 400),
      data: evt.data && typeof evt.data === "object" ? evt.data : {},
      matchedAgents: Array.isArray(evt.matchedAgents) ? evt.matchedAgents : [],
    };
    state.events.push(rec);
    persist();
    return rec;
  }

  function updateEvent(id, patch = {}) {
    const idx = state.events.findIndex((e) => e.id === id);
    if (idx < 0) return null;
    state.events[idx] = { ...state.events[idx], ...patch };
    persist();
    return state.events[idx];
  }

  function listEvents({ topic = "", limit = 100 } = {}) {
    const lim = Math.max(1, Math.min(MAX_EVENTS, Number(limit) || 100));
    let arr = state.events.slice().reverse();
    if (topic) arr = arr.filter((e) => e.topic.includes(topic));
    return arr.slice(0, lim);
  }

  // ---- Metrics ----
  function addMetric(entry = {}) {
    const nowMs = typeof entry.ts === "number" && Number.isFinite(entry.ts) ? entry.ts : Date.now();
    const kpis = {};
    if (entry.kpis && typeof entry.kpis === "object") {
      for (const [k, v] of Object.entries(entry.kpis)) {
        const cleanK = String(k || "").trim().slice(0, 64);
        if (!cleanK) continue;
        if (typeof v === "number" && Number.isFinite(v)) kpis[cleanK] = v;
        else if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) kpis[cleanK] = Number(v);
        else if (typeof v === "string" || typeof v === "boolean") kpis[cleanK] = v;
      }
    }
    const rec = {
      id: entry.id || `met_${nowMs}_${crypto.randomBytes(3).toString("hex")}`,
      ts: nowMs,
      iso: entry.iso || new Date(nowMs).toISOString(),
      channel: String(entry.channel || "default").trim().slice(0, 64) || "default",
      agentId: String(entry.agentId || "").trim(),
      source: String(entry.source || "agent").trim(),
      summary: String(entry.summary || "").slice(0, 300),
      kpis,
    };
    state.metrics.push(rec);
    persist();
    return rec;
  }

  function listMetrics({ channel = "", windowHours = 0, limit = 200 } = {}) {
    const lim = Math.max(1, Math.min(MAX_METRICS, Number(limit) || 200));
    const cutoff = windowHours > 0 ? Date.now() - windowHours * 3600 * 1000 : 0;
    let arr = state.metrics.slice();
    if (channel && channel !== "all") arr = arr.filter((m) => m.channel === channel);
    if (cutoff > 0) arr = arr.filter((m) => m.ts >= cutoff);
    return arr.slice(-lim);
  }

  function listMetricChannels() {
    const set = new Set();
    for (const m of state.metrics) {
      if (m.channel) set.add(m.channel);
    }
    return Array.from(set).sort();
  }

  return {
    dataDir,
    statePath,
    sanitizeId,
    getGlobalPaused,
    setGlobalPaused,
    listTriggers,
    getTrigger,
    upsertTrigger,
    patchTrigger,
    deleteTrigger,
    listAgents,
    getAgent,
    upsertAgent,
    patchAgent,
    updateAgentMemory,
    deleteAgent,
    addRun,
    updateRun,
    listRuns,
    getRun,
    addEvent,
    updateEvent,
    listEvents,
    addMetric,
    listMetrics,
    listMetricChannels,
    MAX_SEEN_KEYS,
  };
}

module.exports = {
  DEFAULT_DATA_DIR,
  sanitizeId,
  createAgentStudioStore,
};
