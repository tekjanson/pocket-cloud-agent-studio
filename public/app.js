/* global PocketUI */
"use strict";

(function () {
  const esc = (v) => (window.PocketUI && window.PocketUI.esc ? window.PocketUI.esc(v) : String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])));
  const copyText = (txt) => (window.PocketUI && window.PocketUI.copyTextToClipboard ? window.PocketUI.copyTextToClipboard(txt) : Promise.resolve(false));

  const BASE = window.location.pathname.replace(/\/+$/, "");
  const state = {
    overview: null,
    triggers: [],
    agents: [],
    runs: [],
    events: [],
    metrics: [],
    channels: [],
    blueprints: [],
    globalPaused: false,
    agyOptions: { models: [], harnesses: [], workspaces: ["pocket-cloud"] },
    es: null,
    activeTab: "overview",
  };

  function $(id) {
    return document.getElementById(id);
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toastBar");
    if (!el) return;
    el.textContent = String(msg || "");
    el.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 4000);
  }

  async function api(path, opts = {}) {
    const res = await fetch(`${BASE}${path}`, {
      method: opts.method || "GET",
      headers: opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function switchTab(name) {
    state.activeTab = name;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === name);
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${name}`);
    });
    if (name === "metrics") loadMetrics();
    if (name === "chrono" && window.AgentStudioChrono) {
      window.AgentStudioChrono.load();
    }
    if (name === "bus") {
      loadEvents();
      loadRuns();
    }
  }

  function renderHeaderStatus() {
    const mqttBadge = $("mqttBadge");
    const agyBadge = $("agyBadge");
    const pauseBtn = $("pauseToggleBtn");
    const ov = state.overview || {};
    const mqttOk = Boolean(ov.mqtt && ov.mqtt.connected);
    if (mqttBadge) {
      mqttBadge.textContent = mqttOk ? `MQTT ${ov.mqtt.activeHost || "online"}` : "MQTT local mode";
      mqttBadge.className = `pc-pill ${mqttOk ? "badge-ok" : "badge-warn"}`;
    }
    const agyOk = Boolean(ov.agy && ov.agy.available);
    if (agyBadge) {
      agyBadge.textContent = agyOk ? "AGY ready" : "AGY offline";
      agyBadge.className = `pc-pill ${agyOk ? "badge-ok" : "badge-warn"}`;
    }
    if (pauseBtn) {
      pauseBtn.textContent = state.globalPaused ? "Resume All" : "Pause All";
      pauseBtn.className = `pc-btn ${state.globalPaused ? "btn-primary" : "btn-danger-outline"}`;
    }
  }

  function renderOverviewKpis() {
    const el = $("overviewKpis");
    if (!el) return;
    const ov = state.overview || {};
    const counts = ov.counts || {};
    const kpis = [
      { label: "Triggers Active", value: `${counts.triggersEnabled || 0}/${counts.triggers || 0}` },
      { label: "Agents Enabled", value: `${counts.agentsEnabled || 0}/${counts.agents || 0}` },
      { label: "Active Runs", value: String(counts.activeRuns || 0) },
      { label: "Total Runs", value: String(counts.totalRuns || 0) },
      { label: "Metric Channels", value: String((counts.metricChannels || []).length) },
      { label: "Chrono Runs", value: String((ov.chrono && ov.chrono.totalRuns) || 0) },
      { label: "Status", value: state.globalPaused ? "Paused" : "Live" },
    ];
    el.innerHTML = kpis
      .map((k) => `<div class="kpi-card"><div class="kpi-label">${esc(k.label)}</div><div class="kpi-value">${esc(k.value)}</div></div>`)
      .join("");
  }

  function renderFlowBoard() {
    const el = $("flowBoard");
    if (!el) return;
    const trgHtml = state.triggers.length
      ? state.triggers.map((t) => `<div class="flow-node ${t.enabled ? "ok" : "paused"}"><strong>${esc(t.name)}</strong><div class="mono muted">${esc(t.kind)} · ${esc(t.mqttTopic)}</div></div>`).join("")
      : `<div class="muted small">No triggers yet. Install a blueprint below.</div>`;

    const topics = new Set();
    state.triggers.forEach((t) => t.mqttTopic && topics.add(t.mqttTopic));
    state.agents.forEach((a) => a.subscription && a.subscription.mqttTopic && topics.add(a.subscription.mqttTopic));
    const topicArr = Array.from(topics).slice(0, 12);
    const busHtml = topicArr.length
      ? topicArr.map((tp) => `<div class="flow-node"><div class="mono">${esc(tp)}</div></div>`).join("")
      : `<div class="muted small">No active MQTT routes yet.</div>`;

    const agtHtml = state.agents.length
      ? state.agents.map((a) => {
          const st = a.stats && a.stats.lastStatus === "error" ? "err" : (a.enabled ? "ok" : "paused");
          return `<div class="flow-node ${st}"><strong>${esc(a.name)}</strong><div class="mono muted">${esc((a.action && a.action.kind) || "agy")} · ${Number((a.stats && a.stats.totalRuns) || 0)} runs</div></div>`;
        }).join("")
      : `<div class="muted small">No agents yet.</div>`;

    const metHtml = state.channels.length
      ? state.channels.map((ch) => `<div class="flow-node ok"><strong>${esc(ch)}</strong><div class="muted small">Cadence KPI stream</div></div>`).join("")
      : `<div class="muted small">Metrics appear after agent runs emit KPIs.</div>`;

    el.innerHTML = [
      `<div class="flow-col"><div class="flow-col-title"><span>1. Triggers</span><span>${state.triggers.length}</span></div>${trgHtml}</div>`,
      `<div class="flow-col"><div class="flow-col-title"><span>2. MQTT Bus</span><span>${topicArr.length}</span></div>${busHtml}</div>`,
      `<div class="flow-col"><div class="flow-col-title"><span>3. Agents</span><span>${state.agents.length}</span></div>${agtHtml}</div>`,
      `<div class="flow-col"><div class="flow-col-title"><span>4. Metrics</span><span>${state.channels.length}</span></div>${metHtml}</div>`,
    ].join("");
  }

  function renderBlueprints() {
    const el = $("blueprintsGrid");
    if (!el) return;
    el.innerHTML = state.blueprints
      .map((bp) => {
        const cls = bp.id === "slop-ai-channel-pack" ? "blueprint-card featured" : "blueprint-card";
        return `<div class="${cls}">
          <div>
            <div class="muted small">${esc(bp.category)} · ${esc(bp.statsLabel)}</div>
            <div class="blueprint-title">${esc(bp.name)}</div>
            <p class="muted small">${esc(bp.description)}</p>
          </div>
          <div><button type="button" class="pc-btn btn-primary btn-sm" data-install-bp="${esc(bp.id)}">Install Pack</button></div>
        </div>`;
      })
      .join("");
  }

  function formatRunCard(r) {
    const stCls = r.status === "done" ? "badge-ok" : (r.status === "error" ? "badge-err" : "badge-warn");
    const dur = r.durationSec !== null && r.durationSec !== undefined ? `${r.durationSec}s` : "...";
    const errBlock = r.error ? `<pre class="run-pre">${esc(r.error)}</pre>` : "";
    const outBlock = r.outputPreview ? `<pre class="run-pre">${esc(r.outputPreview)}</pre>` : "";
    return `<div class="item-card">
      <div class="item-head">
        <div class="item-title">${esc(r.agentName || r.agentId)}</div>
        <span class="pc-pill ${stCls}">${esc(r.status)} · ${esc(dur)}</span>
      </div>
      <div class="mono muted">${esc(r.triggerTopic)} · ${esc(r.startedAt || "")}</div>
      <div class="small">${esc(r.summary || "")}</div>
      ${errBlock}${outBlock}
    </div>`;
  }

  function renderOverviewRecentRuns() {
    const el = $("overviewRecentRuns");
    if (!el) return;
    const list = state.runs.slice(0, 6);
    el.innerHTML = list.length ? list.map(formatRunCard).join("") : `<div class="muted small">No runs recorded yet.</div>`;
  }

  function renderTriggers() {
    const badge = $("triggerCountBadge");
    if (badge) badge.textContent = String(state.triggers.length);
    const el = $("triggersList");
    if (!el) return;
    if (!state.triggers.length) {
      el.innerHTML = `<div class="muted small">No triggers configured. Create one or install a blueprint pack.</div>`;
      return;
    }
    el.innerHTML = state.triggers
      .map((t) => {
        const cfg = t.config || {};
        const sched = t.kind === "webhook"
          ? `POST ${BASE}/api/hooks/${cfg.hookId || t.id}`
          : (cfg.cron ? `cron: ${cfg.cron}` : `every ${Number(cfg.intervalSec || 3600)}s`);
        const copyBtn = t.kind === "webhook"
          ? `<button type="button" class="pc-btn btn-sm" data-copy-hook="${esc(`${window.location.origin}${BASE}/api/hooks/${cfg.hookId || t.id}`)}">Copy URL</button>`
          : "";
        return `<div class="item-card">
          <div class="item-head">
            <div class="item-title">${esc(t.name)}</div>
            <span class="pc-pill ${t.enabled ? "badge-ok" : ""}">${esc(t.kind)} · ${t.enabled ? "enabled" : "paused"}</span>
          </div>
          <div class="mono muted">${esc(t.mqttTopic)}</div>
          <div class="small muted">${esc(sched)} · fired ${Number(t.fireCount || 0)}×${t.lastError ? ` · err: ${esc(t.lastError)}` : ""}</div>
          <div class="item-actions">
            <button type="button" class="pc-btn btn-sm btn-primary" data-fire-trg="${esc(t.id)}">Test Fire</button>
            <button type="button" class="pc-btn btn-sm" data-toggle-trg="${esc(t.id)}">${t.enabled ? "Pause" : "Enable"}</button>
            <button type="button" class="pc-btn btn-sm" data-edit-trg="${esc(t.id)}">Edit</button>
            ${copyBtn}
            <button type="button" class="pc-btn btn-sm btn-danger-outline" data-del-trg="${esc(t.id)}">Delete</button>
          </div>
        </div>`;
      })
      .join("");
  }

  function renderAgents() {
    const badge = $("agentCountBadge");
    if (badge) badge.textContent = String(state.agents.length);
    const el = $("agentsList");
    if (!el) return;
    if (!state.agents.length) {
      el.innerHTML = `<div class="muted small">No agents configured yet.</div>`;
      return;
    }
    el.innerHTML = state.agents
      .map((a) => {
        const sub = (a.subscription && a.subscription.mqttTopic) || "";
        const act = (a.action && a.action.kind) || "agy";
        const stats = a.stats || {};
        return `<div class="item-card">
          <div class="item-head">
            <div class="item-title">${esc(a.name)}</div>
            <span class="pc-pill ${a.enabled ? "badge-ok" : ""}">${esc(act)} · ${a.enabled ? "enabled" : "paused"}</span>
          </div>
          <div class="mono muted">sub: ${esc(sub)}</div>
          <div class="small muted">runs: ${Number(stats.totalRuns || 0)} (ok ${Number(stats.okRuns || 0)} / err ${Number(stats.failedRuns || 0)})${stats.lastStatus ? ` · last: ${esc(stats.lastStatus)}` : ""}</div>
          <div class="item-actions">
            <button type="button" class="pc-btn btn-sm btn-primary" data-run-agt="${esc(a.id)}">Test Run</button>
            <button type="button" class="pc-btn btn-sm" data-toggle-agt="${esc(a.id)}">${a.enabled ? "Pause" : "Enable"}</button>
            <button type="button" class="pc-btn btn-sm" data-edit-agt="${esc(a.id)}">Edit</button>
            <button type="button" class="pc-btn btn-sm btn-danger-outline" data-del-agt="${esc(a.id)}">Delete</button>
          </div>
        </div>`;
      })
      .join("");
  }

  function renderEvents() {
    const el = $("eventsList");
    if (!el) return;
    if (!state.events.length) {
      el.innerHTML = `<div class="muted small">No MQTT events captured yet.</div>`;
      return;
    }
    el.innerHTML = state.events
      .map((ev) => `<div class="item-card">
        <div class="item-head">
          <span class="mono">${esc(ev.topic)}</span>
          <span class="pc-pill">${esc(ev.source || "mqtt")}</span>
        </div>
        <div class="small">${esc(ev.summary || "")}</div>
        <div class="small muted">${esc(ev.iso || "")} · matched: ${esc((ev.matchedAgents || []).join(", ") || "none")}</div>
      </div>`)
      .join("");
  }

  function renderRuns() {
    const el = $("runsList");
    if (!el) return;
    el.innerHTML = state.runs.length ? state.runs.map(formatRunCard).join("") : `<div class="muted small">No runs recorded yet.</div>`;
  }

  function buildSparklineSvg(values) {
    if (!values.length) return "";
    const w = 220;
    const h = 64;
    const minV = Math.min(...values);
    const maxV = Math.max(...values);
    const span = maxV - minV || 1;
    const pts = values
      .map((v, i) => {
        const x = values.length === 1 ? w / 2 : Math.round((i / (values.length - 1)) * (w - 8) + 4);
        const y = Math.round(h - 6 - ((v - minV) / span) * (h - 12));
        return `${x},${y}`;
      })
      .join(" ");
    return `<svg class="chart-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="KPI trend sparkline"><polyline fill="none" stroke="#a855f7" stroke-width="2" points="${esc(pts)}" /></svg>`;
  }

  function renderMetrics() {
    const sel = $("metChannelFilter");
    if (sel) {
      const prev = sel.value || "all";
      const opts = ["all", ...state.channels];
      sel.innerHTML = opts.map((ch) => `<option value="${esc(ch)}"${ch === prev ? " selected" : ""}>${esc(ch)}</option>`).join("");
    }
    const kpiGrid = $("metricsKpiGrid");
    const charts = $("metricsCharts");
    const wrap = $("metricsTableWrap");
    const seriesByKey = new Map();
    for (const m of state.metrics) {
      const kpis = m.kpis || {};
      for (const [k, v] of Object.entries(kpis)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          if (!seriesByKey.has(k)) seriesByKey.set(k, []);
          seriesByKey.get(k).push(v);
        }
      }
    }
    if (kpiGrid) {
      if (!seriesByKey.size) {
        kpiGrid.innerHTML = `<div class="muted small">No numeric KPIs recorded in this window yet.</div>`;
      } else {
        kpiGrid.innerHTML = Array.from(seriesByKey.entries())
          .map(([k, vals]) => `<div class="kpi-card"><div class="kpi-label">${esc(k)}</div><div class="kpi-value">${esc(vals[vals.length - 1])}</div></div>`)
          .join("");
      }
    }
    if (charts) {
      charts.innerHTML = Array.from(seriesByKey.entries())
        .slice(0, 6)
        .map(([k, vals]) => `<div class="chart-card"><div class="small muted">${esc(k)} (${vals.length} pts)</div>${buildSparklineSvg(vals)}</div>`)
        .join("");
    }
    if (wrap) {
      if (!state.metrics.length) {
        wrap.innerHTML = `<div class="muted small">No cadence snapshots yet.</div>`;
      } else {
        const metricRows = state.metrics
          .slice()
          .reverse()
          .slice(0, 50)
          .map((m) => `<tr><td>${esc((m.iso || "").slice(0, 16).replace("T", " "))}</td><td>${esc(m.channel)}</td><td>${esc(m.summary)}</td><td class="mono">${esc(JSON.stringify(m.kpis || {}))}</td></tr>`)
          .join("");
        wrap.innerHTML = `<table class="metrics-table"><thead><tr><th>Time</th><th>Channel</th><th>Summary</th><th>KPIs</th></tr></thead><tbody>${metricRows}</tbody></table>`;
      }
    }
  }

  function renderAll() {
    renderHeaderStatus();
    renderOverviewKpis();
    renderFlowBoard();
    renderBlueprints();
    renderOverviewRecentRuns();
    renderTriggers();
    renderAgents();
    renderEvents();
    renderRuns();
    renderMetrics();
  }

  async function loadOverview() {
    const ov = await api("/api/overview");
    state.overview = ov;
    state.triggers = ov.triggers || [];
    state.agents = ov.agents || [];
    state.runs = ov.recentRuns || [];
    state.events = ov.recentEvents || [];
    state.metrics = ov.recentMetrics || [];
    state.channels = (ov.counts && ov.counts.metricChannels) || [];
    state.blueprints = ov.blueprints || [];
    state.globalPaused = Boolean(ov.globalPaused);
    renderAll();
  }

  async function loadAgyOptions() {
    try {
      const res = await api("/api/agy/options");
      state.agyOptions = res;
      const fill = (id, list, includeDefault) => {
        const sel = $(id);
        if (!sel) return;
        const head = includeDefault ? `<option value="">Default</option>` : "";
        sel.innerHTML = head + (list || []).map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
      };
      fill("agtHarness", res.harnesses, true);
      fill("agtModel", res.models, true);
      fill("agtWorkspace", res.workspaces && res.workspaces.length ? res.workspaces : ["pocket-cloud"], false);
    } catch {}
  }

  async function loadEvents() {
    const res = await api("/api/bus/events?limit=100");
    state.events = res.events || [];
    renderEvents();
  }

  async function loadRuns() {
    const res = await api("/api/runs?limit=100");
    state.runs = res.runs || [];
    renderRuns();
    renderOverviewRecentRuns();
  }

  async function loadMetrics() {
    const ch = ($("metChannelFilter") && $("metChannelFilter").value) || "all";
    const win = ($("metWindowFilter") && $("metWindowFilter").value) || "168";
    const res = await api(`/api/metrics?channel=${encodeURIComponent(ch)}&windowHours=${encodeURIComponent(win)}&limit=200`);
    state.metrics = res.metrics || [];
    state.channels = res.channels || state.channels;
    renderMetrics();
  }

  function updateTriggerKindFields() {
    const kind = $("trgKind").value;
    $("trgScheduleFields").classList.toggle("hidden", kind !== "schedule");
    $("trgHttpFields").classList.toggle("hidden", kind !== "http-poll");
    $("trgWebhookFields").classList.toggle("hidden", kind !== "webhook");
  }

  function updateAgentKindFields() {
    const kind = $("agtActionKind").value;
    $("agtAgyFields").classList.toggle("hidden", kind !== "agy");
    $("agtJsonActionFields").classList.toggle("hidden", kind === "agy");
  }

  function resetTriggerForm() {
    $("triggerForm").reset();
    $("trgEditId").value = "";
    $("triggerFormTitle").textContent = "Create Trigger";
    $("trgEnabled").checked = true;
    updateTriggerKindFields();
  }

  function fillTriggerForm(t) {
    const cfg = t.config || {};
    $("trgEditId").value = t.id;
    $("trgId").value = t.id;
    $("trgName").value = t.name || "";
    $("trgDescription").value = t.description || "";
    $("trgKind").value = t.kind || "schedule";
    $("trgMqttTopic").value = t.mqttTopic || "";
    $("trgEnabled").checked = Boolean(t.enabled);
    $("trgIntervalSec").value = cfg.intervalSec || 3600;
    $("trgCron").value = cfg.cron || "";
    $("trgPayloadJson").value = cfg.payload ? JSON.stringify(cfg.payload, null, 2) : "";
    $("trgPollUrl").value = cfg.url || "";
    $("trgPollInterval").value = cfg.intervalSec || 3600;
    $("trgEmitMode").value = cfg.emitMode || "on-new-items";
    $("trgItemsPath").value = cfg.itemsPath || "";
    $("trgItemKeyPath").value = cfg.itemKeyPath || "";
    $("trgFingerprintPath").value = cfg.fingerprintPath || "";
    $("trgHookId").value = cfg.hookId || t.id;
    $("trgHookSecret").value = cfg.secret || "";
    $("triggerFormTitle").textContent = `Edit Trigger: ${t.id}`;
    updateTriggerKindFields();
    switchTab("triggers");
  }

  function resetAgentForm() {
    $("agentForm").reset();
    $("agtEditId").value = "";
    $("agentFormTitle").textContent = "Create Agent";
    $("agtEnabled").checked = true;
    $("agtMemoryJson").value = "{}";
    updateAgentKindFields();
  }

  function fillAgentForm(a) {
    const sub = a.subscription || {};
    const g = a.guardrails || {};
    const act = a.action || {};
    const done = a.onComplete || {};
    $("agtEditId").value = a.id;
    $("agtId").value = a.id;
    $("agtName").value = a.name || "";
    $("agtDescription").value = a.description || "";
    $("agtTopic").value = sub.mqttTopic || "";
    $("agtFilterJson").value = sub.filter ? JSON.stringify(sub.filter) : "";
    $("agtCooldownSec").value = g.cooldownSec ?? 60;
    $("agtMaxPerHour").value = g.maxRunsPerHour ?? 10;
    $("agtMaxPerDay").value = g.maxRunsPerDay ?? 50;
    $("agtDedupeKey").value = g.dedupeKeyTemplate || "";
    $("agtActionKind").value = act.kind || "agy";
    $("agtHarness").value = act.harness || "";
    $("agtModel").value = act.model || "";
    $("agtWorkspace").value = act.workspace || "pocket-cloud";
    $("agtPrompt").value = act.promptTemplate || "";
    const jsonAct = { ...act };
    delete jsonAct.kind;
    $("agtActionJson").value = act.kind === "agy" ? "" : JSON.stringify(jsonAct, null, 2);
    $("agtChainTopic").value = done.emitMqttTopic || "";
    $("agtMetricChannel").value = done.metricChannel || "";
    $("agtMemoryJson").value = JSON.stringify(a.memory || {}, null, 2);
    $("agtEnabled").checked = Boolean(a.enabled);
    $("agentFormTitle").textContent = `Edit Agent: ${a.id}`;
    updateAgentKindFields();
    switchTab("agents");
  }

  function bindEvents() {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });
    $("jumpToBusBtn").addEventListener("click", () => switchTab("bus"));
    $("pauseToggleBtn").addEventListener("click", async () => {
      try {
        const out = await api("/api/pause", { method: "POST", body: { paused: !state.globalPaused } });
        state.globalPaused = Boolean(out.globalPaused);
        renderHeaderStatus();
        renderOverviewKpis();
        showToast(state.globalPaused ? "All triggers and agents paused." : "Agent Studio resumed.");
      } catch (err) {
        showToast(`Error: ${err.message}`);
      }
    });

    $("trgKind").addEventListener("change", updateTriggerKindFields);
    $("agtActionKind").addEventListener("change", updateAgentKindFields);
    $("triggerResetBtn").addEventListener("click", resetTriggerForm);
    $("agentResetBtn").addEventListener("click", resetAgentForm);
    $("refreshBusBtn").addEventListener("click", loadEvents);
    $("refreshRunsBtn").addEventListener("click", loadRuns);
    $("refreshMetricsBtn").addEventListener("click", loadMetrics);
    $("metChannelFilter").addEventListener("change", loadMetrics);
    $("metWindowFilter").addEventListener("change", loadMetrics);

    document.querySelectorAll(".var-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const ta = $("agtPrompt");
        ta.value = `${ta.value}${ta.value ? "\n" : ""}${chip.dataset.insert}`;
        ta.focus();
      });
    });

    $("triggerForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const kind = $("trgKind").value;
        const config = {};
        if (kind === "schedule") {
          config.intervalSec = Number($("trgIntervalSec").value) || 3600;
          if ($("trgCron").value.trim()) config.cron = $("trgCron").value.trim();
          const rawP = $("trgPayloadJson").value.trim();
          if (rawP) config.payload = JSON.parse(rawP);
        } else if (kind === "http-poll") {
          config.url = $("trgPollUrl").value.trim();
          config.intervalSec = Number($("trgPollInterval").value) || 3600;
          config.emitMode = $("trgEmitMode").value;
          if ($("trgItemsPath").value.trim()) config.itemsPath = $("trgItemsPath").value.trim();
          if ($("trgItemKeyPath").value.trim()) config.itemKeyPath = $("trgItemKeyPath").value.trim();
          if ($("trgFingerprintPath").value.trim()) config.fingerprintPath = $("trgFingerprintPath").value.trim();
        } else {
          config.hookId = $("trgHookId").value.trim() || $("trgId").value.trim();
          config.secret = $("trgHookSecret").value.trim();
        }
        const editId = $("trgEditId").value.trim();
        const body = {
          id: editId || $("trgId").value.trim() || undefined,
          name: $("trgName").value.trim(),
          description: $("trgDescription").value.trim(),
          kind,
          mqttTopic: $("trgMqttTopic").value.trim() || undefined,
          enabled: $("trgEnabled").checked,
          config,
        };
        if (editId) await api(`/api/triggers/${encodeURIComponent(editId)}`, { method: "PUT", body });
        else await api("/api/triggers", { method: "POST", body });
        resetTriggerForm();
        await loadOverview();
        showToast("Trigger saved.");
      } catch (err) {
        showToast(`Trigger error: ${err.message}`);
      }
    });

    $("agentForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const kind = $("agtActionKind").value;
        let action;
        if (kind === "agy") {
          action = {
            kind: "agy",
            harness: $("agtHarness").value || undefined,
            model: $("agtModel").value || undefined,
            workspace: $("agtWorkspace").value || "pocket-cloud",
            promptTemplate: $("agtPrompt").value,
            mode: "auto",
          };
        } else {
          const parsed = $("agtActionJson").value.trim() ? JSON.parse($("agtActionJson").value) : {};
          action = { ...parsed, kind };
        }
        const rawFilter = $("agtFilterJson").value.trim();
        const rawMem = $("agtMemoryJson").value.trim();
        const editId = $("agtEditId").value.trim();
        const body = {
          id: editId || $("agtId").value.trim() || undefined,
          name: $("agtName").value.trim(),
          description: $("agtDescription").value.trim(),
          enabled: $("agtEnabled").checked,
          subscription: {
            mqttTopic: $("agtTopic").value.trim(),
            filter: rawFilter ? JSON.parse(rawFilter) : null,
          },
          guardrails: {
            cooldownSec: Number($("agtCooldownSec").value) || 0,
            maxRunsPerHour: Number($("agtMaxPerHour").value) || 0,
            maxRunsPerDay: Number($("agtMaxPerDay").value) || 0,
            maxConcurrent: 1,
            dedupeKeyTemplate: $("agtDedupeKey").value.trim(),
          },
          action,
          onComplete: {
            emitMqttTopic: $("agtChainTopic").value.trim(),
            metricChannel: $("agtMetricChannel").value.trim(),
          },
          memory: rawMem ? JSON.parse(rawMem) : {},
        };
        if (editId) await api(`/api/agents/${encodeURIComponent(editId)}`, { method: "PUT", body });
        else await api("/api/agents", { method: "POST", body });
        resetAgentForm();
        await loadOverview();
        showToast("Agent saved.");
      } catch (err) {
        showToast(`Agent error: ${err.message}`);
      }
    });

    $("publishForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const topic = $("pubTopic").value.trim();
        const payload = $("pubPayload").value.trim() ? JSON.parse($("pubPayload").value) : {};
        await api("/api/bus/publish", { method: "POST", body: { topic, payload } });
        showToast(`Published event to ${topic}`);
        setTimeout(() => { loadEvents(); loadRuns(); }, 400);
      } catch (err) {
        showToast(`Publish error: ${err.message}`);
      }
    });

    $("manualMetricForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const channel = $("manMetChannel").value.trim() || "default";
        const summary = $("manMetSummary").value.trim() || "Manual snapshot";
        const kpis = JSON.parse($("manMetKpis").value || "{}");
        await api("/api/metrics", { method: "POST", body: { channel, summary, kpis } });
        await loadMetrics();
        showToast("Snapshot recorded.");
      } catch (err) {
        showToast(`Metric error: ${err.message}`);
      }
    });

    document.body.addEventListener("click", async (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      try {
        if (btn.dataset.installBp) {
          const out = await api(`/api/blueprints/${encodeURIComponent(btn.dataset.installBp)}/install`, {
            method: "POST",
            body: {
              accountId: ($("bpAccountId") && $("bpAccountId").value.trim()) || "slopaioftheday",
              enableImmediately: Boolean($("bpEnableNow") && $("bpEnableNow").checked),
            },
          });
          await loadOverview();
          showToast(`Installed ${out.blueprintName} (${out.triggers.length} triggers, ${out.agents.length} agents).`);
        } else if (btn.dataset.fireTrg) {
          const out = await api(`/api/triggers/${encodeURIComponent(btn.dataset.fireTrg)}/fire`, { method: "POST", body: {} });
          await loadOverview();
          showToast(`Fired trigger (${out.firedCount || 0} event(s)).`);
        } else if (btn.dataset.toggleTrg) {
          const t = state.triggers.find((x) => x.id === btn.dataset.toggleTrg);
          if (!t) return;
          await api(`/api/triggers/${encodeURIComponent(t.id)}`, { method: "PUT", body: { enabled: !t.enabled } });
          await loadOverview();
        } else if (btn.dataset.editTrg) {
          const t = state.triggers.find((x) => x.id === btn.dataset.editTrg);
          if (t) fillTriggerForm(t);
        } else if (btn.dataset.delTrg) {
          await api(`/api/triggers/${encodeURIComponent(btn.dataset.delTrg)}`, { method: "DELETE" });
          await loadOverview();
          showToast("Trigger deleted.");
        } else if (btn.dataset.copyHook) {
          const ok = await copyText(btn.dataset.copyHook);
          showToast(ok ? "Webhook URL copied." : "Copy failed.");
        } else if (btn.dataset.runAgt) {
          showToast("Starting agent test run...");
          const out = await api(`/api/agents/${encodeURIComponent(btn.dataset.runAgt)}/run`, { method: "POST", body: {} });
          await loadOverview();
          showToast(`Agent run finished: ${out.run ? out.run.status : "ok"}`);
        } else if (btn.dataset.toggleAgt) {
          const a = state.agents.find((x) => x.id === btn.dataset.toggleAgt);
          if (!a) return;
          await api(`/api/agents/${encodeURIComponent(a.id)}`, { method: "PUT", body: { enabled: !a.enabled } });
          await loadOverview();
        } else if (btn.dataset.editAgt) {
          const a = state.agents.find((x) => x.id === btn.dataset.editAgt);
          if (a) fillAgentForm(a);
        } else if (btn.dataset.delAgt) {
          await api(`/api/agents/${encodeURIComponent(btn.dataset.delAgt)}`, { method: "DELETE" });
          await loadOverview();
          showToast("Agent deleted.");
        }
      } catch (err) {
        showToast(`Action error: ${err.message}`);
      }
    });
  }

  function connectSse() {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource(`${BASE}/api/events/stream`);
    state.es = es;
    const refreshSoon = (() => {
      let t = null;
      return () => {
        if (t) return;
        t = setTimeout(() => {
          t = null;
          loadOverview().catch(() => {});
        }, 400);
      };
    })();
    ["status", "trigger", "trigger-deleted", "agent", "agent-deleted", "run", "event", "metrics"].forEach((ev) => {
      es.addEventListener(ev, refreshSoon);
    });
    es.addEventListener("chrono", () => {
      if (window.AgentStudioChrono) window.AgentStudioChrono.handleSse();
    });
  }

  bindEvents();
  if (window.AgentStudioChrono) window.AgentStudioChrono.init({ toastFn: showToast });
  updateTriggerKindFields();
  updateAgentKindFields();
  loadOverview().catch((err) => showToast(`Load error: ${err.message}`));
  loadAgyOptions();
  connectSse();
  if (window.location.hash === "#chrono") {
    switchTab("chrono");
  }
})();
