"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const appKit = loadShared("app-kit");
const eventBus = loadShared("event-bus");
const agentHarness = loadShared("agent-harness");

const { createAgentStudioStore, DEFAULT_DATA_DIR } = require("./lib/store");
const { createChronoGraph } = require("./lib/chrono-graph");
const { createTriggerEngine } = require("./lib/trigger-engine");
const { createAgentRunner } = require("./lib/agent-runner");
const { listBlueprints, installBlueprint } = require("./lib/blueprints");
const { checkContextSyncHealth } = require("./lib/context-sync-health");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

function createAgentStudioApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "5100", 10) || 5100;
  const basePath = appKit.normalizeBasePath(
    opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/agent-studio"
  );
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");
  const dataDir = opts.dataDir || process.env.AGENT_STUDIO_DATA || DEFAULT_DATA_DIR;
  const clusterAgentUrl = String(opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const disableScheduler = Boolean(opts.disableScheduler || process.env.DISABLE_SCHEDULER === "1");
  const resolveToken = opts.resolveClusterToken || (() => process.env.CLUSTER_TOKEN || appKit.resolveClusterToken() || "");

  const store = createAgentStudioStore({ dataDir });
  const chronoGraph = createChronoGraph({
    dataDir,
    store,
    agyQueuePath: opts.agyQueuePath,
    agySessionsPath: opts.agySessionsPath,
    includeExternalSources: opts.includeExternalSources,
  });

  // SSE client set
  const sseClients = new Set();
  function broadcastSse(type, payload) {
    if (!sseClients.size) return;
    const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "agent-studio",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://127.0.0.1:${port}${basePath}/`,
        capabilities: ["agent-studio", "triggers", "autonomous-agents", "metrics"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl,
        clusterToken: resolveToken(),
        autoDiscover: opts.autoDiscover !== false,
      });

  let agentRunner = null;

  function emitToBus(topic, payload = {}) {
    const cleanTopic = String(topic || "").trim();
    const env = {
      v: 1,
      id: payload.id || `evt_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      ts: Date.now(),
      iso: new Date().toISOString(),
      topic: cleanTopic,
      source: payload.source || "agent-studio",
      summary: payload.summary || cleanTopic,
      data: payload.data !== undefined ? payload.data : payload,
      _hopCount: Number(payload._hopCount || 0) || 0,
    };

    if (bus && typeof bus.publish === "function") {
      try {
        bus.publish(cleanTopic, env, { retain: false, qos: 0 });
      } catch {}
    }

    // Deliver in-process immediately so pipelines work even when MQTT broker is offline/disabled.
    // Agent runner deduplicates by event id so broker echoes never double-trigger.
    if (agentRunner) {
      setImmediate(() => {
        agentRunner.handleIncomingMessage(cleanTopic, env, { source: bus && bus.getSnapshot && bus.getSnapshot().connected ? "bus+local" : "local" }).catch(() => {});
      });
    }
    return env;
  }

  agentRunner = createAgentRunner({
    store,
    bus,
    emitToBus,
    clusterAgentUrl,
    resolveClusterToken: resolveToken,
    fetchFn,
    agyPollIntervalMs: opts.agyPollIntervalMs !== undefined ? opts.agyPollIntervalMs : 2000,
    agyTimeoutMs: opts.agyTimeoutMs !== undefined ? opts.agyTimeoutMs : 600000,
    onUpdate: (kind, payload) => {
      broadcastSse(kind, payload);
      if (kind === "run" && payload && payload.status && payload.status !== "running") {
        try {
          chronoGraph.ingestAgentRun(payload);
          broadcastSse("chrono", { runId: payload.id, agentId: payload.agentId });
        } catch {}
      }
    },
  });

  const triggerEngine = createTriggerEngine({
    store,
    emitToBus,
    fetchFn,
    resolveClusterToken: resolveToken,
    tickIntervalMs: opts.tickIntervalMs !== undefined ? opts.tickIntervalMs : 15000,
    onTriggerUpdate: (trg) => broadcastSse("trigger", trg),
  });

  async function fetchClusterJson(subPath, timeoutMs = 4000) {
    const headers = {};
    const tok = resolveToken();
    if (tok) headers["X-Cluster-Token"] = tok;
    const res = await fetchFn(`${clusterAgentUrl}${subPath}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function getBusSnapshot() {
    if (bus && typeof bus.getSnapshot === "function") return bus.getSnapshot();
    return {
      app: "agent-studio",
      connected: false,
      disabled: disableMqtt,
      activeHost: null,
      port: null,
      subscriptions: [],
      rxCount: 0,
      txCount: 0,
    };
  }

  const handleStatic = appKit.createStaticHandler({
    publicDir: PUBLIC_DIR,
    appDir: __dirname,
    basePath,
    cacheControl: "no-cache",
  });

  let heartbeatTimer = null;
  let chronoSyncTimer = null;

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = appKit.stripBasePath(rawPath, basePath);

      // Health
      if (p === "/api/health" && req.method === "GET") {
        const snap = getBusSnapshot();
        return appKit.sendJson(res, 200, {
          ok: true,
          app: "agent-studio",
          version: PKG_VERSION,
          nodeId,
          mqttConnected: Boolean(snap.connected),
          globalPaused: store.getGlobalPaused(),
          triggerCount: store.listTriggers().length,
          agentCount: store.listAgents().length,
          activeRuns: agentRunner.getActiveCount(),
          chronoRuns: chronoGraph.getStats().totalRuns,
        }, { req });
      }

      // Overview
      if (p === "/api/overview" && req.method === "GET") {
        let agyInfo = { available: false, error: "unreachable" };
        if (opts.disableNetwork !== true) {
          try {
            agyInfo = await fetchClusterJson("/api/agy/info", 2500);
          } catch (err) {
            agyInfo = { available: false, error: err && err.message ? err.message : "unreachable" };
          }
        }
        const triggers = store.listTriggers();
        const agents = store.listAgents();
        const runs = store.listRuns({ limit: 25 });
        const events = store.listEvents({ limit: 30 });
        const metrics = store.listMetrics({ limit: 40 });
        return appKit.sendJson(res, 200, {
          ok: true,
          version: PKG_VERSION,
          nodeId,
          globalPaused: store.getGlobalPaused(),
          mqtt: getBusSnapshot(),
          agy: agyInfo,
          counts: {
            triggers: triggers.length,
            triggersEnabled: triggers.filter((t) => t.enabled).length,
            agents: agents.length,
            agentsEnabled: agents.filter((a) => a.enabled).length,
            activeRuns: agentRunner.getActiveCount(),
            totalRuns: store.listRuns({ limit: 300 }).length,
            metricChannels: store.listMetricChannels(),
          },
          triggers,
          agents,
          recentRuns: runs,
          recentEvents: events,
          recentMetrics: metrics,
          chrono: chronoGraph.getStats(),
          blueprints: listBlueprints(),
        }, { req });
      }

      // Live SSE stream
      if (p === "/api/events/stream" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`event: status\ndata: ${JSON.stringify({ ok: true, globalPaused: store.getGlobalPaused(), mqtt: getBusSnapshot() })}\n\n`);
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      // Global pause kill-switch
      if (p === "/api/pause" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const paused = body.paused !== undefined ? Boolean(body.paused) : !store.getGlobalPaused();
        store.setGlobalPaused(paused);
        broadcastSse("status", { globalPaused: paused, mqtt: getBusSnapshot() });
        return appKit.sendJson(res, 200, { ok: true, globalPaused: paused }, { req });
      }

      // AGY options (models/harnesses/workspaces) with safe fallbacks
      if (p === "/api/agy/options" && req.method === "GET") {
        const fallback = {
          ok: true,
          online: false,
          models: [
            "gemini-pro-orchestrator-neon",
            "gemini-4-neon-xhigh",
            "gemini-4-neon-high",
            "gemini-helium-xhigh",
            "gemini-helium-high",
            "gemini-helium-medium",
            "gemini-helium-low",
            "claude-opus-5-5-high",
            "claude-sonnet-5-5-high",
          ],
          harnesses: ["agy", "claude", "codex"],
          workspaces: ["pocket-cloud"],
        };
        if (opts.disableNetwork === true) {
          return appKit.sendJson(res, 200, fallback, { req });
        }
        try {
          const [modelsRes, harnessesRes, wsRes] = await Promise.allSettled([
            fetchClusterJson("/api/agy/models", 3000),
            fetchClusterJson("/api/agy/harnesses", 3000),
            fetchClusterJson("/api/agy/workspaces", 3000),
          ]);
          const extractList = (settled, keys) => {
            if (settled.status !== "fulfilled" || !settled.value) return null;
            for (const k of keys) {
              if (Array.isArray(settled.value[k])) {
                return settled.value[k].map((item) => (typeof item === "string" ? item : (item.id || item.name || item.slug || ""))).filter(Boolean);
              }
            }
            return null;
          };
          const models = extractList(modelsRes, ["models", "items"]) || fallback.models;
          const harnesses = extractList(harnessesRes, ["harnesses", "items"]) || fallback.harnesses;
          const workspaces = extractList(wsRes, ["workspaces", "items"]) || fallback.workspaces;
          return appKit.sendJson(res, 200, {
            ok: true,
            online: modelsRes.status === "fulfilled" || harnessesRes.status === "fulfilled",
            models,
            harnesses,
            workspaces,
          }, { req });
        } catch {
          return appKit.sendJson(res, 200, fallback, { req });
        }
      }

      // AGY rolling model & CLI updater status / runtime sync
      if (p === "/api/agy/rolling-status" && req.method === "GET") {
        const status = await agentHarness.checkRollingStatus({
          disableNetwork: opts.disableNetwork === true,
          ...(opts.rollingStatusOpts || {}),
        });
        return appKit.sendJson(res, 200, status, { req });
      }
      if (p === "/api/agy/rolling-sync" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const result = await agentHarness.applyRuntimeSync({
          updateCli: Boolean(body && body.updateCli),
          ...(opts.rollingSyncOpts || {}),
        });
        return appKit.sendJson(res, 200, result, { req });
      }

      // Waymark-to-Drive Gemini context sync health check
      if (p === "/api/context-sync/health" && req.method === "GET") {
        const verifyDrive = ["1", "true", "yes"].includes(String(urlObj.searchParams.get("verifyDrive") || "").toLowerCase());
        const runPreview = ["1", "true", "yes"].includes(String(urlObj.searchParams.get("runPreview") || "").toLowerCase());
        const staleHoursRaw = Number(urlObj.searchParams.get("staleHours"));
        const health = await checkContextSyncHealth({
          disableNetwork: opts.disableNetwork === true,
          verifyDrive,
          runPreview,
          ...(Number.isFinite(staleHoursRaw) && staleHoursRaw > 0 ? { staleHours: staleHoursRaw } : {}),
          ...(opts.contextSyncHealthOpts || {}),
        });
        return appKit.sendJson(res, 200, health, { req });
      }

      // ---- Triggers ----
      if (p === "/api/triggers" && req.method === "GET") {
        return appKit.sendJson(res, 200, { ok: true, triggers: store.listTriggers() }, { req });
      }
      if (p === "/api/triggers" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        if (!body || (!body.name && !body.id)) {
          return appKit.sendJson(res, 400, { ok: false, error: "Trigger name or id is required" }, { req });
        }
        const trg = store.upsertTrigger(body);
        broadcastSse("trigger", trg);
        return appKit.sendJson(res, 201, { ok: true, trigger: trg }, { req });
      }
      const trgFireMatch = p.match(/^\/api\/triggers\/([^/]+)\/fire$/);
      if (trgFireMatch && req.method === "POST") {
        const tid = decodeURIComponent(trgFireMatch[1]);
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const overrideData = body && body.data !== undefined ? body.data : null;
        const out = await triggerEngine.fireTrigger(tid, overrideData);
        return appKit.sendJson(res, out.notFound ? 404 : (out.ok ? 200 : 500), out, { req });
      }
      const trgMatch = p.match(/^\/api\/triggers\/([^/]+)$/);
      if (trgMatch && req.method === "PUT") {
        const tid = decodeURIComponent(trgMatch[1]);
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const trg = store.patchTrigger(tid, body);
        if (!trg) return appKit.sendJson(res, 404, { ok: false, error: "Trigger not found" }, { req });
        broadcastSse("trigger", trg);
        return appKit.sendJson(res, 200, { ok: true, trigger: trg }, { req });
      }
      if (trgMatch && req.method === "DELETE") {
        const tid = decodeURIComponent(trgMatch[1]);
        const deleted = store.deleteTrigger(tid);
        if (!deleted) return appKit.sendJson(res, 404, { ok: false, error: "Trigger not found" }, { req });
        broadcastSse("trigger-deleted", { id: tid });
        return appKit.sendJson(res, 200, { ok: true, deleted: true, id: tid }, { req });
      }

      // ---- Webhooks ----
      const hookMatch = p.match(/^\/api\/hooks\/([^/]+)$/);
      if (hookMatch && req.method === "POST") {
        const hookId = decodeURIComponent(hookMatch[1]);
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const secret = req.headers["x-hook-secret"] || req.headers["x-webhook-secret"] || urlObj.searchParams.get("secret") || "";
        const out = triggerEngine.handleWebhook(hookId, body, { secret });
        return appKit.sendJson(res, out.statusCode || (out.ok ? 202 : 400), out, { req });
      }

      // ---- Agents ----
      if (p === "/api/agents" && req.method === "GET") {
        return appKit.sendJson(res, 200, { ok: true, agents: store.listAgents() }, { req });
      }
      if (p === "/api/agents" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        if (!body || (!body.name && !body.id)) {
          return appKit.sendJson(res, 400, { ok: false, error: "Agent name or id is required" }, { req });
        }
        const agent = store.upsertAgent(body);
        agentRunner.syncSubscriptions();
        broadcastSse("agent", agent);
        return appKit.sendJson(res, 201, { ok: true, agent }, { req });
      }
      const agtRunMatch = p.match(/^\/api\/agents\/([^/]+)\/run$/);
      if (agtRunMatch && req.method === "POST") {
        const aid = decodeURIComponent(agtRunMatch[1]);
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const sample = body && body.data !== undefined ? body.data : (body || {});
        const out = await agentRunner.triggerAgentManually(aid, sample);
        return appKit.sendJson(res, out.notFound ? 404 : (out.ok ? 200 : 500), out, { req });
      }
      const agtMemMatch = p.match(/^\/api\/agents\/([^/]+)\/memory$/);
      if (agtMemMatch && req.method === "PUT") {
        const aid = decodeURIComponent(agtMemMatch[1]);
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const memoryPatch = body && body.memory && typeof body.memory === "object" ? body.memory : body;
        const replace = Boolean(body && body.replace);
        const agent = store.updateAgentMemory(aid, memoryPatch, { replace });
        if (!agent) return appKit.sendJson(res, 404, { ok: false, error: "Agent not found" }, { req });
        broadcastSse("agent", agent);
        return appKit.sendJson(res, 200, { ok: true, agent }, { req });
      }
      const agtMatch = p.match(/^\/api\/agents\/([^/]+)$/);
      if (agtMatch && req.method === "PUT") {
        const aid = decodeURIComponent(agtMatch[1]);
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const agent = store.patchAgent(aid, body);
        if (!agent) return appKit.sendJson(res, 404, { ok: false, error: "Agent not found" }, { req });
        agentRunner.syncSubscriptions();
        broadcastSse("agent", agent);
        return appKit.sendJson(res, 200, { ok: true, agent }, { req });
      }
      if (agtMatch && req.method === "DELETE") {
        const aid = decodeURIComponent(agtMatch[1]);
        const deleted = store.deleteAgent(aid);
        if (!deleted) return appKit.sendJson(res, 404, { ok: false, error: "Agent not found" }, { req });
        agentRunner.syncSubscriptions();
        broadcastSse("agent-deleted", { id: aid });
        return appKit.sendJson(res, 200, { ok: true, deleted: true, id: aid }, { req });
      }

      // ---- Runs ----
      if (p === "/api/runs" && req.method === "GET") {
        const agentId = urlObj.searchParams.get("agentId") || "";
        const status = urlObj.searchParams.get("status") || "";
        const limit = Number(urlObj.searchParams.get("limit") || 100) || 100;
        return appKit.sendJson(res, 200, { ok: true, runs: store.listRuns({ agentId, status, limit }) }, { req });
      }
      const runMatch = p.match(/^\/api\/runs\/([^/]+)$/);
      if (runMatch && req.method === "GET") {
        const run = store.getRun(decodeURIComponent(runMatch[1]));
        if (!run) return appKit.sendJson(res, 404, { ok: false, error: "Run not found" }, { req });
        return appKit.sendJson(res, 200, { ok: true, run }, { req });
      }

      // ---- MQTT Bus Events ----
      if (p === "/api/bus/events" && req.method === "GET") {
        const topic = urlObj.searchParams.get("topic") || "";
        const limit = Number(urlObj.searchParams.get("limit") || 100) || 100;
        return appKit.sendJson(res, 200, {
          ok: true,
          mqtt: getBusSnapshot(),
          events: store.listEvents({ topic, limit }),
        }, { req });
      }
      if (p === "/api/bus/publish" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const topic = String(body.topic || "").trim();
        if (!topic) {
          return appKit.sendJson(res, 400, { ok: false, error: "topic is required" }, { req });
        }
        const payload = body.payload !== undefined ? body.payload : (body.data !== undefined ? body.data : {});
        const env = emitToBus(topic, {
          source: "manual-publish",
          summary: String(body.summary || `Manual publish: ${topic}`),
          data: payload && typeof payload === "object" ? payload : { value: payload },
          _hopCount: 0,
        });
        return appKit.sendJson(res, 202, { ok: true, topic, event: env }, { req });
      }

      // ---- Metrics ----
      if (p === "/api/metrics" && req.method === "GET") {
        const channel = urlObj.searchParams.get("channel") || "all";
        const windowHours = Number(urlObj.searchParams.get("windowHours") || 0) || 0;
        const limit = Number(urlObj.searchParams.get("limit") || 200) || 200;
        const metrics = store.listMetrics({ channel, windowHours, limit });
        return appKit.sendJson(res, 200, {
          ok: true,
          channel,
          windowHours,
          channels: store.listMetricChannels(),
          metrics,
        }, { req });
      }
      if (p === "/api/metrics" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const met = store.addMetric({
          channel: body.channel || "default",
          agentId: body.agentId || "manual",
          source: body.source || "manual",
          summary: body.summary || "Manual cadence snapshot",
          kpis: body.kpis && typeof body.kpis === "object" ? body.kpis : {},
        });
        broadcastSse("metrics", met);
        return appKit.sendJson(res, 201, { ok: true, metric: met }, { req });
      }

      // ---- Chronological AI Knowledge Graph ----
      if (p === "/api/chrono/graph" && req.method === "GET") {
        const windowDays = urlObj.searchParams.has("windowDays")
          ? Number(urlObj.searchParams.get("windowDays"))
          : 30;
        const scope = urlObj.searchParams.get("scope") || "autonomous";
        const series = urlObj.searchParams.get("series") || "";
        const entity = urlObj.searchParams.get("entity") || "";
        const q = urlObj.searchParams.get("q") || "";
        const limit = Number(urlObj.searchParams.get("limit") || 220) || 220;
        return appKit.sendJson(res, 200, chronoGraph.getGraph({ windowDays, scope, series, entity, q, limit }), { req });
      }
      const chronoNodeMatch = p.match(/^\/api\/chrono\/node\/(.+)$/);
      if (chronoNodeMatch && req.method === "GET") {
        const nid = decodeURIComponent(chronoNodeMatch[1]);
        const detail = chronoGraph.getNodeDetail(nid);
        if (!detail) return appKit.sendJson(res, 404, { ok: false, error: "Chrono node not found" }, { req });
        return appKit.sendJson(res, 200, detail, { req });
      }
      const chronoEntMatch = p.match(/^\/api\/chrono\/entity\/(.+)$/);
      if (chronoEntMatch && req.method === "GET") {
        const eid = decodeURIComponent(chronoEntMatch[1]);
        const detail = chronoGraph.getEntityTimeline(eid);
        if (!detail) return appKit.sendJson(res, 404, { ok: false, error: "Chrono entity not found" }, { req });
        return appKit.sendJson(res, 200, detail, { req });
      }
      if (p === "/api/chrono/sync" && req.method === "POST") {
        const out = chronoGraph.syncAll();
        broadcastSse("chrono", { synced: true, stats: out.stats });
        return appKit.sendJson(res, 200, out, { req });
      }
      if (p === "/api/chrono/links" && req.method === "POST") {
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const link = chronoGraph.addManualLink(body || {});
        broadcastSse("chrono", { linkAdded: link.id, fromId: link.fromId, toId: link.toId });
        return appKit.sendJson(res, 201, { ok: true, link }, { req });
      }
      const chronoLinkDelMatch = p.match(/^\/api\/chrono\/links\/([^/]+)$/);
      if (chronoLinkDelMatch && req.method === "DELETE") {
        const lid = decodeURIComponent(chronoLinkDelMatch[1]);
        const deleted = chronoGraph.deleteManualLink(lid);
        if (!deleted) return appKit.sendJson(res, 404, { ok: false, error: "Manual link not found" }, { req });
        broadcastSse("chrono", { linkDeleted: lid });
        return appKit.sendJson(res, 200, { ok: true, deleted: true, id: lid }, { req });
      }
      if (p === "/api/chrono/export" && req.method === "GET") {
        const limit = Number(urlObj.searchParams.get("limit") || 120) || 120;
        return appKit.sendJson(res, 200, chronoGraph.exportForKnowledgeGraph({ limit }), { req });
      }

      // ---- Blueprints ----
      if (p === "/api/blueprints" && req.method === "GET") {
        return appKit.sendJson(res, 200, { ok: true, blueprints: listBlueprints() }, { req });
      }
      const bpInstallMatch = p.match(/^\/api\/blueprints\/([^/]+)\/install$/);
      if (bpInstallMatch && req.method === "POST") {
        const bpId = decodeURIComponent(bpInstallMatch[1]);
        const body = await appKit.readJsonBody(req).catch(() => ({}));
        const out = installBlueprint(bpId, store, {
          enableImmediately: Boolean(body.enableImmediately),
          accountId: body.accountId || "slopaioftheday",
        });
        if (!out.ok) {
          return appKit.sendJson(res, out.notFound ? 404 : 400, out, { req });
        }
        agentRunner.syncSubscriptions();
        broadcastSse("status", { blueprintInstalled: bpId, globalPaused: store.getGlobalPaused(), mqtt: getBusSnapshot() });
        return appKit.sendJson(res, 201, out, { req });
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return handleStatic(rawPath, req, res);
      }

      return appKit.sendJson(res, 404, { ok: false, error: "Not found" }, { req });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return appKit.sendJson(res, code, { ok: false, error: err && err.message ? err.message : String(err) }, { req });
    }
  });

  async function start() {
    agentRunner.syncSubscriptions();
    if (bus && typeof bus.start === "function") bus.start();
    try {
      chronoGraph.syncAll();
    } catch {}
    if (!disableScheduler) {
      triggerEngine.start();
      chronoSyncTimer = setInterval(() => {
        try {
          chronoGraph.syncAll();
        } catch {}
      }, 120000);
      if (typeof chronoSyncTimer.unref === "function") chronoSyncTimer.unref();
    }
    heartbeatTimer = setInterval(() => {
      if (sseClients.size) {
        broadcastSse("ping", { ts: Date.now(), activeRuns: agentRunner.getActiveCount() });
      }
    }, 25000);
    if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { port: addr ? addr.port : port, basePath };
  }

  async function stop() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (chronoSyncTimer) {
      clearInterval(chronoSyncTimer);
      chronoSyncTimer = null;
    }
    triggerEngine.stop();
    agentRunner.stop();
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    if (bus && !opts.bus && typeof bus.stop === "function") bus.stop();
    chronoGraph.close();
    await new Promise((resolve) => server.close(resolve));
  }

  return {
    server,
    start,
    stop,
    store,
    chronoGraph,
    triggerEngine,
    agentRunner,
    emitToBus,
  };
}

if (require.main === module) {
  const app = createAgentStudioApp();
  app.start().then((info) => {
    console.log(`[agent-studio] listening on :${info.port} (basePath=${info.basePath || "/"})`);
  });
}

module.exports = { createAgentStudioApp };
