"use strict";

const { loadShared } = require("./shared-loader");
const eventBus = loadShared("event-bus");
const { getByPath, renderTemplate, renderDeep, evaluateFilter, extractStructuredBlocks } = require("./template-engine");

const MAX_HOP_COUNT = 6;
const MAX_SEEN_EVENT_IDS = 1000;
const MAX_DEDUPE_KEYS = 500;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createAgentRunner({
  store,
  bus = null,
  emitToBus,
  clusterAgentUrl = "http://127.0.0.1:8080",
  resolveClusterToken = () => "",
  fetchFn = globalThis.fetch,
  agyPollIntervalMs = 2000,
  agyTimeoutMs = 600000,
  onUpdate = null,
} = {}) {
  const baseClusterUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const activeCounts = new Map();
  const seenEventIds = [];
  const seenEventSet = new Set();
  const recentDedupeKeys = new Map(); // agentId -> Map<key, ts>
  const subscriptions = new Map(); // topicFilter -> unsubscribe fn
  const inFlight = new Set();

  function notify(kind, payload) {
    if (typeof onUpdate === "function") {
      try {
        onUpdate(kind, payload);
      } catch {}
    }
  }

  function rememberEventId(id) {
    if (!id) return false;
    if (seenEventSet.has(id)) return true;
    seenEventSet.add(id);
    seenEventIds.push(id);
    if (seenEventIds.length > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.shift();
      seenEventSet.delete(oldest);
    }
    return false;
  }

  function syncSubscriptions() {
    if (!bus || typeof bus.subscribe !== "function") return;
    const needed = new Set();
    for (const agent of store.listAgents()) {
      const filter = agent.subscription && agent.subscription.mqttTopic ? agent.subscription.mqttTopic.trim() : "";
      if (filter) needed.add(filter);
    }
    for (const [filter, unsub] of subscriptions.entries()) {
      if (!needed.has(filter)) {
        try { unsub(); } catch {}
        subscriptions.delete(filter);
      }
    }
    for (const filter of needed) {
      if (!subscriptions.has(filter)) {
        const unsub = bus.subscribe(filter, (msg) => {
          const payload = msg.json && typeof msg.json === "object"
            ? msg.json
            : { raw: msg.payload, data: { value: msg.payload } };
          handleIncomingMessage(msg.topic, payload, { source: "mqtt" }).catch(() => {});
        });
        subscriptions.set(filter, unsub);
      }
    }
  }

  function countAgentRunsSince(agentId, cutoffMs) {
    return store
      .listRuns({ agentId, limit: 300 })
      .filter((r) => {
        if (r.status === "skipped") return false;
        const ts = Date.parse(r.startedAt || "");
        return Number.isFinite(ts) && ts >= cutoffMs;
      }).length;
  }

  function checkGuardrails(agent, ctx, { manual = false } = {}) {
    if (manual) return { ok: true };
    const g = agent.guardrails || {};
    const active = activeCounts.get(agent.id) || 0;
    const maxConcurrent = Math.max(1, Number(g.maxConcurrent || 1) || 1);
    if (active >= maxConcurrent) {
      return { ok: false, reason: `max_concurrent(${active}>=${maxConcurrent})` };
    }
    const nowMs = Date.now();
    if (g.cooldownSec > 0 && agent.stats && agent.stats.lastRunAt) {
      const elapsedSec = (nowMs - Date.parse(agent.stats.lastRunAt)) / 1000;
      if (Number.isFinite(elapsedSec) && elapsedSec < g.cooldownSec) {
        return { ok: false, reason: `cooldown(${Math.ceil(g.cooldownSec - elapsedSec)}s_left)` };
      }
    }
    if (g.maxRunsPerHour > 0) {
      const hourly = countAgentRunsSince(agent.id, nowMs - 3600 * 1000);
      if (hourly >= g.maxRunsPerHour) {
        return { ok: false, reason: `max_runs_per_hour(${hourly}>=${g.maxRunsPerHour})` };
      }
    }
    if (g.maxRunsPerDay > 0) {
      const daily = countAgentRunsSince(agent.id, nowMs - 24 * 3600 * 1000);
      if (daily >= g.maxRunsPerDay) {
        return { ok: false, reason: `max_runs_per_day(${daily}>=${g.maxRunsPerDay})` };
      }
    }
    let dedupeKey = null;
    if (g.dedupeKeyTemplate) {
      const key = String(renderTemplate(g.dedupeKeyTemplate, ctx) || "").trim();
      if (key) {
        const ttlMs = g.dedupeTtlSec > 0 ? g.dedupeTtlSec * 1000 : 0;
        const persistWindowMs = ttlMs > 0 ? ttlMs : 24 * 3600 * 1000;
        let map = recentDedupeKeys.get(agent.id);
        if (!map) {
          map = new Map();
          recentDedupeKeys.set(agent.id, map);
        }
        const prevTs = map.get(key);
        if (prevTs !== undefined && (ttlMs === 0 || nowMs - prevTs < ttlMs)) {
          return { ok: false, reason: `dedupe(${key})` };
        }
        const priorPersisted = store
          .listRuns({ agentId: agent.id, limit: 100 })
          .find((r) => {
            if (!r || r.status === "skipped" || r.dedupeKey !== key) return false;
            const ts = Date.parse(r.startedAt || "");
            return Number.isFinite(ts) && nowMs - ts < persistWindowMs;
          });
        if (priorPersisted) {
          map.set(key, Date.parse(priorPersisted.startedAt || "") || nowMs);
          return { ok: false, reason: `dedupe(${key})` };
        }
        map.set(key, nowMs);
        if (map.size > MAX_DEDUPE_KEYS) {
          const oldestKey = map.keys().next().value;
          map.delete(oldestKey);
        }
        dedupeKey = key;
      }
    }
    return { ok: true, dedupeKey };
  }

  function buildAuthHeaders(extra = {}, useClusterToken = false) {
    const headers = { ...extra };
    if (useClusterToken) {
      const tok = resolveClusterToken();
      if (tok && !headers["X-Cluster-Token"]) headers["X-Cluster-Token"] = tok;
    }
    return headers;
  }

  async function executeHttpAction(spec, ctx) {
    const url = renderTemplate(String(spec.url || "").trim(), ctx);
    if (!url) throw new Error("http action missing url");
    const method = String(spec.method || "GET").toUpperCase();
    const rawHeaders = spec.headers && typeof spec.headers === "object" ? renderDeep(spec.headers, ctx) : {};
    const headers = buildAuthHeaders(rawHeaders, Boolean(spec.useClusterToken));
    const opts = {
      method,
      headers,
      signal: AbortSignal.timeout(Math.max(1000, Number(spec.timeoutMs || 30000) || 30000)),
    };
    if (method !== "GET" && method !== "HEAD" && spec.body !== undefined) {
      const renderedBody = renderDeep(spec.body, ctx);
      if (!headers["Content-Type"] && !headers["content-type"]) {
        headers["Content-Type"] = "application/json";
      }
      opts.body = typeof renderedBody === "string" ? renderedBody : JSON.stringify(renderedBody);
    }
    const res = await fetchFn(url, opts);
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { rawText };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}: ${rawText.slice(0, 240)}`);
    }
    return {
      ok: true,
      status: res.status,
      data: parsed,
      text: rawText.slice(0, 4000),
    };
  }

  async function executeMqttAction(spec, ctx, hopCount) {
    const topic = renderTemplate(String(spec.topic || "").trim(), ctx);
    if (!topic) throw new Error("mqtt action missing topic");
    const payload = spec.payload !== undefined ? renderDeep(spec.payload, ctx) : { data: ctx.data };
    const wrapped = payload && typeof payload === "object" && !Array.isArray(payload)
      ? { ...payload, _hopCount: hopCount + 1 }
      : { value: payload, _hopCount: hopCount + 1 };
    const env = emitToBus(topic, wrapped);
    return { ok: true, topic, eventId: env && env.id ? env.id : null, data: wrapped };
  }

  async function executeAgyAction(spec, agent, ctx) {
    const prompt = renderTemplate(String(spec.promptTemplate || spec.prompt || "").trim(), ctx);
    if (!prompt) throw new Error("agy action missing promptTemplate");
    const title = renderTemplate(String(spec.title || `${agent.name}: {{topic}}`), ctx).slice(0, 120);
    const payload = {
      title,
      prompt,
      workspace: spec.workspace || "pocket-cloud",
      mode: ["auto", "plan", "safe"].includes(spec.mode) ? spec.mode : "auto",
      source: `agent-studio:${agent.id}`,
    };
    if (spec.model) payload.model = spec.model;
    if (spec.harness) payload.harness = spec.harness;

    const qRes = await fetchFn(`${baseClusterUrl}/api/agy/queue`, {
      method: "POST",
      headers: buildAuthHeaders({ "Content-Type": "application/json" }, true),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const qBody = await qRes.json().catch(() => ({}));
    if (!qRes.ok || !qBody.job || !qBody.job.id) {
      throw new Error(qBody.error || `AGY queue HTTP ${qRes.status}`);
    }
    const job = qBody.job;
    if (spec.fireAndForget) {
      return {
        ok: true,
        queued: true,
        jobId: job.id,
        text: `Queued AGY job ${job.id}`,
        data: job,
      };
    }

    const deadline = Date.now() + Math.max(5000, Number(spec.timeoutMs || agyTimeoutMs) || agyTimeoutMs);
    while (Date.now() < deadline) {
      await sleep(agyPollIntervalMs);
      const pollRes = await fetchFn(`${baseClusterUrl}/api/agy/queue`, {
        headers: buildAuthHeaders({}, true),
        signal: AbortSignal.timeout(15000),
      });
      if (!pollRes.ok) continue;
      const pollBody = await pollRes.json().catch(() => ({}));
      const items = Array.isArray(pollBody.queue) ? pollBody.queue : (Array.isArray(pollBody.jobs) ? pollBody.jobs : []);
      const found = items.find((j) => j && j.id === job.id);
      if (!found) continue;
      if (found.status === "done") {
        const text = String(found.resultPreview || found.output || "").trim();
        return { ok: true, jobId: job.id, text, data: found };
      }
      if (found.status === "error" || found.status === "cancelled") {
        throw new Error(found.error || `AGY job ${job.id} ended with status ${found.status}`);
      }
    }
    throw new Error(`AGY job ${job.id} timed out after ${Math.round(agyTimeoutMs / 1000)}s`);
  }

  function applyMetricMap(metricMap, ctx) {
    if (!metricMap || typeof metricMap !== "object") return null;
    const out = {};
    for (const [kpiName, pathOrTemplate] of Object.entries(metricMap)) {
      if (typeof pathOrTemplate === "number" || typeof pathOrTemplate === "boolean") {
        out[kpiName] = pathOrTemplate;
      } else if (typeof pathOrTemplate === "string" && pathOrTemplate.includes("{{")) {
        const rendered = renderTemplate(pathOrTemplate, ctx);
        const num = Number(rendered);
        out[kpiName] = rendered !== "" && Number.isFinite(num) ? num : rendered;
      } else if (typeof pathOrTemplate === "string" && pathOrTemplate.trim() !== "" && Number.isFinite(Number(pathOrTemplate))) {
        out[kpiName] = Number(pathOrTemplate);
      } else {
        const val = getByPath(ctx, String(pathOrTemplate || ""));
        if (val !== undefined && val !== null) out[kpiName] = val;
      }
    }
    return Object.keys(out).length ? out : null;
  }

  async function executeAgent(agent, topic, envelope, { manual = false, hopCount = 0 } = {}) {
    const startMs = Date.now();
    const ctx = {
      topic,
      event: envelope,
      data: envelope && envelope.data !== undefined ? envelope.data : envelope,
      agent: { id: agent.id, name: agent.name },
      memory: agent.memory || {},
      steps: {},
      prev: null,
      now: new Date(startMs).toISOString(),
    };

    const guard = checkGuardrails(agent, ctx, { manual });
    if (!guard.ok) {
      const skipped = store.addRun({
        agentId: agent.id,
        agentName: agent.name,
        triggerTopic: topic,
        eventId: (envelope && envelope.id) || "",
        status: "skipped",
        manual,
        skippedReason: guard.reason,
        actionKind: agent.action && agent.action.kind,
        finishedAt: new Date().toISOString(),
        durationSec: 0,
        summary: `Skipped by guardrail: ${guard.reason}`,
        hopCount,
      });
      notify("run", skipped);
      return skipped;
    }

    activeCounts.set(agent.id, (activeCounts.get(agent.id) || 0) + 1);
    const run = store.addRun({
      agentId: agent.id,
      agentName: agent.name,
      triggerTopic: topic,
      eventId: (envelope && envelope.id) || "",
      status: "running",
      manual,
      dedupeKey: guard.dedupeKey || null,
      actionKind: (agent.action && agent.action.kind) || "agy",
      startedAt: new Date(startMs).toISOString(),
      summary: `Running ${agent.action && agent.action.kind} action`,
      hopCount,
    });
    notify("run", run);

    const stepResults = [];
    let finalOutputText = "";
    let extractedMetrics = null;
    let extractedMemory = null;
    let runError = null;
    let status = "done";

    try {
      const action = agent.action || { kind: "agy" };
      if (action.kind === "http") {
        const res = await executeHttpAction(action, ctx);
        ctx.prev = res;
        finalOutputText = res.text || JSON.stringify(res.data || {});
        stepResults.push({ id: "http", kind: "http", ok: true, status: res.status, preview: finalOutputText.slice(0, 500) });
      } else if (action.kind === "mqtt") {
        const res = await executeMqttAction(action, ctx, hopCount);
        ctx.prev = res;
        finalOutputText = `Published to ${res.topic}`;
        stepResults.push({ id: "mqtt", kind: "mqtt", ok: true, topic: res.topic });
      } else if (action.kind === "pipeline") {
        const steps = Array.isArray(action.steps) ? action.steps : [];
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i] || {};
          const stepId = String(step.id || `step_${i + 1}`);
          const stepKind = String(step.kind || "http").toLowerCase();
          if (step.whenPath) {
            const condVal = getByPath(ctx, String(step.whenPath));
            if (!condVal) {
              stepResults.push({ id: stepId, kind: stepKind, ok: true, skipped: true, reason: "whenPath_falsy" });
              continue;
            }
          }
          try {
            let sRes;
            if (stepKind === "http") sRes = await executeHttpAction(step, ctx);
            else if (stepKind === "mqtt") sRes = await executeMqttAction(step, ctx, hopCount);
            else if (stepKind === "agy") sRes = await executeAgyAction(step, agent, ctx);
            else if (stepKind === "record-metrics") {
              const kpis = applyMetricMap(step.metricMap || (agent.onComplete && agent.onComplete.metricMap), ctx) || {};
              const channel = step.channel || (agent.onComplete && agent.onComplete.metricChannel) || "default";
              const met = store.addMetric({
                channel,
                agentId: agent.id,
                source: "pipeline",
                summary: renderTemplate(String(step.summary || `${agent.name} snapshot`), ctx),
                kpis,
              });
              notify("metrics", met);
              sRes = { ok: true, data: met, text: `Recorded metrics to ${channel}` };
              extractedMetrics = { ...(extractedMetrics || {}), ...kpis };
            } else {
              throw new Error(`Unsupported pipeline step kind '${stepKind}'`);
            }
            ctx.steps[stepId] = sRes;
            ctx.prev = sRes;
            if (sRes && sRes.text) finalOutputText = sRes.text;
            stepResults.push({ id: stepId, kind: stepKind, ok: true, preview: String(sRes.text || "").slice(0, 400) });
          } catch (stepErr) {
            const msg = stepErr && stepErr.message ? stepErr.message : String(stepErr);
            stepResults.push({ id: stepId, kind: stepKind, ok: false, error: msg });
            if (!step.continueOnError) throw stepErr;
          }
        }
      } else {
        const res = await executeAgyAction(action, agent, ctx);
        ctx.prev = res;
        finalOutputText = res.text || "";
        stepResults.push({ id: "agy", kind: "agy", ok: true, jobId: res.jobId || null, preview: finalOutputText.slice(0, 500) });
      }

      // Extract structured metrics/memory blocks from final text output (e.g. AGY output)
      const blocks = extractStructuredBlocks(finalOutputText);
      if (blocks.metrics) {
        extractedMetrics = { ...(extractedMetrics || {}), ...blocks.metrics };
      }
      if (blocks.memory) {
        extractedMemory = blocks.memory;
        const updatedAgentMem = store.updateAgentMemory(agent.id, blocks.memory, { replace: false });
        if (updatedAgentMem) notify("agent", updatedAgentMem);
      }

      // Also apply declarative onComplete.metricMap if configured
      if (agent.onComplete && agent.onComplete.metricMap) {
        const mapped = applyMetricMap(agent.onComplete.metricMap, ctx);
        if (mapped) extractedMetrics = { ...(extractedMetrics || {}), ...mapped };
      }

      // Persist metrics snapshot if we have KPIs and this wasn't already recorded identically by a record-metrics step
      const hadRecordMetricsStep = stepResults.some((s) => s.kind === "record-metrics" && s.ok);
      if (extractedMetrics && Object.keys(extractedMetrics).length && !hadRecordMetricsStep) {
        const channel = (agent.onComplete && agent.onComplete.metricChannel) || agent.id;
        const met = store.addMetric({
          channel,
          agentId: agent.id,
          source: agent.action && agent.action.kind ? agent.action.kind : "agent",
          summary: `${agent.name} completed`,
          kpis: extractedMetrics,
        });
        notify("metrics", met);
      }
    } catch (err) {
      status = "error";
      runError = err && err.message ? err.message : String(err);
    } finally {
      activeCounts.set(agent.id, Math.max(0, (activeCounts.get(agent.id) || 1) - 1));
    }

    const finishedAt = new Date().toISOString();
    const durationSec = Math.round(((Date.now() - startMs) / 1000) * 100) / 100;

    // Emit completion/error MQTT chaining event
    let chainedTopic = null;
    if (hopCount < MAX_HOP_COUNT) {
      const doneCfg = agent.onComplete || {};
      chainedTopic = status === "done"
        ? (doneCfg.emitMqttTopic || `pocketcloud/v1/agents/${agent.id}/completed`)
        : (doneCfg.emitOnErrorTopic || `pocketcloud/v1/agents/${agent.id}/failed`);
      if (chainedTopic) {
        emitToBus(chainedTopic, {
          agentId: agent.id,
          agentName: agent.name,
          runId: run.id,
          status,
          summary: status === "done" ? `${agent.name} completed` : `${agent.name} failed: ${runError}`,
          data: {
            runId: run.id,
            agentId: agent.id,
            status,
            outputPreview: finalOutputText.slice(0, 600),
            metrics: extractedMetrics,
            memory: extractedMemory,
            error: runError,
            result: ctx.prev && ctx.prev.data !== undefined ? ctx.prev.data : null,
          },
          _hopCount: hopCount + 1,
        });
      }
    }

    // Update agent stats
    const curAgent = store.getAgent(agent.id);
    if (curAgent) {
      const prevStats = curAgent.stats || {};
      const patched = store.patchAgent(agent.id, {
        stats: {
          totalRuns: (Number(prevStats.totalRuns) || 0) + 1,
          okRuns: (Number(prevStats.okRuns) || 0) + (status === "done" ? 1 : 0),
          failedRuns: (Number(prevStats.failedRuns) || 0) + (status === "error" ? 1 : 0),
          lastRunAt: finishedAt,
          lastStatus: status,
          lastDurationSec: durationSec,
        },
      });
      notify("agent", patched);
    }

    const updatedRun = store.updateRun(run.id, {
      status,
      finishedAt,
      durationSec,
      summary: status === "done"
        ? (finalOutputText.split(/\r?\n/)[0] || "Completed").slice(0, 200)
        : `Error: ${runError}`,
      outputPreview: finalOutputText.slice(0, 2000),
      steps: stepResults,
      extractedMetrics,
      extractedMemory,
      chainedTopic,
      error: runError,
    });
    notify("run", updatedRun);
    return updatedRun;
  }

  async function handleIncomingMessage(topic, envelope = {}, { source = "mqtt" } = {}) {
    const cleanTopic = String(topic || "").trim();
    if (!cleanTopic) return { matched: [] };
    const env = envelope && typeof envelope === "object" ? envelope : { data: envelope };
    const eventId = env.id || null;
    if (eventId && rememberEventId(eventId)) {
      return { deduped: true, matched: [] };
    }

    const hopCount = Number(env._hopCount ?? (env.data && env.data._hopCount) ?? 0) || 0;
    const matchedAgents = [];
    const agents = store.listAgents();
    const eventRec = store.addEvent({
      id: eventId || undefined,
      topic: cleanTopic,
      source,
      summary: String(env.summary || `${source}: ${cleanTopic}`).slice(0, 300),
      data: env.data !== undefined ? (typeof env.data === "object" && env.data !== null ? env.data : { value: env.data }) : env,
      matchedAgents: [],
    });

    if (store.getGlobalPaused()) {
      notify("event", eventRec);
      return { paused: true, event: eventRec, matched: [] };
    }

    if (hopCount > MAX_HOP_COUNT) {
      notify("event", eventRec);
      return { loopBlocked: true, hopCount, event: eventRec, matched: [] };
    }

    const ctx = {
      topic: cleanTopic,
      event: env,
      data: env.data !== undefined ? env.data : env,
    };

    const promises = [];
    for (const agent of agents) {
      if (!agent.enabled) continue;
      const pattern = agent.subscription && agent.subscription.mqttTopic ? agent.subscription.mqttTopic : "";
      if (!pattern) continue;
      if (!eventBus.mqttWire.matchTopic(pattern, cleanTopic)) continue;
      if (!evaluateFilter(agent.subscription.filter, ctx)) continue;
      matchedAgents.push(agent.id);
      const p = executeAgent(agent, cleanTopic, env, { manual: false, hopCount });
      inFlight.add(p);
      p.finally(() => inFlight.delete(p));
      promises.push(p);
    }

    if (matchedAgents.length) {
      const updatedEvt = store.updateEvent(eventRec.id, { matchedAgents });
      notify("event", updatedEvt);
    } else {
      notify("event", eventRec);
    }

    return { event: eventRec, matched: matchedAgents, promises };
  }

  async function triggerAgentManually(agentId, samplePayload = {}) {
    const agent = store.getAgent(agentId);
    if (!agent) return { ok: false, notFound: true, error: `Agent '${agentId}' not found` };
    const topic = (agent.subscription && agent.subscription.mqttTopic && !agent.subscription.mqttTopic.includes("+") && !agent.subscription.mqttTopic.includes("#"))
      ? agent.subscription.mqttTopic
      : `pocketcloud/v1/agents/${agent.id}/manual-test`;
    const env = {
      id: `manual_${Date.now()}`,
      topic,
      summary: `Manual test run for ${agent.name}`,
      data: samplePayload && typeof samplePayload === "object" ? samplePayload : { value: samplePayload },
      _hopCount: 0,
    };
    const run = await executeAgent(agent, topic, env, { manual: true, hopCount: 0 });
    return { ok: true, run };
  }

  function getActiveCount() {
    let total = 0;
    for (const c of activeCounts.values()) total += c;
    return total;
  }

  function stop() {
    for (const unsub of subscriptions.values()) {
      try { unsub(); } catch {}
    }
    subscriptions.clear();
  }

  async function waitIdle() {
    while (inFlight.size > 0) {
      await Promise.allSettled(Array.from(inFlight));
    }
  }

  return {
    syncSubscriptions,
    handleIncomingMessage,
    triggerAgentManually,
    getActiveCount,
    waitIdle,
    stop,
  };
}

module.exports = {
  MAX_HOP_COUNT,
  createAgentRunner,
};
