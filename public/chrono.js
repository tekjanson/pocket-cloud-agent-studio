/* global PocketUI */
"use strict";

(function () {
  const esc = (v) =>
    window.PocketUI && window.PocketUI.esc
      ? window.PocketUI.esc(v)
      : String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const BASE = window.location.pathname.replace(/\/+$/, "");

  const state = {
    graph: null,
    selectedId: null,
    selectedDetail: null,
    threadIds: new Set(),
    activeEntityId: null,
    pickMode: false,
    layers: {
      self: true,
      causal: true,
      repeats: true,
      echo: true,
      manual: true,
    },
    nodePositions: new Map(), // id -> { x, y, r, run, color }
    hoverId: null,
    loaded: false,
    resizeBound: false,
    bound: false,
    toastFn: null,
    refreshTimer: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function toast(msg) {
    if (typeof state.toastFn === "function") state.toastFn(msg);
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

  function fmtShortTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function fmtDateTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function fmtSpan(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "";
    const s = Math.abs(Number(sec));
    if (s < 90) return `${Math.round(s)}s`;
    if (s < 5400) return `${Math.round(s / 60)}m`;
    if (s < 172800) return `${(s / 3600).toFixed(1)}h`;
    return `${(s / 86400).toFixed(1)}d`;
  }

  function edgeLayer(edgeType) {
    if (edgeType === "FOLLOWS_SELF" || edgeType === "MEMORY_CARRIES") return "self";
    if (edgeType === "CHAINED_FROM") return "causal";
    if (edgeType === "REPEATS_PATTERN") return "repeats";
    if (edgeType === "CROSS_TIME_ECHO") return "echo";
    if (edgeType === "MANUAL_LINK") return "manual";
    return null;
  }

  function renderKpis() {
    const el = $("chronoKpis");
    if (!el || !state.graph) return;
    const st = state.graph.stats || {};
    const ec = st.edgeCounts || {};
    const selfCount = (ec.FOLLOWS_SELF || 0) + (ec.MEMORY_CARRIES || 0);
    const items = [
      { label: "Total Stored Runs", value: String(st.totalRuns || 0) },
      { label: "Days Spanned", value: String(st.days || 0) },
      { label: "Series Lanes", value: String(st.series || 0) },
      { label: "Self Links", value: String(selfCount) },
      { label: "Causal Chains", value: String(ec.CHAINED_FROM || 0) },
      { label: "Repeats / Echoes", value: `${ec.REPEATS_PATTERN || 0} / ${ec.CROSS_TIME_ECHO || 0}` },
      { label: "Manual Time Links", value: String(st.manualLinks || 0) },
    ];
    el.innerHTML = items
      .map((k) => `<div class="kpi-card"><div class="kpi-label">${esc(k.label)}</div><div class="kpi-value">${esc(k.value)}</div></div>`)
      .join("");
  }

  function renderSeriesOptions() {
    const sel = $("chronoSeries");
    if (!sel || !state.graph) return;
    const prev = sel.value || "all";
    const series = state.graph.series || [];
    sel.innerHTML =
      `<option value="all">All series</option>` +
      series.map((s) => `<option value="${esc(s.id)}">${esc(s.name)} (${s.runCount})</option>`).join("");
    if (series.some((s) => s.id === prev) || prev === "all") sel.value = prev;
  }

  function renderDatalist() {
    const dl = $("chronoNodesDatalist");
    if (!dl || !state.graph) return;
    const runs = state.graph.runs || [];
    const stubs = state.graph.stubs || [];
    const entities = (state.graph.entities || []).slice(0, 30);
    const opts = [];
    for (const r of runs.slice().reverse()) {
      opts.push(`<option value="${esc(r.id)}">${esc(r.dayKey)} · ${esc(r.seriesId)} · ${esc(r.title)}</option>`);
    }
    for (const st of stubs) {
      opts.push(`<option value="${esc(st.id)}">${esc(st.dayKey || "")} · ${esc(st.seriesId || "")} · ${esc(st.title || st.id)}</option>`);
    }
    for (const e of entities) {
      opts.push(`<option value="${esc(e.id)}">[${esc(e.kind)}] ${esc(e.label)}</option>`);
    }
    dl.innerHTML = opts.join("");
  }

  function renderEntitiesBar() {
    const bar = $("chronoEntitiesBar");
    const pill = $("chronoActiveEntityPill");
    if (pill) {
      if (state.activeEntityId) {
        const match = (state.graph && state.graph.entities || []).find((e) => e.id === state.activeEntityId);
        pill.textContent = `Entity: ${match ? match.label : state.activeEntityId}`;
        pill.classList.remove("hidden");
      } else {
        pill.classList.add("hidden");
      }
    }
    if (!bar || !state.graph) return;
    const list = (state.graph.recurringPatterns && state.graph.recurringPatterns.length
      ? state.graph.recurringPatterns
      : (state.graph.entities || []).slice(0, 12));
    if (!list.length) {
      bar.innerHTML = `<span class="small muted">No recurring entities in current view.</span>`;
      return;
    }
    bar.innerHTML = list
      .map((e) => {
        const active = state.activeEntityId === e.id ? " active" : "";
        return `<button type="button" class="entity-chip entity-${esc(e.kind)}${active}" data-chrono-entity="${esc(e.id)}">${esc(e.label)} <span class="chip-count">${e.seriesCount}s·${e.viewCount}</span></button>`;
      })
      .join("");
  }

  function renderCanvas() {
    const canvas = $("chronoCanvas");
    const stage = $("chronoCanvasStage");
    if (!canvas || !stage || !state.graph) return;

    const runs = state.graph.runs || [];
    const seriesList = (state.graph.series || []).filter((s) => runs.some((r) => r.seriesId === s.id));
    const width = Math.max(320, stage.clientWidth || 960);
    const laneHeight = 56;
    const padTop = 44;
    const padBottom = 34;
    const height = Math.max(260, Math.min(620, padTop + padBottom + Math.max(1, seriesList.length) * laneHeight));

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background
    ctx.fillStyle = "#080d1a";
    ctx.fillRect(0, 0, width, height);

    const gutterLeft = Math.min(185, Math.max(125, Math.round(width * 0.19)));
    const padRight = 28;
    const plotW = Math.max(120, width - gutterLeft - padRight);

    state.nodePositions.clear();

    if (!runs.length) {
      ctx.fillStyle = "#94a3b8";
      ctx.font = "13px system-ui, sans-serif";
      ctx.fillText("No AI runs match the current filter. Try expanding the window or clicking Sync Graph.", 24, height / 2);
      return;
    }

    const minTs = runs.reduce((m, r) => Math.min(m, r.ts), runs[0].ts);
    const maxTs = runs.reduce((m, r) => Math.max(m, r.ts), runs[0].ts);
    const span = Math.max(60000, maxTs - minTs);
    const xForTs = (ts) => gutterLeft + ((ts - minTs) / span) * plotW;

    const laneIndex = new Map();
    const colorBySeries = new Map();
    seriesList.forEach((s, idx) => {
      laneIndex.set(s.id, idx);
      colorBySeries.set(s.id, s.color || "#a855f7");
    });

    // Draw day columns & NEXT_DAY spine header
    const days = state.graph.days || [];
    ctx.font = "11px ui-monospace, SFMono-Regular, monospace";
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const dayStartMs = Date.parse(`${d.dayKey}T00:00:00Z`);
      const x = Math.max(gutterLeft, Math.min(width - padRight, xForTs(Math.max(minTs, dayStartMs))));
      ctx.strokeStyle = "rgba(148,163,184,0.12)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, padTop - 8);
      ctx.lineTo(x, height - padBottom + 6);
      ctx.stroke();

      const labelStep = Math.max(1, Math.ceil(days.length / Math.max(3, Math.floor(plotW / 92))));
      if (i % labelStep === 0 || i === days.length - 1) {
        ctx.fillStyle = "#94a3b8";
        ctx.fillText(d.dayKey.slice(5), x + 3, 20);
      }
    }
    // NEXT_DAY spine line
    ctx.strokeStyle = "rgba(251,191,36,0.35)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(gutterLeft, 28);
    ctx.lineTo(width - padRight, 28);
    ctx.stroke();

    // Draw swimlanes
    seriesList.forEach((s, idx) => {
      const cy = padTop + idx * laneHeight + laneHeight / 2;
      if (idx % 2 === 0) {
        ctx.fillStyle = "rgba(255,255,255,0.02)";
        ctx.fillRect(gutterLeft, padTop + idx * laneHeight, plotW, laneHeight);
      }
      ctx.strokeStyle = "rgba(148,163,184,0.10)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(gutterLeft, cy);
      ctx.lineTo(width - padRight, cy);
      ctx.stroke();

      // Gutter dot + label
      ctx.fillStyle = s.color || "#a855f7";
      ctx.beginPath();
      ctx.arc(16, cy, 4.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#e2e8f0";
      ctx.font = "11.5px system-ui, sans-serif";
      const label = String(s.name || s.id);
      const clipped = label.length > 20 ? `${label.slice(0, 19)}…` : label;
      ctx.fillText(clipped, 26, cy + 4);
    });

    // Compute node positions with light horizontal separation inside same lane
    const placedByLane = new Map();
    for (const r of runs) {
      const idx = laneIndex.get(r.seriesId);
      if (idx === undefined) continue;
      let x = xForTs(r.ts);
      const cy = padTop + idx * laneHeight + laneHeight / 2;
      const laneArr = placedByLane.get(idx) || [];
      let y = cy;
      for (const prev of laneArr) {
        if (Math.abs(prev.x - x) < 10) {
          y = cy + (laneArr.length % 2 === 0 ? -9 : 9);
          break;
        }
      }
      const color = colorBySeries.get(r.seriesId) || "#a855f7";
      const radius = r.status === "error" ? 6 : (r.memory ? 6.5 : 5);
      const pos = { x, y, r: radius, run: r, color };
      laneArr.push(pos);
      placedByLane.set(idx, laneArr);
      state.nodePositions.set(r.id, pos);
    }

    const hasFocus = Boolean(state.selectedId && state.threadIds.size > 0);
    const hasEntityFocus = Boolean(state.activeEntityId);
    const runMatchesEntity = (r) =>
      !hasEntityFocus || (Array.isArray(r.entities) && r.entities.some((e) => e.id === state.activeEntityId));

    const drawArc = (p1, p2, edgeType, highlighted, dimmed) => {
      const layer = edgeLayer(edgeType);
      if (!layer || !state.layers[layer]) return;

      const sameLane = Math.abs(p1.y - p2.y) < 16;
      const dx = p1.x - p2.x;
      ctx.save();
      ctx.globalAlpha = dimmed ? 0.08 : (highlighted ? 0.95 : (layer === "self" ? 0.42 : 0.48));

      let stroke = "#94a3b8";
      let lw = highlighted ? 2.4 : 1.25;
      let dash = [];
      let cpX = (p1.x + p2.x) / 2;
      let cpY = (p1.y + p2.y) / 2;

      if (edgeType === "FOLLOWS_SELF" || edgeType === "MEMORY_CARRIES") {
        stroke = edgeType === "MEMORY_CARRIES" ? "#e879f9" : "#a855f7";
        lw = edgeType === "MEMORY_CARRIES" ? (highlighted ? 2.8 : 2.0) : (highlighted ? 2.2 : 1.2);
        cpY = Math.min(p1.y, p2.y) - (edgeType === "MEMORY_CARRIES" ? 18 : 6);
      } else if (edgeType === "REPEATS_PATTERN") {
        stroke = "#f59e0b";
        dash = [4, 3];
        cpY = Math.min(p1.y, p2.y) - Math.min(34, Math.max(14, Math.abs(dx) * 0.12));
      } else if (edgeType === "CHAINED_FROM") {
        stroke = "#22d3ee";
        lw = highlighted ? 2.8 : 1.8;
        cpX = (p1.x + p2.x) / 2 + 12;
        cpY = (p1.y + p2.y) / 2;
      } else if (edgeType === "CROSS_TIME_ECHO") {
        stroke = "#c084fc";
        cpY = (p1.y + p2.y) / 2 - (sameLane ? 28 : 12);
      } else if (edgeType === "MANUAL_LINK") {
        stroke = "#10b981";
        lw = highlighted ? 3.2 : 2.3;
        cpY = Math.min(p1.y, p2.y) - Math.min(48, Math.max(18, Math.abs(dx) * 0.15));
      }

      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.moveTo(p2.x, p2.y);
      ctx.quadraticCurveTo(cpX, cpY, p1.x, p1.y);
      ctx.stroke();

      // Diamond marker at midpoint for manual links
      if (edgeType === "MANUAL_LINK" && !dimmed) {
        const mx = 0.25 * p2.x + 0.5 * cpX + 0.25 * p1.x;
        const my = 0.25 * p2.y + 0.5 * cpY + 0.25 * p1.y;
        ctx.setLineDash([]);
        ctx.fillStyle = "#10b981";
        ctx.beginPath();
        ctx.moveTo(mx, my - 4.5);
        ctx.lineTo(mx + 4.5, my);
        ctx.lineTo(mx, my + 4.5);
        ctx.lineTo(mx - 4.5, my);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    };

    // Draw temporal edges
    for (const e of state.graph.edges || []) {
      const p1 = state.nodePositions.get(e.fromId);
      const p2 = state.nodePositions.get(e.toId);
      if (!p1 || !p2) continue;
      const inThread = hasFocus && state.threadIds.has(e.fromId) && state.threadIds.has(e.toId);
      const entMatch = hasEntityFocus && (runMatchesEntity(p1.run) && runMatchesEntity(p2.run));
      const highlighted = (hasFocus && inThread && (e.fromId === state.selectedId || e.toId === state.selectedId)) || entMatch;
      const dimmed = (hasFocus && !inThread) || (hasEntityFocus && !entMatch);
      drawArc(p1, p2, e.edgeType, highlighted, dimmed);
    }

    // Draw manual links on top
    for (const ml of state.graph.manualLinks || []) {
      const p1 = state.nodePositions.get(ml.fromId);
      const p2 = state.nodePositions.get(ml.toId);
      if (!p1 || !p2) continue;
      const inThread = hasFocus && (ml.fromId === state.selectedId || ml.toId === state.selectedId);
      const dimmed = hasFocus && !inThread && !(state.threadIds.has(ml.fromId) && state.threadIds.has(ml.toId));
      drawArc(p1, p2, "MANUAL_LINK", inThread || !hasFocus, dimmed);
    }

    // Draw run nodes
    for (const pos of state.nodePositions.values()) {
      const r = pos.run;
      const isSel = r.id === state.selectedId;
      const isHover = r.id === state.hoverId;
      const inThread = !hasFocus || state.threadIds.has(r.id);
      const matchesEnt = runMatchesEntity(r);

      ctx.save();
      ctx.globalAlpha = (hasFocus && !inThread) || (hasEntityFocus && !matchesEnt) ? 0.16 : 1;

      if (isSel || isHover) {
        ctx.strokeStyle = isSel ? "#ffffff" : "#38bdf8";
        ctx.lineWidth = isSel ? 2.5 : 1.8;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, pos.r + 4, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.fillStyle = r.status === "error" ? "#ef4444" : pos.color;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, pos.r, 0, Math.PI * 2);
      ctx.fill();

      if (r.memory) {
        ctx.strokeStyle = "#e879f9";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  function renderTimelineStream() {
    const el = $("chronoTimelineList");
    const badge = $("chronoStreamCount");
    if (!el || !state.graph) return;
    const runs = (state.graph.runs || []).slice().reverse();
    if (badge) badge.textContent = String(runs.length);
    if (!runs.length) {
      el.innerHTML = `<div class="muted small">No runs in this window.</div>`;
      return;
    }

    // Build delta lookup from FOLLOWS_SELF edges
    const deltaByRun = new Map();
    const linkCountByRun = new Map();
    for (const e of state.graph.edges || []) {
      if (e.edgeType === "FOLLOWS_SELF" && e.meta && e.meta.metricDeltas) {
        deltaByRun.set(e.fromId, e.meta.metricDeltas);
      }
      if (e.edgeType !== "NEXT_DAY" && e.edgeType !== "OCCURRED_ON") {
        linkCountByRun.set(e.fromId, (linkCountByRun.get(e.fromId) || 0) + 1);
      }
    }
    for (const ml of state.graph.manualLinks || []) {
      linkCountByRun.set(ml.fromId, (linkCountByRun.get(ml.fromId) || 0) + 1);
      linkCountByRun.set(ml.toId, (linkCountByRun.get(ml.toId) || 0) + 1);
    }

    const byDay = new Map();
    for (const r of runs) {
      if (!byDay.has(r.dayKey)) byDay.set(r.dayKey, []);
      byDay.get(r.dayKey).push(r);
    }

    const html = [];
    for (const [dayKey, dayRuns] of byDay.entries()) {
      html.push(`<div class="chrono-day-group"><div class="chrono-day-head"><strong>${esc(dayKey)}</strong><span class="small muted">${dayRuns.length} run(s)</span></div>`);
      for (const r of dayRuns) {
        const active = r.id === state.selectedId ? " active" : "";
        const errCls = r.status === "error" ? " err" : "";
        const deltas = deltaByRun.get(r.id);
        const deltaHtml = deltas
          ? Object.entries(deltas).slice(0, 3).map(([k, v]) => `<span class="chrono-delta-chip">${esc(k)} ${v > 0 ? "+" : ""}${v}</span>`).join("")
          : "";
        const entHtml = (r.entities || []).slice(0, 4).map((e) => `<span class="chrono-ent-tag">${esc(e.label)}</span>`).join("");
        const lc = linkCountByRun.get(r.id) || 0;
        html.push(
          `<button type="button" class="chrono-run-row${active}${errCls}" data-chrono-select="${esc(r.id)}">` +
            `<div class="chrono-run-top"><span class="mono small muted">${esc(fmtShortTime(r.ts))}</span><strong>${esc(r.seriesId)}</strong><span class="pc-pill ${r.status === "error" ? "badge-err" : "badge-ok"}">${esc(r.status)}</span></div>` +
            `<div class="chrono-run-title">${esc(r.title)}</div>` +
            `<div class="chrono-run-tags">${deltaHtml}${entHtml}${lc ? `<span class="chrono-link-badge">${lc} links</span>` : ""}</div>` +
          `</button>`
        );
      }
      html.push(`</div>`);
    }
    el.innerHTML = html.join("");
  }

  function renderInspector() {
    const body = $("chronoInspectorBody");
    const fromInput = $("chronoLinkFrom");
    const fromLabel = $("chronoLinkFromLabel");
    if (!body) return;

    const detail = state.selectedDetail;
    if (!detail || !detail.ok) {
      if (fromInput) fromInput.value = "";
      if (fromLabel) fromLabel.value = "";
      body.innerHTML = `<p class="muted small">Select any node on the swimlane canvas or catch-up stream to trace its self-continuity chain, metric deltas, causal handoffs, cross-time echoes, and draw custom links across time.</p>`;
      return;
    }

    if (detail.kind === "entity") {
      const e = detail.entity;
      if (fromInput) fromInput.value = e.id;
      if (fromLabel) fromLabel.value = `${e.label} (${e.id})`;
      const runs = detail.runs || [];
      body.innerHTML =
        `<div class="chrono-insp-head"><span class="pc-pill">${esc(e.kind)}</span><h3>${esc(e.label)}</h3></div>` +
        `<p class="small muted">${runs.length} run(s) across ${Object.keys(detail.seriesCounts || {}).length} series.</p>` +
        `<div class="list-stack">${runs.slice().reverse().map((r) =>
          `<button type="button" class="chrono-jump-btn" data-chrono-select="${esc(r.id)}">${esc(r.dayKey)} · ${esc(r.seriesId)} · ${esc(r.title)}</button>`
        ).join("")}</div>`;
      return;
    }

    const r = detail.node;
    if (fromInput) fromInput.value = r.id;
    if (fromLabel) fromLabel.value = `${r.dayKey} · ${r.seriesId} · ${r.title.slice(0, 48)}`;

    const renderLinkList = (items, label) => {
      if (!items.length) return "";
      return (
        `<div class="chrono-insp-section"><h4>${esc(label)} (${items.length})</h4>` +
        items.slice(0, 12).map((item) => {
          const peer = item.peer || {};
          const peerTxt = peer.kind === "run" ? `${peer.dayKey} · ${peer.seriesId} · ${peer.title}` : (peer.label || item.toId || item.fromId);
          const spanTxt = item.spanSec ? ` (${fmtSpan(item.spanSec)})` : "";
          const canJump = peer.kind === "run" || peer.kind === "entity";
          const targetId = peer.id || (item.direction === "out" ? item.toId : item.fromId);
          const delBtn = item.linkType
            ? `<button type="button" class="pc-btn btn-sm btn-danger-outline" data-chrono-del-link="${esc(item.id)}">Del</button>`
            : "";
          return (
            `<div class="chrono-rel-row">` +
              `<span class="chrono-edge-pill edge-${esc((item.edgeType || item.linkType || "").toLowerCase())}">${esc(item.edgeType || item.linkType)}</span>` +
              (canJump
                ? `<button type="button" class="chrono-jump-link" data-chrono-select="${esc(targetId)}">${esc(peerTxt)}${esc(spanTxt)}</button>`
                : `<span class="small muted">${esc(peerTxt)}${esc(spanTxt)}</span>`) +
              delBtn +
            `</div>`
          );
        }).join("") +
        `</div>`
      );
    };

    const selfDelta = detail.prevSelf && detail.prevSelf.edge && detail.prevSelf.edge.meta && detail.prevSelf.edge.meta.metricDeltas;
    const deltaHtml = selfDelta
      ? `<div class="chrono-run-tags">${Object.entries(selfDelta).map(([k, v]) => `<span class="chrono-delta-chip">${esc(k)} ${v > 0 ? "+" : ""}${v}</span>`).join("")}</div>`
      : "";

    const memHtml = r.memory
      ? `<div class="chrono-insp-section"><h4>Memory Snapshot</h4><pre class="code-box small">${esc(JSON.stringify(r.memory, null, 2))}</pre></div>`
      : "";
    const metHtml = r.metrics
      ? `<div class="chrono-insp-section"><h4>Metrics</h4><pre class="code-box small">${esc(JSON.stringify(r.metrics, null, 2))}</pre>${deltaHtml}</div>`
      : "";

    body.innerHTML =
      `<div class="chrono-insp-head"><span class="pc-pill">${esc(r.seriesId)}</span><span class="pc-pill ${r.status === "error" ? "badge-err" : "badge-ok"}">${esc(r.status)}</span><span class="small mono muted">${esc(fmtDateTime(r.ts))}</span></div>` +
      `<h3>${esc(r.title)}</h3>` +
      `<div class="small mono muted">${esc(r.id)}${r.model ? ` · ${esc(r.model)}` : ""}${r.durationSec ? ` · ${r.durationSec}s` : ""}</div>` +
      (r.outputPreview || r.summary
        ? `<div class="chrono-insp-section"><h4>Summary / Output</h4><p class="small chrono-preview">${esc((r.outputPreview || r.summary).slice(0, 600))}</p></div>`
        : "") +
      metHtml +
      memHtml +
      renderLinkList(detail.manualLinks || [], "Manual Links Through Time") +
      renderLinkList(detail.outgoing || [], "Outgoing Time Links") +
      renderLinkList(detail.incoming || [], "Incoming Time Links");
  }

  async function selectNode(id, { scrollStream = false } = {}) {
    if (!id) return;
    if (state.pickMode) {
      const toInput = $("chronoLinkTo");
      if (toInput) toInput.value = id;
      state.pickMode = false;
      updatePickUi();
      toast(`Target set to ${id}`);
      return;
    }
    state.selectedId = id;
    try {
      const detail = await api(`/api/chrono/node/${encodeURIComponent(id)}`);
      state.selectedDetail = detail;
      state.threadIds = new Set(detail.timeThreadIds || [id]);
      renderCanvas();
      renderTimelineStream();
      renderInspector();
      if (scrollStream) {
        const btn = document.querySelector(`[data-chrono-select="${CSS.escape(id)}"]`);
        if (btn && btn.scrollIntoView) btn.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    } catch (err) {
      toast(`Inspector error: ${err.message}`);
    }
  }

  function updatePickUi() {
    const btn = $("chronoPickTargetBtn");
    const banner = $("chronoPickBanner");
    if (btn) btn.classList.toggle("btn-primary", state.pickMode);
    if (banner) banner.classList.toggle("hidden", !state.pickMode);
  }

  async function load() {
    init();
    const scope = ($("chronoScope") && $("chronoScope").value) || "autonomous";
    const windowDays = ($("chronoWindow") && $("chronoWindow").value) || "30";
    const series = ($("chronoSeries") && $("chronoSeries").value) || "all";
    const q = ($("chronoSearch") && $("chronoSearch").value.trim()) || "";
    const params = new URLSearchParams({ scope, windowDays, limit: "220" });
    if (series && series !== "all") params.set("series", series);
    if (q) params.set("q", q);
    if (state.activeEntityId) params.set("entity", state.activeEntityId);

    try {
      const data = await api(`/api/chrono/graph?${params.toString()}`);
      state.graph = data;
      state.loaded = true;
      renderKpis();
      renderSeriesOptions();
      renderDatalist();
      renderEntitiesBar();
      renderCanvas();
      renderTimelineStream();
      if (state.selectedId) {
        await selectNode(state.selectedId);
      } else {
        renderInspector();
      }
    } catch (err) {
      toast(`Chrono Graph load error: ${err.message}`);
    }
  }

  function hitTest(clientX, clientY) {
    const canvas = $("chronoCanvas");
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    let best = null;
    let bestDist = 14;
    for (const pos of state.nodePositions.values()) {
      const d = Math.hypot(pos.x - mx, pos.y - my);
      if (d < bestDist) {
        bestDist = d;
        best = pos;
      }
    }
    return best;
  }

  function handleCanvasMove(e) {
    const tip = $("chronoTooltip");
    const hit = hitTest(e.clientX, e.clientY);
    const nextHover = hit ? hit.run.id : null;
    if (nextHover !== state.hoverId) {
      state.hoverId = nextHover;
      renderCanvas();
    }
    if (!tip) return;
    if (!hit) {
      tip.classList.add("hidden");
      return;
    }
    const r = hit.run;
    const stageRect = $("chronoCanvasStage").getBoundingClientRect();
    const left = Math.min(stageRect.width - 240, Math.max(8, e.clientX - stageRect.left + 12));
    const top = Math.max(8, e.clientY - stageRect.top - 12);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    tip.innerHTML = `<strong>${esc(r.title)}</strong><div class="small muted">${esc(r.seriesId)} · ${esc(fmtDateTime(r.ts))} · ${esc(r.status)}</div>`;
    tip.classList.remove("hidden");
  }

  function init(opts = {}) {
    if (opts.toastFn) state.toastFn = opts.toastFn;
    if (state.bound) return;
    state.bound = true;

    const canvas = $("chronoCanvas");
    if (canvas) {
      canvas.addEventListener("mousemove", handleCanvasMove);
      canvas.addEventListener("mouseleave", () => {
        state.hoverId = null;
        const tip = $("chronoTooltip");
        if (tip) tip.classList.add("hidden");
        renderCanvas();
      });
      canvas.addEventListener("click", (e) => {
        const hit = hitTest(e.clientX, e.clientY);
        if (hit) selectNode(hit.run.id, { scrollStream: true });
      });
    }

    if (!state.resizeBound) {
      state.resizeBound = true;
      window.addEventListener("resize", () => {
        if (state.graph) renderCanvas();
      });
    }

    ["chronoScope", "chronoWindow", "chronoSeries"].forEach((id) => {
      const el = $(id);
      if (el) el.addEventListener("change", () => load());
    });

    const searchEl = $("chronoSearch");
    if (searchEl) {
      let t = null;
      searchEl.addEventListener("input", () => {
        clearTimeout(t);
        t = setTimeout(() => load(), 250);
      });
    }

    const syncBtn = $("chronoSyncBtn");
    if (syncBtn) {
      syncBtn.addEventListener("click", async () => {
        try {
          syncBtn.disabled = true;
          const out = await api("/api/chrono/sync", { method: "POST" });
          await load();
          toast(`Chrono synced: ${out.stats.totalRuns} runs, ${out.stats.days} days.`);
        } catch (err) {
          toast(`Sync failed: ${err.message}`);
        } finally {
          syncBtn.disabled = false;
        }
      });
    }

    const clearBtn = $("chronoClearThreadBtn");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.selectedId = null;
        state.selectedDetail = null;
        state.threadIds.clear();
        state.activeEntityId = null;
        state.pickMode = false;
        updatePickUi();
        load();
      });
    }

    const fitBtn = $("chronoFitBtn");
    if (fitBtn) fitBtn.addEventListener("click", () => renderCanvas());

    const pickBtn = $("chronoPickTargetBtn");
    if (pickBtn) {
      pickBtn.addEventListener("click", () => {
        state.pickMode = !state.pickMode;
        updatePickUi();
      });
    }

    const linkForm = $("chronoLinkForm");
    if (linkForm) {
      linkForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fromId = ($("chronoLinkFrom") && $("chronoLinkFrom").value.trim()) || "";
        const toId = ($("chronoLinkTo") && $("chronoLinkTo").value.trim()) || "";
        const linkType = ($("chronoLinkType") && $("chronoLinkType").value) || "RELATES_TO";
        const note = ($("chronoLinkNote") && $("chronoLinkNote").value.trim()) || "";
        if (!fromId) return toast("Select a source node first.");
        try {
          const out = await api("/api/chrono/links", {
            method: "POST",
            body: { fromId, toId, linkType, note },
          });
          if ($("chronoLinkNote")) $("chronoLinkNote").value = "";
          await load();
          toast(`Linked ${out.link.linkType} across time.`);
        } catch (err) {
          toast(`Link failed: ${err.message}`);
        }
      });
    }

    const panel = $("tab-chrono");
    if (panel) {
      panel.addEventListener("click", async (e) => {
        const layerBtn = e.target.closest("[data-chrono-layer]");
        if (layerBtn) {
          const key = layerBtn.dataset.chronoLayer;
          state.layers[key] = !state.layers[key];
          layerBtn.classList.toggle("active", state.layers[key]);
          renderCanvas();
          return;
        }
        const entBtn = e.target.closest("[data-chrono-entity]");
        if (entBtn) {
          const eid = entBtn.dataset.chronoEntity;
          state.activeEntityId = state.activeEntityId === eid ? null : eid;
          load();
          return;
        }
        const delBtn = e.target.closest("[data-chrono-del-link]");
        if (delBtn) {
          const lid = delBtn.dataset.chronoDelLink;
          try {
            await api(`/api/chrono/links/${encodeURIComponent(lid)}`, { method: "DELETE" });
            await load();
            toast("Manual link deleted.");
          } catch (err) {
            toast(`Delete failed: ${err.message}`);
          }
          return;
        }
        const selBtn = e.target.closest("[data-chrono-select]");
        if (selBtn) {
          selectNode(selBtn.dataset.chronoSelect);
        }
      });
    }
  }

  function handleSse() {
    if (!state.loaded) return;
    const panel = $("tab-chrono");
    if (!panel || !panel.classList.contains("active")) return;
    if (state.refreshTimer) return;
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      load();
    }, 500);
  }

  window.AgentStudioChrono = {
    init,
    load,
    selectNode,
    handleSse,
  };
})();
