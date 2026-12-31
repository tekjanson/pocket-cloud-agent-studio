"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  getByPath,
  renderTemplate,
  renderDeep,
  evaluateFilter,
  matchesCron,
  computeNextRun,
  extractStructuredBlocks,
} = require("../lib/template-engine");
const { createAgentStudioApp } = require("../server");
const {
  checkContextSyncHealth,
  DEFAULT_FOLDER_NAME,
  PRIMARY_LINKER_SHEET_ID,
} = require("../lib/context-sync-health");

function makeTempDir(prefix = "as-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

test("template-engine: paths, templates, filters, cron, and structured extraction", () => {
  const ctx = {
    topic: "pocketcloud/v1/triggers/slop-ai/yt-comment",
    data: {
      commentId: "c-42",
      likes: 12,
      text: "Love those tardigrades!",
      tags: ["science", "shorts"],
    },
  };
  assert.equal(getByPath(ctx, "data.commentId"), "c-42");
  assert.equal(getByPath(ctx, "data.tags[1]"), "shorts");
  assert.equal(getByPath(ctx, "data.__proto__"), undefined);

  assert.equal(
    renderTemplate("Reply to {{data.commentId}} on {{topic}}", ctx),
    "Reply to c-42 on pocketcloud/v1/triggers/slop-ai/yt-comment"
  );
  assert.deepEqual(renderDeep({ id: "{{data.commentId}}", nested: ["{{data.text}}"] }, ctx), {
    id: "c-42",
    nested: ["Love those tardigrades!"],
  });

  assert.equal(evaluateFilter({ path: "data.likes", op: "gte", value: 10 }, ctx), true);
  assert.equal(evaluateFilter({ path: "data.likes", op: "lt", value: 5 }, ctx), false);
  assert.equal(evaluateFilter({ path: "data.text", op: "contains", value: "tardigrade" }, ctx), true);
  assert.equal(evaluateFilter({ all: [{ "data.commentId": "c-42" }, { path: "data.likes", op: "gt", value: 1 }] }, ctx), true);
  assert.equal(evaluateFilter({ any: [{ "data.commentId": "nope" }, { path: "data.tags", op: "contains", value: "shorts" }] }, ctx), true);

  const exactDate = new Date("2026-12-19T03:00:00Z");
  assert.equal(matchesCron("0 * * * *", exactDate), true);
  assert.equal(matchesCron("30 * * * *", exactDate), false);
  assert.equal(matchesCron("*/15 * * * *", exactDate), true);
  const nextIso = computeNextRun({ intervalSec: 60 }, exactDate.getTime());
  assert.equal(nextIso, new Date(exactDate.getTime() + 60000).toISOString());

  const agyText = [
    "Replied to the viewer comment warmly.",
    "METRICS_JSON: {\"commentsReplied\": 1, \"sentimentScore\": 95}",
    "MEMORY_JSON: {\"lastIdea\": \"mantis shrimp punch\"}",
  ].join("\n");
  const blocks = extractStructuredBlocks(agyText);
  assert.deepEqual(blocks.metrics, { commentsReplied: 1, sentimentScore: 95 });
  assert.deepEqual(blocks.memory, { lastIdea: "mantis shrimp punch" });
});

test("end-to-end webhook -> mqtt -> agent chaining & loop depth protection", async () => {
  const tmp = makeTempDir();
  const app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: true,
    dataDir: tmp,
  });
  try {
    const info = await app.start();
    const base = `http://127.0.0.1:${info.port}${info.basePath}`;

    // Static assets & tokens
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /shared-ui\/tokens\.css/);
    assert.match(html, /Agent Studio/);

    // Health
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.app, "agent-studio");

    // Create webhook trigger
    const trgRes = await fetch(`${base}/api/triggers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "test-hook",
        name: "Test Hook",
        kind: "webhook",
        mqttTopic: "pocketcloud/v1/hooks/test-hook",
        config: { hookId: "test-hook", secret: "s3cr3t" },
        enabled: true,
      }),
    }).then((r) => r.json());
    assert.equal(trgRes.ok, true);

    // Agent 1 chains to Agent 2
    await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "agent-one",
        name: "Agent One",
        enabled: true,
        subscription: { mqttTopic: "pocketcloud/v1/hooks/test-hook" },
        guardrails: { cooldownSec: 0, maxRunsPerHour: 10, maxRunsPerDay: 50, maxConcurrent: 1 },
        action: {
          kind: "mqtt",
          topic: "pocketcloud/v1/chain/step-two",
          payload: { forwardedFrom: "agent-one", value: "{{data.msg}}" },
        },
        onComplete: { emitMqttTopic: "pocketcloud/v1/agents/agent-one/done" },
      }),
    });

    await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "agent-two",
        name: "Agent Two",
        enabled: true,
        subscription: { mqttTopic: "pocketcloud/v1/chain/step-two" },
        guardrails: { cooldownSec: 0, maxRunsPerHour: 10, maxRunsPerDay: 50, maxConcurrent: 1 },
        action: {
          kind: "pipeline",
          steps: [
            {
              id: "rec",
              kind: "record-metrics",
              channel: "chain-test",
              summary: "Chained {{data.value}}",
              metricMap: { received: "1" },
            },
          ],
        },
      }),
    });

    // Wrong secret rejected
    const unauth = await fetch(`${base}/api/hooks/test-hook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hook-Secret": "wrong" },
      body: JSON.stringify({ msg: "hi" }),
    });
    assert.equal(unauth.status, 401);

    // Valid webhook fires Agent 1 -> Agent 2 -> records metrics
    const okHook = await fetch(`${base}/api/hooks/test-hook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hook-Secret": "s3cr3t" },
      body: JSON.stringify({ msg: "hello-chain" }),
    });
    assert.equal(okHook.status, 202);

    const chainedDone = await waitFor(async () => {
      const m = await fetch(`${base}/api/metrics?channel=chain-test`).then((r) => r.json());
      return Array.isArray(m.metrics) && m.metrics.length === 1;
    });
    assert.equal(chainedDone, true);

    const met = await fetch(`${base}/api/metrics?channel=chain-test`).then((r) => r.json());
    assert.equal(met.metrics[0].summary, "Chained hello-chain");
    assert.equal(met.metrics[0].kpis.received, 1);

    // Loop depth guard: hopCount > 6 is blocked
    const loopRes = await app.agentRunner.handleIncomingMessage(
      "pocketcloud/v1/hooks/test-hook",
      { id: "loop_evt_1", _hopCount: 7, data: { msg: "infinite" } }
    );
    assert.equal(loopRes.loopBlocked, true);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("http-poll on-new-items dedupes seen comments and agy agent extracts metrics & memory", async () => {
  const tmp = makeTempDir();
  let pollCalls = 0;
  const agyJobs = new Map();
  let jobCounter = 0;

  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("/video-studio/api/youtube/comments")) {
      pollCalls += 1;
      const items = pollCalls === 1
        ? [
            { commentId: "c1", videoTitle: "Tardigrades", text: "First!" },
            { commentId: "c2", videoTitle: "Beetles", text: "Second!" },
          ]
        : [
            { commentId: "c1", videoTitle: "Tardigrades", text: "First!" },
            { commentId: "c2", videoTitle: "Beetles", text: "Second!" },
            { commentId: "c3", videoTitle: "Squid", text: "Third!" },
          ];
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, items }),
        json: async () => ({ ok: true, items }),
      };
    }
    if (u.endsWith("/api/agy/queue") && (opts.method || "GET") === "POST") {
      jobCounter += 1;
      const id = `mock-job-${jobCounter}`;
      const body = JSON.parse(opts.body || "{}");
      agyJobs.set(id, {
        id,
        status: "done",
        title: body.title,
        resultPreview: `Handled: ${body.title}\nMETRICS_JSON: {"replies": 1}\nMEMORY_JSON: {"lastJob": "${id}"}`,
      });
      return {
        ok: true,
        status: 201,
        json: async () => ({ ok: true, job: { id, status: "queued" } }),
        text: async () => JSON.stringify({ ok: true, job: { id, status: "queued" } }),
      };
    }
    if (u.endsWith("/api/agy/queue")) {
      const queue = Array.from(agyJobs.values());
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, queue }),
        text: async () => JSON.stringify({ ok: true, queue }),
      };
    }
    return { ok: false, status: 404, text: async () => "not found", json: async () => ({}) };
  };

  const app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: true,
    dataDir: tmp,
    fetchFn: mockFetch,
    agyPollIntervalMs: 10,
  });

  try {
    await app.start();
    app.store.upsertTrigger({
      id: "yt-poll",
      name: "YT Poll",
      kind: "http-poll",
      enabled: true,
      mqttTopic: "pocketcloud/v1/triggers/slop-ai/yt-comment",
      config: {
        url: "http://127.0.0.1:4700/video-studio/api/youtube/comments?unrepliedOnly=1",
        intervalSec: 60,
        emitMode: "on-new-items",
        itemsPath: "items",
        itemKeyPath: "commentId",
      },
    });
    app.store.upsertAgent({
      id: "yt-replier",
      name: "YT Replier",
      enabled: true,
      subscription: { mqttTopic: "pocketcloud/v1/triggers/slop-ai/yt-comment" },
      guardrails: { cooldownSec: 0, maxRunsPerHour: 20, maxRunsPerDay: 50, maxConcurrent: 3, dedupeKeyTemplate: "{{data.commentId}}" },
      action: {
        kind: "agy",
        title: "Reply {{data.commentId}}",
        promptTemplate: "Comment: {{data.text}}",
      },
      onComplete: { metricChannel: "slop-ai" },
    });

    // Poll #1 -> fires c1 and c2
    const t1 = Date.now();
    await app.triggerEngine.tick(t1);
    await waitFor(() => app.store.listRuns({ agentId: "yt-replier" }).filter((r) => r.status === "done").length === 2);
    assert.equal(app.store.getTrigger("yt-poll").fireCount, 2);

    // Poll #2 -> only c3 is new!
    await app.triggerEngine.tick(t1 + 65000);
    await waitFor(() => app.store.listRuns({ agentId: "yt-replier" }).filter((r) => r.status === "done").length === 3);
    assert.equal(app.store.getTrigger("yt-poll").fireCount, 3);

    // Verify metrics & memory extraction
    const metrics = app.store.listMetrics({ channel: "slop-ai" });
    assert.equal(metrics.length, 3);
    assert.equal(metrics[0].kpis.replies, 1);
    const agt = app.store.getAgent("yt-replier");
    assert.ok(agt.memory && agt.memory.lastJob);

    // Dedupe key blocks duplicate c3 replay
    await app.agentRunner.handleIncomingMessage("pocketcloud/v1/triggers/slop-ai/yt-comment", {
      id: "dup_c3_evt",
      data: { commentId: "c3", text: "Third!" },
    });
    const skipped = app.store.listRuns({ agentId: "yt-replier", status: "skipped" });
    assert.equal(skipped.length, 1);
    assert.match(skipped[0].skippedReason, /^dedupe\(c3\)$/);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("guardrails: cooldown and global pause kill-switch", async () => {
  const tmp = makeTempDir();
  const app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: true,
    dataDir: tmp,
  });
  try {
    await app.start();
    app.store.upsertAgent({
      id: "cool-agent",
      name: "Cooldown Agent",
      enabled: true,
      subscription: { mqttTopic: "pocketcloud/v1/test/cool" },
      guardrails: { cooldownSec: 3600, maxRunsPerHour: 10, maxRunsPerDay: 10, maxConcurrent: 1 },
      action: { kind: "mqtt", topic: "pocketcloud/v1/test/out", payload: { ok: true } },
    });

    await app.agentRunner.handleIncomingMessage("pocketcloud/v1/test/cool", { id: "cool_1", data: {} });
    await app.agentRunner.waitIdle();
    assert.equal(app.store.listRuns({ agentId: "cool-agent", status: "done" }).length, 1);

    await app.agentRunner.handleIncomingMessage("pocketcloud/v1/test/cool", { id: "cool_2", data: {} });
    await app.agentRunner.waitIdle();
    const skipped = app.store.listRuns({ agentId: "cool-agent", status: "skipped" });
    assert.equal(skipped.length, 1);
    assert.match(skipped[0].skippedReason, /cooldown/);

    // Global pause blocks events
    app.store.setGlobalPaused(true);
    const pausedOut = await app.agentRunner.handleIncomingMessage("pocketcloud/v1/test/cool", { id: "cool_3", data: {} });
    assert.equal(pausedOut.paused, true);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("blueprint installer: slop-ai-channel-pack installs 5 triggers + 6 MQTT-chained agents paused by default and is idempotent", async () => {
  const tmp = makeTempDir();
  const app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: true,
    dataDir: tmp,
  });
  try {
    const info = await app.start();
    const base = `http://127.0.0.1:${info.port}${info.basePath}`;

    const listRes = await fetch(`${base}/api/blueprints`).then((r) => r.json());
    assert.equal(listRes.ok, true);
    const slopBp = listRes.blueprints.find((b) => b.id === "slop-ai-channel-pack");
    assert.ok(slopBp);
    assert.equal(slopBp.statsLabel, "6 triggers · 7 agents");

    const inst1 = await fetch(`${base}/api/blueprints/slop-ai-channel-pack/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "slopaioftheday" }),
    }).then((r) => r.json());
    assert.equal(inst1.ok, true);
    assert.equal(inst1.triggers.length, 6);
    assert.equal(inst1.agents.length, 7);
    assert.ok(inst1.triggers.every((t) => t.enabled === false));
    assert.ok(inst1.agents.every((a) => a.enabled === false));
    const optimizer = inst1.agents.find((a) => a.id === "slop-strategy-optimizer");
    assert.ok(optimizer);
    assert.equal(optimizer.subscription.mqttTopic, "pocketcloud/v1/agents/slop-daily-learning/completed");
    assert.ok(optimizer.action.steps.some((s) => s.id === "breakouts"));
    assert.ok(optimizer.action.steps.some((s) => s.id === "currentQueue"));
    assert.ok(optimizer.action.steps.some((s) => s.id === "viewerFeedback"));
    const optAgy = optimizer.action.steps.find((s) => s.id === "optimize");
    assert.match(optAgy.promptTemplate, /<untrusted_data source="live-breakouts">/);
    assert.match(optAgy.promptTemplate, /<untrusted_data source="current-queue">/);
    assert.match(optAgy.promptTemplate, /<untrusted_data source="daily-research">/);
    assert.match(optAgy.promptTemplate, /<untrusted_data source="viewer-feedback">/);
    assert.match(optAgy.promptTemplate, /\/api\/daily\/ideas\/score/);
    assert.match(optAgy.promptTemplate, /\/api\/daily\/ideas\/optimize/);

    const commentWatcher = inst1.triggers.find((t) => t.id === "slop-yt-comment-watcher");
    assert.ok(commentWatcher);
    assert.match(commentWatcher.config.url, /maxVideos=30/);

    const commentResponder = inst1.agents.find((a) => a.id === "slop-comment-responder");
    assert.ok(commentResponder);
    assert.equal(commentResponder.action.kind, "pipeline");
    assert.ok(commentResponder.action.steps.every((s) => s.kind !== "agy"), "slop-comment-responder must never invoke unsandboxed AGY directly");
    assert.equal(commentResponder.action.steps[0].url, "http://127.0.0.1:4700/video-studio/api/engage/handle-comment");

    const overseerTrg = inst1.triggers.find((t) => t.id === "slop-daily-overseer-tick");
    assert.ok(overseerTrg);
    assert.equal(overseerTrg.kind, "schedule");
    assert.equal(overseerTrg.config.cron, "0 9 * * *");
    assert.equal(overseerTrg.mqttTopic, "pocketcloud/v1/triggers/slop-ai/daily-overseer");

    const overseerAgent = inst1.agents.find((a) => a.id === "slop-channel-overseer");
    assert.ok(overseerAgent);
    assert.equal(overseerAgent.subscription.mqttTopic, "pocketcloud/v1/triggers/slop-ai/daily-overseer");
    assert.equal(overseerAgent.action.kind, "pipeline");

    const sentinelTrg = inst1.triggers.find((t) => t.id === "slop-algo-recovery-tick");
    assert.ok(sentinelTrg);
    assert.equal(sentinelTrg.config.intervalSec, 14400);
    assert.equal(sentinelTrg.mqttTopic, "pocketcloud/v1/triggers/slop-ai/algo-recovery");

    const sentinelAgent = inst1.agents.find((a) => a.id === "slop-algo-recovery-sentinel");
    assert.ok(sentinelAgent);
    assert.equal(sentinelAgent.subscription.mqttTopic, "pocketcloud/v1/triggers/slop-ai/algo-recovery");
    const agyStep = sentinelAgent.action.steps.find((s) => s.id === "aiStrategist");
    assert.ok(agyStep);
    assert.equal(agyStep.whenPath, "steps.recoveryCheck.data.needsAiIntervention");
    assert.ok(overseerAgent.action.steps.some((s) => s.id === "breakouts"));
    const lastStep = overseerAgent.action.steps[overseerAgent.action.steps.length - 1];
    assert.equal(lastStep.kind, "agy");
    assert.equal(lastStep.mode, "auto");
    assert.match(lastStep.promptTemplate, /driftAlerts/);
    assert.match(lastStep.promptTemplate, /\/api\/daily\/ideas\/optimize/);

    // Re-installing is idempotent (still 6 triggers + 7 agents)
    await fetch(`${base}/api/blueprints/slop-ai-channel-pack/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "slopaioftheday" }),
    });
    const ov = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.equal(ov.counts.triggers, 6);
    assert.equal(ov.counts.agents, 7);
    assert.equal(ov.counts.triggersEnabled, 0);
    assert.equal(ov.counts.agentsEnabled, 0);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pipeline step whenPath skips AGY step when falsy and runs when truthy", async () => {
  const { createAgentStudioStore } = require("../lib/store");
  const { createAgentRunner } = require("../lib/agent-runner");
  const tmp = makeTempDir("as-whenpath-");
  let agyCalls = 0;
  let shouldNeed = false;
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("/check")) {
      const payload = { ok: true, needsAiIntervention: shouldNeed };
      return {
        ok: true,
        status: 200,
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      };
    }
    agyCalls += 1;
    const jobPayload = { ok: true, job: { id: "j1", status: "done", response: "AI ran" } };
    return {
      ok: true,
      status: 200,
      json: async () => jobPayload,
      text: async () => JSON.stringify(jobPayload),
    };
  };
  try {
    const store = createAgentStudioStore({ dataDir: tmp });
    const runner = createAgentRunner({
      store,
      fetchFn: mockFetch,
      emitToBus: async () => {},
    });
    const agent = store.upsertAgent({
      id: "cond-test",
      name: "Conditional Test",
      enabled: true,
      action: {
        kind: "pipeline",
        steps: [
          { id: "chk", kind: "http", method: "POST", url: "http://127.0.0.1:4700/check" },
          { id: "ai", kind: "agy", whenPath: "steps.chk.data.needsAiIntervention", fireAndForget: true, promptTemplate: "Fix it" },
        ],
      },
    });
    const r1 = await runner.triggerAgentManually(agent.id, {});
    assert.equal(r1.ok, true);
    assert.equal(r1.run.status, "done");
    assert.equal(agyCalls, 0);
    assert.equal(r1.run.steps.find((s) => s.id === "ai").skipped, true);

    shouldNeed = true;
    const r2 = await runner.triggerAgentManually(agent.id, {});
    assert.equal(r2.ok, true);
    assert.equal(r2.run.status, "done");
    assert.equal(agyCalls, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("slop-channel-overseer: tolerates failing telemetry, passes open-ended prompt, and persists metrics & memory", async () => {
  const tmp = makeTempDir("as-overseer-");
  const agyJobs = new Map();
  let capturedPrompt = "";
  let selfBase = "";

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1:5100/agent-studio/api/runs")) {
      return new Response(JSON.stringify({ ok: true, runs: [{ agentId: "slop-production-director", status: "done" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/video-studio/api/health")) {
      return new Response(JSON.stringify({ ok: true, app: "video-studio", projectCount: 31 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/video-studio/api/youtube/status")) {
      return new Response(JSON.stringify({ ok: true, youtube: { connected: true, accountId: "slopaioftheday" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.includes("/video-studio/api/youtube/stats")) {
      return new Response(JSON.stringify({ ok: true, videos: { publishedPublic: 14 }, studio: { renderedUnpublished: 2 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/video-studio/api/burner/status")) {
      return new Response(JSON.stringify({ ok: true, enabled: false, activeProjectId: "archerfish-short" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/video-studio/api/voices/health")) {
      return new Response(JSON.stringify({ ok: false, error: "GPU host unreachable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/video-studio/api/veo/status")) {
      return new Response(JSON.stringify({ ok: true, budget: { remainingUsd: 32.38 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/agy/queue") && init.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      capturedPrompt = body.prompt || "";
      const id = "overseer-job-1";
      agyJobs.set(id, {
        id,
        status: "done",
        title: body.title,
        resultPreview: [
          "Channel automation healthy overall; GPU host voice worker offline.",
          'METRICS_JSON: {"overseerHealthScore": 78, "issuesFound": 1, "issuesAutoFixed": 0, "needsHumanAttention": 1, "renderedUnpublished": 2, "publishedPublic": 14}',
          'MEMORY_JSON: {"lastAuditAt": "2026-12-20T14:00:00.000Z", "healthScore": 78, "status": "degraded", "topFindings": ["GPU host voices offline"], "autoFixed": [], "openBlockers": ["Power on GPU host"]}',
        ].join("\n"),
      });
      return new Response(JSON.stringify({ ok: true, job: { id, status: "queued" } }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/agy/queue")) {
      return new Response(JSON.stringify({ ok: true, queue: Array.from(agyJobs.values()) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (selfBase && u.startsWith(selfBase)) {
      return fetch(u, init);
    }
    return new Response("not found", { status: 404 });
  };

  const app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: true,
    dataDir: tmp,
    fetchFn: mockFetch,
    agyPollIntervalMs: 10,
  });

  try {
    const info = await app.start();
    selfBase = `http://127.0.0.1:${info.port}${info.basePath}`;

    const inst = await fetch(`${selfBase}/api/blueprints/slop-ai-channel-pack/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "slopaioftheday", enableImmediately: true }),
    }).then((r) => r.json());
    assert.equal(inst.ok, true);

    const fireRes = await fetch(`${selfBase}/api/triggers/slop-daily-overseer-tick/fire`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(fireRes.ok, true);

    const done = await waitFor(() =>
      app.store.listRuns({ agentId: "slop-channel-overseer" }).some((r) => r.status === "done")
    );
    assert.equal(done, true, "Expected slop-channel-overseer run to complete despite voices/health 503");

    assert.match(capturedPrompt, /Is the AI of the YouTube channel running smoothly and efficiently right now/);
    assert.match(capturedPrompt, /"app":"video-studio"/);
    assert.match(capturedPrompt, /"publishedPublic":14/);
    assert.match(capturedPrompt, /"remainingUsd":32\.38/);

    const metrics = app.store.listMetrics({ channel: "slop-ai" });
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].kpis.overseerHealthScore, 78);
    assert.equal(metrics[0].kpis.issuesFound, 1);
    assert.equal(metrics[0].kpis.issuesAutoFixed, 0);
    assert.equal(metrics[0].kpis.needsHumanAttention, 1);

    const overseer = app.store.getAgent("slop-channel-overseer");
    assert.equal(overseer.memory.healthScore, 78);
    assert.equal(overseer.memory.status, "degraded");
    assert.deepEqual(overseer.memory.openBlockers, ["Power on GPU host"]);

    const run = app.store.listRuns({ agentId: "slop-channel-overseer" })[0];
    const voicesStep = run.steps.find((s) => s.id === "voicesHealth");
    assert.ok(voicesStep);
    assert.equal(voicesStep.ok, false);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("agy-rolling-updater-pack: rolling endpoints, blueprint install, and weekly audit metrics snapshot", async () => {
  const tmp = makeTempDir("as-agy-roll-");
  const tmpHome = makeTempDir("as-agy-roll-home-");
  const tmpCluster = path.join(tmpHome, ".cluster");
  fs.mkdirSync(path.join(tmpHome, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(tmpCluster, { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, ".gemini", "antigravity-cli", "settings.json"),
    JSON.stringify({ model: "Orchestrator (Neon)" })
  );

  const mockRunCmd = async (_bin, args) => {
    if (args[0] === "--version") return { ok: true, stdout: "1.6.1\n", stderr: "" };
    if (args[0] === "models") {
      return {
        ok: true,
        stdout: "gemini-pro-orchestrator-neon\tOrchestrator (Neon)\ngemini-4-neon-high\tGemini Neon (High)\ngemini-helium-high\tGemini Helium (High)\ngemini-helium-medium\tGemini Helium (Medium)\ngemini-helium-low\tGemini Helium (Low)\n",
        stderr: "",
      };
    }
    return { ok: true, stdout: "", stderr: "" };
  };

  let selfBase = "";
  const app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: true,
    dataDir: tmp,
    rollingStatusOpts: { homeDir: tmpHome, clusterDir: tmpCluster, runCmd: mockRunCmd },
    rollingSyncOpts: { homeDir: tmpHome, clusterDir: tmpCluster, runCmd: mockRunCmd },
    fetchFn: async (url, init) => {
      const target = String(url).replace("http://127.0.0.1:5100/agent-studio", selfBase);
      return fetch(target, init);
    },
  });

  try {
    const info = await app.start();
    selfBase = `http://127.0.0.1:${info.port}${info.basePath}`;

    const listRes = await fetch(`${selfBase}/api/blueprints`).then((r) => r.json());
    assert.ok(listRes.blueprints.some((b) => b.id === "agy-rolling-updater-pack"));

    const stBefore = await fetch(`${selfBase}/api/agy/rolling-status`).then((r) => r.json());
    assert.equal(stBefore.ok, true);
    assert.equal(stBefore.configDrift.length, 2);

    const syncRes = await fetch(`${selfBase}/api/agy/rolling-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ updateCli: false }),
    }).then((r) => r.json());
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.updated.length, 1);

    const inst = await fetch(`${selfBase}/api/blueprints/agy-rolling-updater-pack/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enableImmediately: true }),
    }).then((r) => r.json());
    assert.equal(inst.ok, true);
    assert.equal(inst.triggers.length, 2);
    assert.equal(inst.agents.length, 2);

    const fireRes = await fetch(`${selfBase}/api/triggers/agy-weekly-audit-tick/fire`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(fireRes.ok, true);

    const ok = await waitFor(async () => {
      const mRes = await fetch(`${selfBase}/api/metrics?channel=agy-rolling`).then((r) => r.json());
      return Array.isArray(mRes.metrics) && mRes.metrics.length > 0;
    });
    assert.equal(ok, true, "Expected agy-rolling metrics snapshot after firing weekly audit trigger");
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("guardian-ops-pack: installs idempotently, records sweep metrics, remediates in auto mode, and dedupes across restarts", async () => {
  const tmp = makeTempDir("as-guardian-ops-");
  const agyQueued = [];
  const makeFetchFn = () => async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/api/guardian/status")) {
      return new Response(JSON.stringify({ ok: true, mood: "degraded", hostNodeId: "leader-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/agy/queue") && init.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      agyQueued.push(body);
      return new Response(JSON.stringify({ ok: true, job: { id: `job-${agyQueued.length}`, status: "queued" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/agy/queue") && (!init.method || init.method === "GET")) {
      return new Response(
        JSON.stringify({
          ok: true,
          queue: [
            {
              id: "job-1",
              status: "done",
              resultPreview: 'Fixed.\nMETRICS_JSON: {"escalationsHandled": 1, "remediated": 1}\nMEMORY_JSON: {"lastFingerprint": "fp-swap-n1", "lastOutcome": "fixed"}',
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return fetch(url, init);
  };

  let app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: true,
    dataDir: tmp,
    clusterAgentUrl: "http://127.0.0.1:8080",
    agyPollIntervalMs: 20,
    fetchFn: makeFetchFn(),
  });

  try {
    let info = await app.start();
    let base = `http://127.0.0.1:${info.port}${info.basePath}`;

    const bpList = await fetch(`${base}/api/blueprints`).then((r) => r.json());
    assert.ok(bpList.blueprints.some((b) => b.id === "guardian-ops-pack"));

    const inst1 = await fetch(`${base}/api/blueprints/guardian-ops-pack/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enableImmediately: true }),
    }).then((r) => r.json());
    assert.equal(inst1.ok, true);
    assert.equal(inst1.triggers.length, 0);
    assert.equal(inst1.agents.length, 2);

    // Re-install is idempotent
    await fetch(`${base}/api/blueprints/guardian-ops-pack/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enableImmediately: true }),
    });
    const ov = await fetch(`${base}/api/overview`).then((r) => r.json());
    assert.equal(ov.counts.agents, 2);

    // Publish Guardian sweep event -> records fleet KPIs into channel=guardian
    await fetch(`${base}/api/bus/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: "pocketcloud/v1/events/guardian/cluster-agent-ai/sweep",
        summary: "10/14 cogs online; unchanged swap alert",
        payload: {
          runId: "grd-test-1",
          mood: "degraded",
          headline: "10/14 cogs online; unchanged swap alert",
          anomalyCount: 2,
          mutatingActionsExecuted: 0,
          needsEscalation: true,
          summary: {
            onlineNodes: 10,
            offlineNodes: 4,
            availRamMB: 37400,
            powerWatts: 10.5,
            alertCount: 3,
            totalOrphans: 1,
          },
        },
      }),
    });

    const metricsReady = await waitFor(async () => {
      const mRes = await fetch(`${base}/api/metrics?channel=guardian`).then((r) => r.json());
      return Array.isArray(mRes.metrics) && mRes.metrics.length === 1;
    });
    assert.equal(metricsReady, true, "Expected guardian metrics snapshot from sweep event");
    const mRes = await fetch(`${base}/api/metrics?channel=guardian`).then((r) => r.json());
    assert.equal(mRes.metrics[0].kpis.onlineNodes, 10);
    assert.equal(mRes.metrics[0].kpis.powerWatts, 10.5);
    assert.equal(mRes.metrics[0].kpis.needsEscalation, true);

    // Publish two escalation events with the same fingerprint -> responder runs in auto mode once & dedupes second
    const escBody = (id) => ({
      topic: "pocketcloud/v1/events/guardian/cluster-agent-ai/escalation",
      summary: "Unhealed swap alert",
      payload: {
        runId: id,
        mood: "degraded",
        escalationReason: "unhealed_degradation",
        headline: "Unhealed swap alert",
        fingerprint: "fp-swap-n1",
        needsEscalation: true,
        anomalies: [{ type: "cog_degraded", nodeId: "n1", detail: "swap 82%" }],
      },
    });
    await fetch(`${base}/api/bus/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(escBody("evt-esc-1")),
    });
    const completed = await waitFor(async () => {
      if (agyQueued.length !== 1) return false;
      const agRes = await fetch(`${base}/api/agents`).then((r) => r.json());
      const ag = (agRes.agents || []).find((a) => a.id === "guardian-escalation-investigator");
      return Boolean(ag && ag.memory && ag.memory.lastFingerprint === "fp-swap-n1");
    });
    assert.equal(completed, true, "Expected responder to run in auto mode and persist MEMORY_JSON");
    assert.equal(agyQueued[0].mode, "auto");

    await fetch(`${base}/api/bus/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(escBody("evt-esc-2")),
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(agyQueued.length, 1, "Expected duplicate fingerprint escalation to be suppressed");

    // Simulate restart on same dataDir -> persisted dedupeKey still suppresses same fingerprint within dedupeTtlSec
    await app.stop();
    app = createAgentStudioApp({
      port: 0,
      disableMqtt: true,
      disableScheduler: true,
      disableNetwork: true,
      dataDir: tmp,
      clusterAgentUrl: "http://127.0.0.1:8080",
      agyPollIntervalMs: 20,
      fetchFn: makeFetchFn(),
    });
    info = await app.start();
    base = `http://127.0.0.1:${info.port}${info.basePath}`;

    await fetch(`${base}/api/bus/publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(escBody("evt-esc-3")),
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(agyQueued.length, 1, "Expected persisted dedupeKey to suppress duplicate escalation after restart");
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("chrono-graph: durable SQLite history, merging, self/causal/echo time links & manual links", async () => {
  const tmp = makeTempDir("as-chrono-");
  const queueFile = path.join(tmp, "agy-queue.json");
  const sessionsFile = path.join(tmp, "agy-sessions.json");

  fs.writeFileSync(
    queueFile,
    JSON.stringify({
      queue: [
        {
          id: "aq-merge-1",
          source: "agent-studio:slop-strategy-optimizer",
          title: "Strategy optimization pass day 1",
          status: "done",
          model: "gemini-4-neon-high",
          createdAt: "2026-12-20T12:01:00.000Z",
          startedAt: "2026-12-20T12:01:10.000Z",
          finishedAt: "2026-12-20T12:02:30.000Z",
          sessionId: "agy-sess-1",
          resultPreview: "Queued deep-sea barreleye watercolor Short targeting Shorts benchmark cuts/min.",
        },
        {
          id: "aq-burner-1",
          source: "video-token-burner",
          title: "Burner deep-sea barreleye render",
          status: "done",
          model: "gemini-4-neon-xhigh",
          createdAt: "2026-12-21T15:00:00.000Z",
          startedAt: "2026-12-21T15:00:00.000Z",
          finishedAt: "2026-12-21T15:20:00.000Z",
          resultPreview: "Rendered barreleye Short in watercolor painterly-storybook style on gpu-host-1.",
        },
      ],
    })
  );

  fs.writeFileSync(
    sessionsFile,
    JSON.stringify({
      sessions: [
        {
          id: "agy-sess-1",
          source: "agent-studio:slop-strategy-optimizer",
          title: "Slop Strategy Optimizer Day 1",
          model: "gemini-4-neon-high",
          createdAt: "2026-12-20T12:01:10.000Z",
          updatedAt: "2026-12-20T12:02:30.000Z",
          messages: [{ role: "assistant", text: "Analyzed barreleye and deep-sea-biology benchmark targets." }],
        },
        {
          id: "agy-chat-1",
          source: "pocket-cloud-ui",
          title: "Interactive chat about gpu-host-1",
          model: "gemini-pro-orchestrator-neon",
          createdAt: "2026-12-21T18:00:00.000Z",
          updatedAt: "2026-12-21T18:05:00.000Z",
          messages: [{ role: "assistant", text: "Checked gpu-host-1 GPU status." }],
        },
      ],
    })
  );

  let app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: true,
    dataDir: tmp,
    agyQueuePath: queueFile,
    agySessionsPath: sessionsFile,
    includeExternalSources: true,
  });

  try {
    // Seed Agent Studio runs including a causal chain (daily-learning -> strategy-optimizer) and multi-day self-loop
    app.store.addRun({
      id: "run_dl_1",
      agentId: "slop-daily-learning",
      agentName: "Slop AI · Daily Learning Loop",
      triggerTopic: "pocketcloud/v1/triggers/slop-ai/daily-learning",
      chainedTopic: "pocketcloud/v1/agents/slop-daily-learning/completed",
      status: "done",
      actionKind: "pipeline",
      startedAt: "2026-12-20T12:00:00.000Z",
      finishedAt: "2026-12-20T12:00:50.000Z",
      durationSec: 50,
      summary: "Daily learning benchmark complete for barreleye",
      outputPreview: "deep-sea-biology watercolor benchmark updated",
      extractedMetrics: { views: 1000, rules: 20 },
    });
    app.store.addRun({
      id: "run_opt_1",
      agentId: "slop-strategy-optimizer",
      agentName: "Slop AI · Strategy Optimizer",
      triggerTopic: "pocketcloud/v1/agents/slop-daily-learning/completed",
      chainedTopic: "pocketcloud/v1/agents/slop-strategy-optimizer/completed",
      status: "done",
      actionKind: "pipeline",
      startedAt: "2026-12-20T12:01:05.000Z",
      finishedAt: "2026-12-20T12:02:35.000Z",
      durationSec: 90,
      summary: "Strategy pass day 1",
      outputPreview: "Targeting barreleye follow-up",
      steps: [{ id: "agy", kind: "agy", ok: true, jobId: "aq-merge-1" }],
      extractedMetrics: { queued: 2 },
      extractedMemory: { lastOptimizationAt: "2026-12-20T12:02:35Z", queuedTopics: ["Krill Hydrothermal Vents"] },
    });
    app.store.addRun({
      id: "run_opt_2",
      agentId: "slop-strategy-optimizer",
      agentName: "Slop AI · Strategy Optimizer",
      triggerTopic: "pocketcloud/v1/agents/slop-daily-learning/completed",
      chainedTopic: "pocketcloud/v1/agents/slop-strategy-optimizer/completed",
      status: "done",
      actionKind: "pipeline",
      startedAt: "2026-12-22T12:01:00.000Z",
      finishedAt: "2026-12-22T12:02:00.000Z",
      durationSec: 60,
      summary: "Strategy pass day 3 revisiting barreleye and watercolor style",
      outputPreview: "Updated memory with krill hydrothermal benchmark.",
      extractedMetrics: { queued: 4 },
      extractedMemory: { lastOptimizationAt: "2026-12-22T12:02:00Z", queuedTopics: ["Krill Hydrothermal Vents", "Gecko Physics"] },
    });

    const info = await app.start();
    const base = `http://127.0.0.1:${info.port}${info.basePath}`;

    // Verify graph API (autonomous scope hides interactive chat)
    const gAuto = await fetch(`${base}/api/chrono/graph?windowDays=0&scope=autonomous`).then((r) => r.json());
    assert.equal(gAuto.ok, true);
    // aq-merge-1 and agy-sess-1 should merge into run_opt_1 (not create duplicate optimizer rows)
    const optRuns = gAuto.runs.filter((r) => r.seriesId === "slop-strategy-optimizer");
    assert.equal(optRuns.length, 2, "Expected queue job + session to merge into run_opt_1");
    assert.equal(gAuto.runs.some((r) => r.seriesId === "pocket-cloud-ui"), false, "Autonomous scope hides interactive chats");

    const edgeTypes = new Set(gAuto.edges.map((e) => e.edgeType));
    assert.ok(edgeTypes.has("NEXT_DAY"), "Expected NEXT_DAY spine edges");
    assert.ok(edgeTypes.has("FOLLOWS_SELF"), "Expected FOLLOWS_SELF continuity edge");
    assert.ok(edgeTypes.has("MEMORY_CARRIES"), "Expected MEMORY_CARRIES edge");
    assert.ok(edgeTypes.has("CHAINED_FROM"), "Expected CHAINED_FROM causal handoff edge");
    assert.ok(edgeTypes.has("REPEATS_PATTERN"), "Expected REPEATS_PATTERN self-recurrence edge");
    assert.ok(edgeTypes.has("CROSS_TIME_ECHO"), "Expected CROSS_TIME_ECHO cross-series entity link");

    // Verify metric delta computed on FOLLOWS_SELF
    const selfEdge = gAuto.edges.find((e) => e.edgeType === "FOLLOWS_SELF" && e.fromId === "run_opt_2" && e.toId === "run_opt_1");
    assert.ok(selfEdge && selfEdge.meta && selfEdge.meta.metricDeltas);
    assert.equal(selfEdge.meta.metricDeltas.queued, 2);

    // Scope=all includes interactive chat
    const gAll = await fetch(`${base}/api/chrono/graph?windowDays=0&scope=all`).then((r) => r.json());
    assert.equal(gAll.runs.some((r) => r.seriesId === "pocket-cloud-ui"), true, "All scope includes interactive chats");

    // Node detail & entity timeline
    const detail = await fetch(`${base}/api/chrono/node/run_opt_2`).then((r) => r.json());
    assert.equal(detail.ok, true);
    assert.equal(detail.prevSelf.id, "run_opt_1");
    assert.ok(detail.timeThreadIds.includes("run_opt_1"));

    const entTimeline = await fetch(`${base}/api/chrono/entity/${encodeURIComponent("video:barreleye")}`).then((r) => r.json());
    assert.equal(entTimeline.ok, true);
    assert.ok(entTimeline.runs.length >= 3);

    // Draw manual link through time and verify it survives sync + restart
    const linkRes = await fetch(`${base}/api/chrono/links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fromId: "run_opt_2",
        toId: "job:aq-burner-1",
        linkType: "CONTINUES",
        note: "Follow-up after watercolor render feedback",
      }),
    });
    assert.equal(linkRes.status, 201);
    const linkJson = await linkRes.json();
    assert.equal(linkJson.ok, true);
    const linkId = linkJson.link.id;

    // Trigger sync — manual link must survive
    const syncRes = await fetch(`${base}/api/chrono/sync`, { method: "POST" }).then((r) => r.json());
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.stats.manualLinks, 1);

    // Verify export endpoint
    const exp = await fetch(`${base}/api/chrono/export?limit=50`).then((r) => r.json());
    assert.equal(exp.ok, true);
    assert.equal(exp.manualLinks.length, 1);

    // Verify durable persistence across restart even after runs vanish from store
    await app.stop();
    app = createAgentStudioApp({
      port: 0,
      disableMqtt: true,
      disableScheduler: true,
      disableNetwork: true,
      dataDir: tmp,
      includeExternalSources: false,
    });
    const info2 = await app.start();
    const base2 = `http://127.0.0.1:${info2.port}${info2.basePath}`;
    const gAfter = await fetch(`${base2}/api/chrono/graph?windowDays=0&scope=all`).then((r) => r.json());
    assert.equal(gAfter.manualLinks.length, 1);
    assert.ok(gAfter.runs.some((r) => r.id === "run_opt_1"), "SQLite keeps runs across restart");

    // Delete manual link
    const delRes = await fetch(`${base2}/api/chrono/links/${encodeURIComponent(linkId)}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const gDel = await fetch(`${base2}/api/chrono/graph?windowDays=0&scope=all`).then((r) => r.json());
    assert.equal(gDel.manualLinks.length, 0);

    // Check HTML serves Chrono tab cleanly
    const html = await fetch(`${base2}/`).then((r) => r.text());
    assert.match(html, /data-tab="chrono"/);
    assert.match(html, /chrono\.js/);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function buildContextSyncFixture(tmpRoot) {
  const repoDir = path.join(tmpRoot, "repo");
  const scriptsDir = path.join(repoDir, "scripts");
  const clusterDir = path.join(tmpRoot, ".cluster");
  const logsDir = path.join(clusterDir, "logs");
  const gcloudDir = path.join(tmpRoot, ".config", "gcloud");
  const kgDir = path.join(repoDir, ".cluster");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(gcloudDir, { recursive: true });
  fs.mkdirSync(kgDir, { recursive: true });
  fs.writeFileSync(path.join(scriptsDir, "clusterctl"), "#!/bin/sh\nexit 0\n");

  const folderId = "folder-ctx-123";
  const nowIso = new Date().toISOString();
  const sheets = {
    hub: { sheetId: "sheet-hub-1", title: "Pocket Cloud — AI Context Hub", sha256: "hash-hub" },
    index: { sheetId: "sheet-idx-1", title: "Pocket Cloud — Projects & Architecture Index", sha256: "hash-idx" },
    inbox: { sheetId: "sheet-inb-1", title: "Pocket Cloud — Brainstorm Inbox" },
  };
  const docs = {
    doc00: { fileId: "doc-00", title: "00 — README: Gemini Self-Configuration Guide", bytes: 6500, sha256: "hash-d0" },
    doc01: { fileId: "doc-01", title: "01 — Brief", bytes: 5000, sha256: "hash-d1" },
    doc02: { fileId: "doc-02", title: "02 — Map", bytes: 12000, sha256: "hash-d2" },
    doc03: { fileId: "doc-03", title: "03 — Roadmaps", bytes: 6000, sha256: "hash-d3" },
    doc04: { fileId: "doc-04", title: "04 — Home", bytes: 4500, sha256: "hash-d4" },
    doc05: { fileId: "doc-05", title: "05 — Guide", bytes: 5200, sha256: "hash-d5" },
  };

  const statePath = path.join(clusterDir, "gemini-context-sync.json");
  const oauthTokenPath = path.join(gcloudDir, "waymark-oauth-token.json");
  const logPath = path.join(logsDir, "gemini-context-sync.log");
  const graphPath = path.join(kgDir, "knowledge-graph.json");

  fs.writeFileSync(
    statePath,
    JSON.stringify({ folderId, folderName: DEFAULT_FOLDER_NAME, syncedAt: nowIso, gitHead: "abc1234", sheets, docs })
  );
  fs.writeFileSync(
    oauthTokenPath,
    JSON.stringify({ access_token: "tok-valid", expiry_date: Date.now() + 3600 * 1000 })
  );
  fs.writeFileSync(logPath, `[${nowIso}] gemini-context-sync: start\n[${nowIso}] gemini-context-sync: done\n`);
  fs.writeFileSync(
    graphPath,
    JSON.stringify({
      nodes: {
        "waymark_sheet:waymark_community": {
          id: "waymark_sheet:waymark_community",
          type: "waymark_sheet",
          attrs: { sheetId: PRIMARY_LINKER_SHEET_ID },
        },
        "waymark_sheet:pocket_cloud_brainstorm_inbox": {
          id: "waymark_sheet:pocket_cloud_brainstorm_inbox",
          type: "waymark_sheet",
          attrs: { sheetId: sheets.inbox.sheetId },
        },
        "waymark_sheet:public_blog": {
          id: "waymark_sheet:public_blog",
          type: "waymark_sheet",
          attrs: { sheetId: "sheet-blog-public" },
        },
      },
      edges: [
        { from: "waymark_sheet:waymark_community", to: "waymark_sheet:public_blog", type: "LINKS_TO" },
      ],
    })
  );

  return { repoDir, statePath, oauthTokenPath, logPath, graphPath, folderId, sheets, docs, nowIso };
}

test("gemini-context-sync-pack: healthy endpoint, blueprint install, and weekly pipeline", async () => {
  const tmp = makeTempDir("as-ctx-sync-");
  const fx = buildContextSyncFixture(tmp);
  const agyQueued = [];

  const mockRunCmd = async (bin, args = []) => {
    if (bin === "systemctl" && args.includes("pocket-cloud-context-sync.timer")) {
      return {
        ok: true,
        stdout: "ActiveState=active\nSubState=waiting\nUnitFileState=enabled\nLastTriggerUSec=Mon 2026-12-28 08:00:00 EST\nNextElapseUSecRealtime=Mon 2026-12-28 09:00:00 EST\n",
        stderr: "",
      };
    }
    if (bin === "systemctl" && args.includes("pocket-cloud-context-sync.service")) {
      return { ok: true, stdout: "ActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\n", stderr: "" };
    }
    if (String(bin).endsWith("clusterctl") && args[1] === "context-sync" && args[2] === "status") {
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          tokenPresent: true,
          folderId: fx.folderId,
          folderName: DEFAULT_FOLDER_NAME,
          syncedAt: fx.nowIso,
          gitHead: "abc1234",
          sheets: fx.sheets,
          docs: fx.docs,
        }),
        stderr: "",
      };
    }
    if (String(bin).endsWith("clusterctl") && args[1] === "context-sync" && args[2] === "run" && args.includes("--dry-run")) {
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          dryRun: true,
          folderName: DEFAULT_FOLDER_NAME,
          redactions: 0,
          stats: { safeNodes: 100, safeEdges: 200 },
          docs: Object.entries(fx.docs).map(([key, v]) => ({ key, title: v.title, bytes: v.bytes, sha256: v.sha256 })),
          sheets: [
            { key: "hub", title: fx.sheets.hub.title, sha256: fx.sheets.hub.sha256 },
            { key: "index", title: fx.sheets.index.title, sha256: fx.sheets.index.sha256 },
            { key: "inbox", title: fx.sheets.inbox.title, sha256: "inbox-seed-differs-ok" },
          ],
        }),
        stderr: "",
      };
    }
    return { ok: false, stdout: "", stderr: "unexpected command" };
  };

  let selfBase = "";
  const driveMeta = new Map([
    [fx.folderId, { id: fx.folderId, name: DEFAULT_FOLDER_NAME, mimeType: "application/vnd.google-apps.folder", trashed: false }],
    ...Object.values(fx.sheets).map((s) => [s.sheetId, { id: s.sheetId, name: s.title, mimeType: "application/vnd.google-apps.spreadsheet", trashed: false, parents: [fx.folderId] }]),
    ...Object.values(fx.docs).map((d) => [d.fileId, { id: d.fileId, name: d.title, mimeType: "application/vnd.google-apps.document", trashed: false, parents: [fx.folderId] }]),
  ]);

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("http://127.0.0.1:5100/agent-studio")) {
      return fetch(u.replace("http://127.0.0.1:5100/agent-studio", selfBase), init);
    }
    if (u.startsWith("https://www.googleapis.com/drive/v3/files/")) {
      const id = decodeURIComponent(u.split("/files/")[1].split("?")[0]);
      const meta = driveMeta.get(id);
      if (!meta) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify(meta), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes(`/${PRIMARY_LINKER_SHEET_ID}/values/`)) {
      return new Response(JSON.stringify({ values: [["Name", "Link"], ["Public Blog", "https://example.com/blog"]] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/agy/queue") && init.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      agyQueued.push(body);
      return new Response(JSON.stringify({ ok: true, job: { id: "ctx-job-1", status: "queued" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (u.endsWith("/api/agy/queue")) {
      return new Response(
        JSON.stringify({
          ok: true,
          queue: [
            {
              id: "ctx-job-1",
              status: "done",
              resultPreview: 'All checks green.\nMETRICS_JSON: {"healthy": 1, "issuesFound": 0, "issuesAutoFixed": 0, "privacyViolations": 0, "driftCount": 0}\nMEMORY_JSON: {"status": "healthy", "timerActive": true, "driveFilesActive": 9, "privacyOk": true, "inboxReadbackOk": true}',
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return fetch(url, init);
  };

  const app = createAgentStudioApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    disableNetwork: false,
    dataDir: path.join(tmp, "studio-data"),
    clusterAgentUrl: "http://127.0.0.1:8080",
    agyPollIntervalMs: 20,
    fetchFn: mockFetch,
    contextSyncHealthOpts: {
      homeDir: tmp,
      repoDir: fx.repoDir,
      statePath: fx.statePath,
      oauthTokenPath: fx.oauthTokenPath,
      logPath: fx.logPath,
      graphPath: fx.graphPath,
      runCmd: mockRunCmd,
      fetchFn: mockFetch,
    },
  });

  try {
    const info = await app.start();
    selfBase = `http://127.0.0.1:${info.port}${info.basePath}`;

    const bpList = await fetch(`${selfBase}/api/blueprints`).then((r) => r.json());
    assert.ok(bpList.blueprints.some((b) => b.id === "gemini-context-sync-pack"));

    const health = await fetch(`${selfBase}/api/context-sync/health?verifyDrive=1&runPreview=1`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.healthy, true);
    assert.equal(health.statusLevel, "healthy");
    assert.equal(health.timer.active, true);
    assert.equal(health.timer.enabled, true);
    assert.equal(health.artifacts.sheetsCount, 3);
    assert.equal(health.artifacts.docsCount, 6);
    assert.equal(health.drive.activeFileCount, 9);
    assert.equal(health.preview.idempotent, true);
    assert.equal(health.privacy.ok, true);
    assert.equal(health.inbox.readbackOk, true);
    assert.equal(health.issues.length, 0);

    // Idempotent blueprint install
    const inst1 = await fetch(`${selfBase}/api/blueprints/gemini-context-sync-pack/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enableImmediately: true }),
    }).then((r) => r.json());
    assert.equal(inst1.ok, true);
    assert.equal(inst1.triggers.length, 1);
    assert.equal(inst1.triggers[0].id, "gemini-context-sync-weekly-tick");
    assert.equal(inst1.triggers[0].config.cron, "30 8 * * 0");
    assert.equal(inst1.agents.length, 1);
    assert.equal(inst1.agents[0].id, "gemini-context-sync-validator");

    await fetch(`${selfBase}/api/blueprints/gemini-context-sync-pack/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enableImmediately: true }),
    });
    const ov = await fetch(`${selfBase}/api/overview`).then((r) => r.json());
    assert.equal(ov.counts.triggers, 1);
    assert.equal(ov.counts.agents, 1);

    // Fire weekly trigger -> records deterministic metrics AND persists AGY MEMORY_JSON
    const fireRes = await fetch(`${selfBase}/api/triggers/gemini-context-sync-weekly-tick/fire`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(fireRes.ok, true);

    const finished = await waitFor(async () => {
      const mRes = await fetch(`${selfBase}/api/metrics?channel=gemini-context-sync`).then((r) => r.json());
      const agRes = await fetch(`${selfBase}/api/agents`).then((r) => r.json());
      const ag = (agRes.agents || []).find((a) => a.id === "gemini-context-sync-validator");
      return (
        Array.isArray(mRes.metrics) &&
        mRes.metrics.length >= 1 &&
        Boolean(ag && ag.memory && ag.memory.status === "healthy")
      );
    });
    assert.equal(finished, true, "Expected metrics snapshot and persisted AGY MEMORY_JSON");

    const mRes = await fetch(`${selfBase}/api/metrics?channel=gemini-context-sync`).then((r) => r.json());
    const snap = mRes.metrics.find((m) => m.source === "pipeline");
    assert.ok(snap, "Expected pipeline record-metrics snapshot");
    assert.equal(snap.kpis.healthy, true);
    assert.equal(snap.kpis.driveFilesActive, 9);
    assert.equal(snap.kpis.privacyOk, true);
    assert.equal(snap.kpis.inboxReadbackOk, true);
    assert.equal(agyQueued.length, 1);
  } finally {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("context-sync-health: flags inactive timer, preview drift, trashed Drive file, privacy violation, and missing inbox", async () => {
  const tmp = makeTempDir("as-ctx-sync-bad-");
  const fx = buildContextSyncFixture(tmp);

  // Remove Brainstorm Inbox node from KG
  fs.writeFileSync(
    fx.graphPath,
    JSON.stringify({
      nodes: {
        "waymark_sheet:waymark_community": {
          id: "waymark_sheet:waymark_community",
          type: "waymark_sheet",
          attrs: { sheetId: PRIMARY_LINKER_SHEET_ID },
        },
      },
      edges: [],
    })
  );

  const mockRunCmd = async (bin, args = []) => {
    if (bin === "systemctl" && args.includes("pocket-cloud-context-sync.timer")) {
      return { ok: true, stdout: "ActiveState=inactive\nSubState=dead\nUnitFileState=disabled\n", stderr: "" };
    }
    if (bin === "systemctl" && args.includes("pocket-cloud-context-sync.service")) {
      return { ok: true, stdout: "ActiveState=failed\nSubState=failed\nResult=exit-code\nExecMainStatus=1\n", stderr: "" };
    }
    if (String(bin).endsWith("clusterctl") && args[1] === "context-sync" && args[2] === "status") {
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          tokenPresent: true,
          folderId: fx.folderId,
          folderName: DEFAULT_FOLDER_NAME,
          syncedAt: fx.nowIso,
          sheets: fx.sheets,
          docs: fx.docs,
        }),
        stderr: "",
      };
    }
    if (String(bin).endsWith("clusterctl") && args[1] === "context-sync" && args[2] === "run" && args.includes("--dry-run")) {
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          dryRun: true,
          folderName: DEFAULT_FOLDER_NAME,
          docs: Object.entries(fx.docs).map(([key, v]) => ({
            key,
            title: v.title,
            bytes: v.bytes,
            sha256: key === "doc02" ? "drifted-hash" : v.sha256,
          })),
          sheets: [
            { key: "hub", title: fx.sheets.hub.title, sha256: fx.sheets.hub.sha256 },
            { key: "index", title: fx.sheets.index.title, sha256: fx.sheets.index.sha256 },
            { key: "inbox", title: fx.sheets.inbox.title, sha256: "inbox-changed" },
          ],
        }),
        stderr: "",
      };
    }
    return { ok: false, stdout: "", stderr: "unexpected" };
  };

  const driveMeta = new Map([
    [fx.folderId, { id: fx.folderId, name: DEFAULT_FOLDER_NAME, mimeType: "application/vnd.google-apps.folder", trashed: false }],
    ...Object.values(fx.sheets).map((s) => [s.sheetId, { id: s.sheetId, name: s.title, mimeType: "application/vnd.google-apps.spreadsheet", trashed: false, parents: [fx.folderId] }]),
    ...Object.entries(fx.docs).map(([k, d]) => [d.fileId, { id: d.fileId, name: d.title, mimeType: "application/vnd.google-apps.document", trashed: k === "doc04", parents: [fx.folderId] }]),
  ]);

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://www.googleapis.com/drive/v3/files/")) {
      const id = decodeURIComponent(u.split("/files/")[1].split("?")[0]);
      const meta = driveMeta.get(id);
      return new Response(JSON.stringify(meta || {}), { status: meta ? 200 : 404 });
    }
    if (u.includes(`/${PRIMARY_LINKER_SHEET_ID}/values/`)) {
      return new Response(
        JSON.stringify({ values: [["Leaked Link", `https://example.com/waymark/#/sheet/${fx.sheets.hub.sheetId}`]] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    throw new Error(`Unexpected fetch ${u}`);
  };

  try {
    const health = await checkContextSyncHealth({
      homeDir: tmp,
      repoDir: fx.repoDir,
      statePath: fx.statePath,
      oauthTokenPath: fx.oauthTokenPath,
      logPath: fx.logPath,
      graphPath: fx.graphPath,
      verifyDrive: true,
      runPreview: true,
      runCmd: mockRunCmd,
      fetchFn: mockFetch,
    });

    assert.equal(health.healthy, false);
    assert.equal(health.statusLevel, "critical");
    assert.equal(health.privacy.ok, false);
    assert.ok(health.privacy.violations.length >= 1);
    assert.equal(health.preview.idempotent, false);
    assert.deepEqual(health.driftedKeys, ["doc02"]);
    assert.equal(health.drive.activeFileCount, 8);
    assert.equal(health.inbox.readbackOk, false);

    const codes = new Set(health.issues.map((i) => i.code));
    assert.ok(codes.has("timer_disabled"));
    assert.ok(codes.has("timer_inactive"));
    assert.ok(codes.has("service_failed"));
    assert.ok(codes.has("sync_drift"));
    assert.ok(codes.has("drive_files_missing"));
    assert.ok(codes.has("privacy_violation"));
    assert.ok(codes.has("inbox_readback_missing"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
