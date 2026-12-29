"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const { DEFAULT_DATA_DIR } = require("./store");

const VALID_MANUAL_LINK_TYPES = Object.freeze([
  "CONTINUES",
  "CAUSED_BY",
  "SUPERSEDES",
  "REVISITS",
  "CONTRADICTS",
  "RELATES_TO",
]);

const KNOWN_HOSTS = Object.freeze([
  "workstation-1",
  "node-note",
  "node-hdm",
  "node-pixel",
  "node-poco",
  "node-jelly",
  "node-oneplus",
  "gpu-host-1",
  "media-box-2",
  "media-box-1",
  "game-host-1",
  "tablet-1",
  "steamdeck",
  "nanopi-zero2",
  "retroid",
  "boox",
  "mac-host-1",
]);

const KNOWN_APPS = Object.freeze([
  "video-studio",
  "agent-studio",
  "knowledge-graph",
  "home-hub",
  "cad-studio",
  "pocket-call",
  "even-caster",
  "riddles-diary",
  "sound-caster",
  "disc-caster",
  "game-caster",
  "media-caster",
  "waymark",
  "mqtt-profiler",
  "work-timeline",
  "guardian",
]);

const KNOWN_VIDEO_ANCHORS = Object.freeze([
  "barreleye",
  "glass-octopus",
  "mantis-shrimp",
  "tardigrade",
  "krill",
  "gecko",
  "wood-frog",
  "archerfish",
  "chernobyl-wolves",
  "bombardier-beetle",
  "deep-sea-snail",
  "tube-worm",
]);

const TOPIC_LEXICON = Object.freeze([
  { slug: "deep-sea-biology", label: "Deep-Sea Biology", re: /\b(?:deep[\s-]sea|hydrothermal|abyssal|trench|polymetallic|nodules?|vent\s+crab|barreleye|krill)\b/i },
  { slug: "weird-animals", label: "Weird Animals", re: /\b(?:weird\s+animal|extremophile|tardigrade|mantis\s+shrimp|gecko|archerfish|wood\s+frog|bombardier|beetle|octopus|snail)\b/i },
  { slug: "science-physics", label: "Science & Physics", re: /\b(?:van\s+der\s+waals|cavitation|radiation|physics|bioluminescen|molecular|dry\s+adhesion)\b/i },
  { slug: "shorts-benchmark", label: "Shorts Benchmark", re: /\b(?:benchmark|cuts\s*\/\s*min|title\s*len|hashtags?|movement[\s-]?score|caption[\s-]?band|retention)\b/i },
  { slug: "living-motion", label: "Living Motion", re: /\b(?:living[\s-]?mesh|living[\s-]?animation|data-bone|liferr?ules?|movement[\s-]?score|articulated|dof)\b/i },
  { slug: "watercolor-style", label: "Watercolor Style", re: /\b(?:watercolor|painterly[\s-]?storybook|gouache|storybook)\b/i },
  { slug: "ram-swap-alert", label: "RAM / Swap Alert", re: /\b(?:low\s+ram|swap|oom|memfree|memory\s+alert|cleanup|availrammb|orphan)\b/i },
  { slug: "quota-conservation", label: "Quota Conservation", re: /\b(?:weekly_deficit|conserving|quota|fivehour|five[\s-]?hour|5h\s+pct|reserve|token[\s-]?burner)\b/i },
  { slug: "youtube-comments", label: "YouTube Comments", re: /\b(?:comment(?:s|id)?|viewer\s+feedback|subscriber|replied|reply|topic\s+request)\b/i },
  { slug: "model-rollout", label: "Model Rollout", re: /\b(?:rolling[\s-]?status|rolling[\s-]?sync|model[\s-]?tiers?|agyversion|cli\s+release|drift|gemini-4|claude-opus)\b/i },
  { slug: "colab-gpu", label: "Colab GPU", re: /\b(?:colab|h100|ltx-?2|wan\s*2\.?1|gpu\s+render|gpu-host-1)\b/i },
  { slug: "ble-mesh", label: "BLE Mesh", re: /\b(?:ble\s+mesh|rfcomm|l2cap|bluetooth\s+mesh|ble\s+ota)\b/i },
  { slug: "solar-shed", label: "Solar Shed", re: /\b(?:solar\s+shed|esp32|zigbee\s+shed|lqi\s+18)\b/i },
  { slug: "bluetooth-gamepad", label: "Bluetooth Gamepad", re: /\b(?:stadia|8bitdo|eight\s+bit|gamepad|bluetooth\s+controller)\b/i },
  { slug: "local-llm", label: "Local LLM", re: /\b(?:qwen|quinn\s*30|ollama|local\s+llm|local\s+gpu)\b/i },
  { slug: "mqtt-bus", label: "MQTT Bus", re: /\b(?:mqtt|mosquitto|pocketcloud\/v1\/|broker)\b/i },
  { slug: "channel-autopilot", label: "Channel Autopilot", re: /\b(?:autopilot|overseer|slopaioftheday|slop[\s-]?ai|strategy\s+optimizer|daily[\s-]?learning)\b/i },
]);

const SERIES_COLORS = Object.freeze({
  "slop-strategy-optimizer": "#a855f7",
  "slop-daily-learning": "#38bdf8",
  "slop-production-director": "#22d3ee",
  "slop-channel-overseer": "#c084fc",
  "slop-comment-responder": "#f472b6",
  "slop-metrics-collector": "#2dd4bf",
  "video-token-burner": "#fb7185",
  "video-studio-daily-paired": "#fda4af",
  "guardian-fleet-metrics": "#fbbf24",
  "guardian-escalation-investigator": "#f59e0b",
  "agy-rolling-adopter": "#60a5fa",
  "agy-rolling-auditor": "#34d399",
  "riddles-diary": "#10b981",
  "pocket-cloud-ui": "#818cf8",
  "pocket-call": "#f43f5e",
  "even-ai": "#38bdf8",
});

const CATEGORY_PALETTE = Object.freeze({
  "autonomous-agent": ["#a855f7", "#38bdf8", "#22d3ee", "#2dd4bf", "#60a5fa", "#c084fc"],
  "video-burner": ["#fb7185", "#fda4af", "#f472b6"],
  "guardian": ["#f59e0b", "#fbbf24", "#fb923c"],
  "diary": ["#34d399", "#10b981"],
  "interactive-chat": ["#818cf8", "#6366f1", "#94a3b8"],
});

const AUTONOMOUS_EXTERNAL_PREFIXES = [
  "agent-studio:",
  "video-token-burner",
  "video-studio-daily-paired",
  "riddles-diary",
  "guardian",
];

function slugify(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function titleCase(raw) {
  return String(raw || "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function safeJsonParse(raw, fallback = null) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeJsonStringify(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === "object" && !Array.isArray(val) && Object.keys(val).length === 0) return null;
  try {
    return JSON.stringify(val);
  } catch {
    return null;
  }
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

function toDayKey(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function toWeekKey(tsMs) {
  const d = new Date(tsMs);
  const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function normalizeSeriesId(rawSource) {
  const raw = String(rawSource || "").trim();
  if (!raw) return "unknown";
  const stripped = raw.startsWith("agent-studio:") ? raw.slice("agent-studio:".length) : raw;
  return slugify(stripped) || "unknown";
}

function isAutonomousSource(rawSource, fallback = true) {
  const raw = String(rawSource || "").trim().toLowerCase();
  if (!raw) return Boolean(fallback);
  if (AUTONOMOUS_EXTERNAL_PREFIXES.some((p) => raw.startsWith(p))) return true;
  if (["pocket-cloud-ui", "pocket-call", "even-ai", "web-agy", "chat"].includes(raw)) return false;
  return Boolean(fallback);
}

function classifySeriesCategory(seriesId, autonomous) {
  if (!autonomous) return "interactive-chat";
  if (seriesId.startsWith("guardian")) return "guardian";
  if (seriesId.includes("burner") || seriesId.startsWith("video-studio")) return "video-burner";
  if (seriesId.includes("riddles") || seriesId.includes("diary")) return "diary";
  return "autonomous-agent";
}

function pickSeriesColor(seriesId, category) {
  if (SERIES_COLORS[seriesId]) return SERIES_COLORS[seriesId];
  const palette = CATEGORY_PALETTE[category] || CATEGORY_PALETTE["autonomous-agent"];
  let hash = 0;
  for (let i = 0; i < seriesId.length; i++) hash = (hash * 31 + seriesId.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length];
}

function extractEntitiesFromRun(runObj = {}) {
  const map = new Map();
  const add = (id, kind, label) => {
    const cleanId = String(id || "").trim();
    if (!cleanId || map.has(cleanId)) return;
    map.set(cleanId, { id: cleanId, kind, label: String(label || cleanId).slice(0, 80) });
  };

  const parts = [
    runObj.title,
    runObj.summary,
    runObj.outputPreview,
    runObj.triggerTopic,
    runObj.chainedTopic,
  ];
  if (runObj.metrics && typeof runObj.metrics === "object") {
    try { parts.push(JSON.stringify(runObj.metrics)); } catch {}
  }
  if (runObj.memory && typeof runObj.memory === "object") {
    try { parts.push(JSON.stringify(runObj.memory)); } catch {}
  }
  const haystack = parts.filter(Boolean).join(" \n ");
  const lower = haystack.toLowerCase();

  for (const host of KNOWN_HOSTS) {
    if (lower.includes(host)) {
      add(`host:${host}`, "host", host);
    }
  }

  for (const app of KNOWN_APPS) {
    const re = new RegExp(`\\b${app.replace(/-/g, "[-\\s]")}\\b`, "i");
    if (re.test(haystack)) {
      add(`app:${app}`, "app", titleCase(app));
    }
  }

  const videoSlugRe = /\b((?:slop-2026-\d{2}-\d{2}|why-this-6-foot-worm|3-deep-sea)-[a-z0-9-]+)\b/gi;
  let vm;
  while ((vm = videoSlugRe.exec(haystack)) !== null) {
    const slug = slugify(vm[1]);
    if (slug) add(`video:${slug}`, "video", slug);
  }

  for (const anchor of KNOWN_VIDEO_ANCHORS) {
    const re = new RegExp(`\\b${anchor.replace(/-/g, "[-\\s]")}\\b`, "i");
    if (re.test(haystack)) {
      add(`video:${anchor}`, "video", titleCase(anchor));
    }
  }

  for (const entry of TOPIC_LEXICON) {
    if (entry.re.test(haystack)) {
      add(`topic:${entry.slug}`, "topic", entry.label);
    }
  }

  const mem = runObj.memory && typeof runObj.memory === "object" ? runObj.memory : null;
  if (mem && Array.isArray(mem.queuedTopics)) {
    for (const qt of mem.queuedTopics) {
      const qtTitle = typeof qt === "string" ? qt : (qt && qt.title ? qt.title : "");
      const qtSlug = slugify(qtTitle);
      if (qtSlug) add(`topic:${qtSlug}`, "topic", String(qtTitle).slice(0, 60));
    }
  }

  return Array.from(map.values());
}

function computeMetricDeltas(prevMetrics, currMetrics) {
  if (!prevMetrics || !currMetrics || typeof prevMetrics !== "object" || typeof currMetrics !== "object") {
    return null;
  }
  const deltas = {};
  for (const [k, v] of Object.entries(currMetrics)) {
    const pv = prevMetrics[k];
    if (typeof v === "number" && Number.isFinite(v) && typeof pv === "number" && Number.isFinite(pv)) {
      const diff = Math.round((v - pv) * 1000) / 1000;
      if (diff !== 0) deltas[k] = diff;
    }
  }
  return Object.keys(deltas).length ? deltas : null;
}

function diffMemoryKeys(prevMem, currMem) {
  const prevObj = prevMem && typeof prevMem === "object" && !Array.isArray(prevMem) ? prevMem : {};
  const currObj = currMem && typeof currMem === "object" && !Array.isArray(currMem) ? currMem : {};
  const carriedKeys = [];
  const newKeys = [];
  const changedKeys = [];
  for (const k of Object.keys(currObj)) {
    if (Object.prototype.hasOwnProperty.call(prevObj, k)) {
      carriedKeys.push(k);
      if (JSON.stringify(prevObj[k]) !== JSON.stringify(currObj[k])) changedKeys.push(k);
    } else {
      newKeys.push(k);
    }
  }
  return { carriedKeys, newKeys, changedKeys };
}

function readJsonFileArray(filePath, arrayKeys) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === "object") {
      for (const key of arrayKeys) {
        if (Array.isArray(raw[key])) return raw[key];
      }
      return Object.values(raw).filter((v) => v && typeof v === "object" && v.id);
    }
  } catch {}
  return [];
}

function makeEdgeId(edgeType, fromId, toId) {
  const hash = crypto.createHash("sha1").update(`${edgeType}|${fromId}|${toId}`).digest("hex").slice(0, 14);
  return `te_${edgeType.toLowerCase()}_${hash}`;
}

function createChronoGraph({
  dataDir = DEFAULT_DATA_DIR,
  store = null,
  agyQueuePath = undefined,
  agySessionsPath = undefined,
  includeExternalSources = undefined,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir || DEFAULT_DATA_DIR);
  const isDefaultDataDir = resolvedDataDir === path.resolve(DEFAULT_DATA_DIR);
  const shouldIncludeExternal =
    includeExternalSources !== undefined
      ? Boolean(includeExternalSources)
      : (isDefaultDataDir || agyQueuePath !== undefined || agySessionsPath !== undefined);

  const queuePath =
    agyQueuePath !== undefined
      ? agyQueuePath
      : (shouldIncludeExternal ? path.join(os.homedir(), ".cluster", "agy-queue.json") : null);
  const sessionsPath =
    agySessionsPath !== undefined
      ? agySessionsPath
      : (shouldIncludeExternal ? path.join(os.homedir(), ".cluster", "agy-sessions.json") : null);

  fs.mkdirSync(resolvedDataDir, { recursive: true });
  const dbPath = path.join(resolvedDataDir, "chrono-graph.db");
  const db = new DatabaseSync(dbPath);
  let closed = false;

  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS days (
      day_key TEXT PRIMARY KEY,
      week_key TEXT NOT NULL,
      first_ts INTEGER NOT NULL,
      last_ts INTEGER NOT NULL,
      run_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS series (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      autonomous INTEGER NOT NULL DEFAULT 1,
      color TEXT NOT NULL,
      run_count INTEGER NOT NULL DEFAULT 0,
      first_ts INTEGER,
      last_ts INTEGER
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      series_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      autonomous INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      ts INTEGER NOT NULL,
      day_key TEXT NOT NULL,
      duration_sec REAL,
      trigger_topic TEXT,
      chained_topic TEXT,
      event_id TEXT,
      job_id TEXT,
      session_id TEXT,
      model TEXT,
      summary TEXT NOT NULL,
      output_preview TEXT NOT NULL,
      metrics_json TEXT,
      memory_json TEXT,
      entities_json TEXT,
      source_origin TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_runs_ts ON runs(ts);
    CREATE INDEX IF NOT EXISTS idx_runs_day ON runs(day_key);
    CREATE INDEX IF NOT EXISTS idx_runs_series_ts ON runs(series_id, ts);
    CREATE INDEX IF NOT EXISTS idx_runs_job ON runs(job_id);
    CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id);

    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      mention_count INTEGER NOT NULL DEFAULT 0,
      first_ts INTEGER,
      last_ts INTEGER
    );

    CREATE TABLE IF NOT EXISTS temporal_edges (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      edge_type TEXT NOT NULL,
      from_ts INTEGER,
      to_ts INTEGER,
      span_sec REAL,
      weight REAL NOT NULL DEFAULT 1.0,
      reason TEXT NOT NULL,
      meta_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_edges_from ON temporal_edges(from_id);
    CREATE INDEX IF NOT EXISTS idx_edges_to ON temporal_edges(to_id);
    CREATE INDEX IF NOT EXISTS idx_edges_type ON temporal_edges(edge_type);

    CREATE TABLE IF NOT EXISTS manual_links (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      link_type TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'operator',
      created_at TEXT NOT NULL
    );
  `);

  const stmts = {
    upsertSeries: db.prepare(`
      INSERT INTO series (id, name, category, autonomous, color, run_count, first_ts, last_ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        category = excluded.category,
        autonomous = excluded.autonomous,
        color = excluded.color
    `),
    upsertRun: db.prepare(`
      INSERT INTO runs (
        id, series_id, kind, autonomous, title, status, started_at, finished_at, ts, day_key,
        duration_sec, trigger_topic, chained_topic, event_id, job_id, session_id, model,
        summary, output_preview, metrics_json, memory_json, entities_json, source_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        series_id = excluded.series_id,
        kind = excluded.kind,
        autonomous = excluded.autonomous,
        title = CASE WHEN length(excluded.title) > length(runs.title) THEN excluded.title ELSE runs.title END,
        status = excluded.status,
        started_at = excluded.started_at,
        finished_at = COALESCE(excluded.finished_at, runs.finished_at),
        ts = excluded.ts,
        day_key = excluded.day_key,
        duration_sec = COALESCE(excluded.duration_sec, runs.duration_sec),
        trigger_topic = COALESCE(excluded.trigger_topic, runs.trigger_topic),
        chained_topic = COALESCE(excluded.chained_topic, runs.chained_topic),
        event_id = COALESCE(excluded.event_id, runs.event_id),
        job_id = COALESCE(excluded.job_id, runs.job_id),
        session_id = COALESCE(excluded.session_id, runs.session_id),
        model = COALESCE(excluded.model, runs.model),
        summary = CASE WHEN length(excluded.summary) > length(runs.summary) THEN excluded.summary ELSE runs.summary END,
        output_preview = CASE WHEN length(excluded.output_preview) > length(runs.output_preview) THEN excluded.output_preview ELSE runs.output_preview END,
        metrics_json = COALESCE(excluded.metrics_json, runs.metrics_json),
        memory_json = COALESCE(excluded.memory_json, runs.memory_json),
        entities_json = COALESCE(excluded.entities_json, runs.entities_json),
        source_origin = CASE
          WHEN runs.source_origin != excluded.source_origin THEN 'merged'
          ELSE runs.source_origin
        END
    `),
    findByJobId: db.prepare(`SELECT * FROM runs WHERE job_id = ? LIMIT 1`),
    findBySessionId: db.prepare(`SELECT * FROM runs WHERE session_id = ? LIMIT 1`),
    findMergeCandidate: db.prepare(`
      SELECT * FROM runs
      WHERE series_id = ? AND source_origin IN ('agent-studio', 'merged') AND abs(ts - ?) <= 120000
      ORDER BY abs(ts - ?) ASC
      LIMIT 1
    `),
    mergeRunFields: db.prepare(`
      UPDATE runs SET
        job_id = COALESCE(?, job_id),
        session_id = COALESCE(?, session_id),
        model = COALESCE(?, model),
        title = CASE WHEN length(?) > length(title) THEN ? ELSE title END,
        output_preview = CASE WHEN length(?) > length(output_preview) THEN ? ELSE output_preview END,
        entities_json = ?,
        source_origin = 'merged'
      WHERE id = ?
    `),
    updateSeriesStats: db.prepare(`
      UPDATE series SET run_count = ?, first_ts = ?, last_ts = ? WHERE id = ?
    `),
    insertDay: db.prepare(`
      INSERT INTO days (day_key, week_key, first_ts, last_ts, run_count)
      VALUES (?, ?, ?, ?, ?)
    `),
    insertEntity: db.prepare(`
      INSERT INTO entities (id, kind, label, mention_count, first_ts, last_ts)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    insertEdge: db.prepare(`
      INSERT OR REPLACE INTO temporal_edges (
        id, from_id, to_id, edge_type, from_ts, to_ts, span_sec, weight, reason, meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getRunById: db.prepare(`SELECT * FROM runs WHERE id = ? LIMIT 1`),
    getEntityById: db.prepare(`SELECT * FROM entities WHERE id = ? LIMIT 1`),
    getSeriesById: db.prepare(`SELECT * FROM series WHERE id = ? LIMIT 1`),
    insertManualLink: db.prepare(`
      INSERT INTO manual_links (id, from_id, to_id, link_type, note, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `),
    deleteManualLink: db.prepare(`DELETE FROM manual_links WHERE id = ?`),
    getManualLink: db.prepare(`SELECT * FROM manual_links WHERE id = ? LIMIT 1`),
    allRunsAsc: db.prepare(`SELECT * FROM runs ORDER BY ts ASC, id ASC`),
    allSeries: db.prepare(`SELECT * FROM series ORDER BY last_ts DESC, name ASC`),
    allDaysAsc: db.prepare(`SELECT * FROM days ORDER BY day_key ASC`),
    allEntities: db.prepare(`SELECT * FROM entities ORDER BY mention_count DESC, id ASC`),
    allEdges: db.prepare(`SELECT * FROM temporal_edges`),
    allManualLinks: db.prepare(`SELECT * FROM manual_links ORDER BY created_at DESC`),
  };

  function runInTransaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      db.exec("COMMIT");
      return res;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function ensureSeriesRow(seriesId, name, autonomous = true) {
    const cleanId = slugify(seriesId) || "unknown";
    const autoFlag = autonomous ? 1 : 0;
    const category = classifySeriesCategory(cleanId, autonomous);
    const color = pickSeriesColor(cleanId, category);
    const displayName = String(name || titleCase(cleanId)).trim().slice(0, 120) || cleanId;
    stmts.upsertSeries.run(cleanId, displayName, category, autoFlag, color, 0, null, null);
    return cleanId;
  }

  function hydrateRun(row) {
    if (!row) return null;
    return {
      id: row.id,
      seriesId: row.series_id,
      kind: row.kind,
      autonomous: Boolean(row.autonomous),
      title: row.title,
      status: row.status,
      startedAt: row.started_at,
      finishedAt: row.finished_at || null,
      ts: row.ts,
      dayKey: row.day_key,
      durationSec: row.duration_sec !== null && row.duration_sec !== undefined ? Number(row.duration_sec) : null,
      triggerTopic: row.trigger_topic || null,
      chainedTopic: row.chained_topic || null,
      eventId: row.event_id || null,
      jobId: row.job_id || null,
      sessionId: row.session_id || null,
      model: row.model || null,
      summary: row.summary || "",
      outputPreview: row.output_preview || "",
      metrics: safeJsonParse(row.metrics_json, null),
      memory: safeJsonParse(row.memory_json, null),
      entities: safeJsonParse(row.entities_json, []) || [],
      sourceOrigin: row.source_origin || "agent-studio",
    };
  }

  function hydrateEdge(row) {
    if (!row) return null;
    return {
      id: row.id,
      fromId: row.from_id,
      toId: row.to_id,
      edgeType: row.edge_type,
      fromTs: row.from_ts,
      toTs: row.to_ts,
      spanSec: row.span_sec !== null && row.span_sec !== undefined ? Number(row.span_sec) : null,
      weight: Number(row.weight || 1),
      reason: row.reason || "",
      meta: safeJsonParse(row.meta_json, {}) || {},
    };
  }

  function hydrateManualLink(row) {
    if (!row) return null;
    return {
      id: row.id,
      fromId: row.from_id,
      toId: row.to_id,
      linkType: row.link_type,
      note: row.note || "",
      createdBy: row.created_by || "operator",
      createdAt: row.created_at,
    };
  }

  function upsertAgentRunInternal(run) {
    if (!run || !run.id) return false;
    if (run.status === "skipped") return false;
    const seriesId = normalizeSeriesId(run.agentId || run.agentName || "agent");
    const agentObj = store && typeof store.getAgent === "function" ? store.getAgent(run.agentId) : null;
    const seriesName = (agentObj && agentObj.name) || run.agentName || titleCase(seriesId);
    ensureSeriesRow(seriesId, seriesName, true);

    const startedAt = run.startedAt || new Date().toISOString();
    const ts = parseTimestampMs(startedAt);
    const dayKey = toDayKey(ts);

    let jobId = run.jobId || null;
    if (!jobId && Array.isArray(run.steps)) {
      for (const s of run.steps) {
        if (s && s.jobId) {
          jobId = String(s.jobId);
          break;
        }
      }
    }

    const metrics = run.extractedMetrics && typeof run.extractedMetrics === "object" ? run.extractedMetrics : null;
    const memory = run.extractedMemory && typeof run.extractedMemory === "object" ? run.extractedMemory : null;
    const summary = String(run.summary || "").slice(0, 600);
    const outputPreview = String(run.outputPreview || "").slice(0, 2000);
    const title = String(run.title || (summary && summary !== "Completed" ? summary : `${seriesName}`)).slice(0, 140);
    const entities = extractEntitiesFromRun({
      title,
      summary,
      outputPreview,
      triggerTopic: run.triggerTopic,
      chainedTopic: run.chainedTopic,
      metrics,
      memory,
    });

    stmts.upsertRun.run(
      String(run.id),
      seriesId,
      String(run.actionKind || "agent"),
      1,
      title,
      String(run.status || "done"),
      startedAt,
      run.finishedAt || null,
      ts,
      dayKey,
      run.durationSec !== null && run.durationSec !== undefined ? Number(run.durationSec) : null,
      run.triggerTopic ? String(run.triggerTopic) : null,
      run.chainedTopic ? String(run.chainedTopic) : null,
      run.eventId ? String(run.eventId) : null,
      jobId,
      run.sessionId ? String(run.sessionId) : null,
      run.model ? String(run.model) : null,
      summary,
      outputPreview,
      safeJsonStringify(metrics),
      safeJsonStringify(memory),
      JSON.stringify(entities),
      "agent-studio"
    );
    return true;
  }

  function mergeIntoExisting(existingRow, patch) {
    const existingEntities = safeJsonParse(existingRow.entities_json, []) || [];
    const newEntities = extractEntitiesFromRun({
      title: patch.title || existingRow.title,
      summary: existingRow.summary,
      outputPreview: patch.outputPreview || existingRow.output_preview,
      triggerTopic: existingRow.trigger_topic,
      chainedTopic: existingRow.chained_topic,
      metrics: safeJsonParse(existingRow.metrics_json, null),
      memory: safeJsonParse(existingRow.memory_json, null),
    });
    const mergedMap = new Map();
    for (const e of [...existingEntities, ...newEntities]) {
      if (e && e.id && !mergedMap.has(e.id)) mergedMap.set(e.id, e);
    }
    const nextTitle = String(patch.title || "").slice(0, 140);
    const nextPreview = String(patch.outputPreview || "").slice(0, 2000);
    stmts.mergeRunFields.run(
      patch.jobId || null,
      patch.sessionId || null,
      patch.model || null,
      nextTitle,
      nextTitle,
      nextPreview,
      nextPreview,
      JSON.stringify(Array.from(mergedMap.values())),
      existingRow.id
    );
  }

  function ingestAgyQueueJob(job) {
    if (!job || !job.id) return false;
    const rawSource = String(job.source || "agy-queue").trim();
    const seriesId = normalizeSeriesId(rawSource);
    const autonomous = isAutonomousSource(rawSource, true);
    const existingAgent = store && typeof store.getAgent === "function" ? store.getAgent(seriesId) : null;
    const seriesName = (existingAgent && existingAgent.name) || titleCase(seriesId);

    const startedAt = job.startedAt || job.createdAt || new Date().toISOString();
    const ts = parseTimestampMs(startedAt);
    const title = String(job.title || `${seriesName} job`).slice(0, 140);
    const outputPreview = String(job.resultPreview || job.output || job.error || "").slice(0, 2000);
    const model = job.model ? String(job.model) : null;
    const sessionId = job.sessionId ? String(job.sessionId) : null;

    const byJob = stmts.findByJobId.get(String(job.id));
    if (byJob) {
      mergeIntoExisting(byJob, { jobId: String(job.id), sessionId, model, title, outputPreview });
      return true;
    }

    const cand = stmts.findMergeCandidate.get(seriesId, ts, ts);
    if (cand && (!cand.job_id || cand.job_id === String(job.id))) {
      mergeIntoExisting(cand, { jobId: String(job.id), sessionId, model, title, outputPreview });
      return true;
    }

    ensureSeriesRow(seriesId, seriesName, autonomous);
    const dayKey = toDayKey(ts);
    const finishedAt = job.finishedAt || null;
    let durationSec = null;
    if (job.durationSec !== undefined && Number.isFinite(Number(job.durationSec))) {
      durationSec = Number(job.durationSec);
    } else if (finishedAt) {
      const fms = Date.parse(finishedAt);
      if (Number.isFinite(fms) && fms >= ts) durationSec = Math.round(((fms - ts) / 1000) * 100) / 100;
    }
    const summary = String(outputPreview.split(/\r?\n/)[0] || title).slice(0, 600);
    const entities = extractEntitiesFromRun({ title, summary, outputPreview });

    stmts.upsertRun.run(
      `job:${job.id}`,
      seriesId,
      "agy-job",
      autonomous ? 1 : 0,
      title,
      String(job.status || "done"),
      startedAt,
      finishedAt,
      ts,
      dayKey,
      durationSec,
      null,
      null,
      null,
      String(job.id),
      sessionId,
      model,
      summary,
      outputPreview,
      null,
      null,
      JSON.stringify(entities),
      "agy-queue"
    );
    return true;
  }

  function ingestAgySession(sess) {
    if (!sess || !sess.id) return false;
    const rawSource = String(sess.source || (sess.hidden ? "agy-hidden" : "pocket-cloud-ui")).trim();
    const seriesId = normalizeSeriesId(rawSource);
    const autonomous = isAutonomousSource(rawSource, false);
    const existingAgent = store && typeof store.getAgent === "function" ? store.getAgent(seriesId) : null;
    const seriesName = (existingAgent && existingAgent.name) || titleCase(seriesId);

    const messages = Array.isArray(sess.messages) ? sess.messages : [];
    const lastAssistant = [...messages].reverse().find((m) => m && m.role === "assistant" && m.text);
    const firstUser = messages.find((m) => m && m.role === "user" && m.text);
    const title = String(sess.title || (firstUser && firstUser.text) || seriesName).replace(/\s+/g, " ").trim().slice(0, 140);
    const outputPreview = String((lastAssistant && lastAssistant.text) || sess.summary || "").slice(0, 2000);
    const model = sess.model ? String(sess.model) : null;

    const bySess = stmts.findBySessionId.get(String(sess.id));
    if (bySess) {
      mergeIntoExisting(bySess, { sessionId: String(sess.id), model, title, outputPreview });
      return true;
    }

    ensureSeriesRow(seriesId, seriesName, autonomous);
    const startedAt = sess.createdAt || sess.updatedAt || new Date().toISOString();
    const finishedAt = sess.updatedAt || null;
    const ts = parseTimestampMs(startedAt);
    const dayKey = toDayKey(ts);
    const summary = String((outputPreview.split(/\r?\n/)[0]) || title).slice(0, 600);
    const entities = extractEntitiesFromRun({ title, summary, outputPreview });

    stmts.upsertRun.run(
      `sess:${sess.id}`,
      seriesId,
      autonomous ? "agy-session" : "chat-session",
      autonomous ? 1 : 0,
      title,
      "done",
      startedAt,
      finishedAt,
      ts,
      dayKey,
      null,
      null,
      null,
      null,
      null,
      String(sess.id),
      model,
      summary,
      outputPreview,
      null,
      null,
      JSON.stringify(entities),
      "agy-session"
    );
    return true;
  }

  function rebuildLinks() {
    if (closed) return { edges: 0, days: 0, entities: 0 };
    return runInTransaction(() => {
      db.exec("DELETE FROM temporal_edges;");
      db.exec("DELETE FROM days;");
      db.exec("DELETE FROM entities;");

      const rows = stmts.allRunsAsc.all().map(hydrateRun);
      const dayAgg = new Map();
      const seriesAgg = new Map();
      const entityAgg = new Map();
      const runsBySeries = new Map();
      const runsByEntity = new Map();
      const runsByChainedTopic = new Map();

      let edgeCount = 0;
      const emitEdge = (edgeType, fromId, toId, fromTs, toTs, weight, reason, meta) => {
        if (!fromId || !toId || fromId === toId) return;
        const spanSec =
          Number.isFinite(fromTs) && Number.isFinite(toTs)
            ? Math.round((Math.abs(fromTs - toTs) / 1000) * 100) / 100
            : null;
        stmts.insertEdge.run(
          makeEdgeId(edgeType, fromId, toId),
          fromId,
          toId,
          edgeType,
          Number.isFinite(fromTs) ? fromTs : null,
          Number.isFinite(toTs) ? toTs : null,
          spanSec,
          weight,
          String(reason || edgeType).slice(0, 240),
          safeJsonStringify(meta)
        );
        edgeCount += 1;
      };

      for (const r of rows) {
        // Day aggregation
        let d = dayAgg.get(r.dayKey);
        if (!d) {
          d = { dayKey: r.dayKey, weekKey: toWeekKey(r.ts), firstTs: r.ts, lastTs: r.ts, runCount: 0 };
          dayAgg.set(r.dayKey, d);
        }
        d.runCount += 1;
        if (r.ts < d.firstTs) d.firstTs = r.ts;
        if (r.ts > d.lastTs) d.lastTs = r.ts;

        // Series stats
        let s = seriesAgg.get(r.seriesId);
        if (!s) {
          s = { runCount: 0, firstTs: r.ts, lastTs: r.ts };
          seriesAgg.set(r.seriesId, s);
        }
        s.runCount += 1;
        if (r.ts < s.firstTs) s.firstTs = r.ts;
        if (r.ts > s.lastTs) s.lastTs = r.ts;

        if (!runsBySeries.has(r.seriesId)) runsBySeries.set(r.seriesId, []);
        runsBySeries.get(r.seriesId).push(r);

        if (r.chainedTopic) {
          if (!runsByChainedTopic.has(r.chainedTopic)) runsByChainedTopic.set(r.chainedTopic, []);
          runsByChainedTopic.get(r.chainedTopic).push(r);
        }

        emitEdge("OCCURRED_ON", r.id, `day:${r.dayKey}`, r.ts, r.ts, 0.5, `Occurred on ${r.dayKey}`, { dayKey: r.dayKey });

        const ents = Array.isArray(r.entities) ? r.entities : [];
        for (const e of ents) {
          if (!e || !e.id) continue;
          let ea = entityAgg.get(e.id);
          if (!ea) {
            ea = { id: e.id, kind: e.kind || "topic", label: e.label || e.id, count: 0, firstTs: r.ts, lastTs: r.ts };
            entityAgg.set(e.id, ea);
          }
          ea.count += 1;
          if (r.ts < ea.firstTs) ea.firstTs = r.ts;
          if (r.ts > ea.lastTs) ea.lastTs = r.ts;

          if (!runsByEntity.has(e.id)) runsByEntity.set(e.id, []);
          runsByEntity.get(e.id).push(r);

          emitEdge("TOUCHES_ENTITY", r.id, e.id, r.ts, r.ts, 0.7, `Mentions ${e.label}`, { entityKind: e.kind });
        }
      }

      // Insert days & NEXT_DAY spine
      const sortedDays = Array.from(dayAgg.values()).sort((a, b) => a.dayKey.localeCompare(b.dayKey));
      for (let i = 0; i < sortedDays.length; i++) {
        const d = sortedDays[i];
        stmts.insertDay.run(d.dayKey, d.weekKey, d.firstTs, d.lastTs, d.runCount);
        if (i + 1 < sortedDays.length) {
          const next = sortedDays[i + 1];
          emitEdge(
            "NEXT_DAY",
            `day:${d.dayKey}`,
            `day:${next.dayKey}`,
            d.firstTs,
            next.firstTs,
            1.0,
            `${d.dayKey} → ${next.dayKey}`,
            { fromDay: d.dayKey, toDay: next.dayKey }
          );
        }
      }

      // Update series stats
      for (const [sid, sa] of seriesAgg.entries()) {
        stmts.updateSeriesStats.run(sa.runCount, sa.firstTs, sa.lastTs, sid);
      }

      // Insert entities
      for (const ea of entityAgg.values()) {
        stmts.insertEntity.run(ea.id, ea.kind, ea.label, ea.count, ea.firstTs, ea.lastTs);
      }

      // Self-across-time: FOLLOWS_SELF, MEMORY_CARRIES, REPEATS_PATTERN
      for (const [seriesId, list] of runsBySeries.entries()) {
        let lastMemRun = null;
        const lastByEntity = new Map();

        for (let i = 0; i < list.length; i++) {
          const curr = list[i];
          if (i > 0) {
            const prev = list[i - 1];
            const metricDeltas = computeMetricDeltas(prev.metrics, curr.metrics);
            const memDiff = (curr.memory || prev.memory) ? diffMemoryKeys(prev.memory, curr.memory) : null;
            emitEdge(
              "FOLLOWS_SELF",
              curr.id,
              prev.id,
              curr.ts,
              prev.ts,
              1.0,
              `Follows previous ${seriesId} run`,
              {
                seriesId,
                metricDeltas,
                memoryChangedKeys: memDiff ? memDiff.changedKeys : [],
                newMemoryKeys: memDiff ? memDiff.newKeys : [],
              }
            );
          }

          const hasMem = curr.memory && typeof curr.memory === "object" && Object.keys(curr.memory).length > 0;
          if (hasMem) {
            if (lastMemRun && lastMemRun.id !== curr.id) {
              const diff = diffMemoryKeys(lastMemRun.memory, curr.memory);
              emitEdge(
                "MEMORY_CARRIES",
                curr.id,
                lastMemRun.id,
                curr.ts,
                lastMemRun.ts,
                1.2,
                `Carries memory (${diff.carriedKeys.length} shared, ${diff.newKeys.length} new)`,
                diff
              );
            }
            lastMemRun = curr;
          }

          // Aggregate REPEATS_PATTERN per (curr, prior) pair when same entity recurs on another day or >= 6h later
          const repeatByPrior = new Map();
          for (const e of curr.entities || []) {
            const prior = lastByEntity.get(e.id);
            if (prior && prior.id !== curr.id) {
              const spanHours = Math.round(((curr.ts - prior.ts) / 3600000) * 10) / 10;
              if (prior.dayKey !== curr.dayKey || spanHours >= 6) {
                let bucket = repeatByPrior.get(prior.id);
                if (!bucket) {
                  bucket = { prior, entities: [], spanHours };
                  repeatByPrior.set(prior.id, bucket);
                }
                bucket.entities.push({ id: e.id, label: e.label, kind: e.kind });
              }
            }
            lastByEntity.set(e.id, curr);
          }

          const topRepeats = Array.from(repeatByPrior.values())
            .sort((a, b) => b.entities.length - a.entities.length)
            .slice(0, 3);
          for (const rep of topRepeats) {
            const labels = rep.entities.map((e) => e.label).slice(0, 3).join(", ");
            emitEdge(
              "REPEATS_PATTERN",
              curr.id,
              rep.prior.id,
              curr.ts,
              rep.prior.ts,
              Math.min(2.0, 0.8 + rep.entities.length * 0.2),
              `Revisits ${labels} after ${rep.spanHours}h`,
              {
                entityId: rep.entities[0].id,
                entityLabel: rep.entities[0].label,
                entities: rep.entities,
                spanHours: rep.spanHours,
              }
            );
          }
        }
      }

      // Causal multi-agent handoffs: CHAINED_FROM
      for (const curr of rows) {
        if (!curr.triggerTopic) continue;
        const candidates = runsByChainedTopic.get(curr.triggerTopic);
        if (!candidates || !candidates.length) continue;

        let best = null;
        let bestLagMs = Infinity;
        for (const src of candidates) {
          if (src.id === curr.id || src.seriesId === curr.seriesId) continue;
          const srcEndTs = src.finishedAt ? (Date.parse(src.finishedAt) || src.ts) : src.ts;
          const lagMs = curr.ts - srcEndTs;
          const startLagMs = curr.ts - src.ts;
          const effectiveLag = lagMs >= -5000 ? lagMs : startLagMs;
          if (effectiveLag >= -5000 && effectiveLag <= 600000) {
            const absLag = Math.max(0, effectiveLag);
            if (absLag < bestLagMs) {
              bestLagMs = absLag;
              best = src;
            }
          }
        }
        if (best) {
          const lagSec = Math.round((bestLagMs / 1000) * 10) / 10;
          emitEdge(
            "CHAINED_FROM",
            curr.id,
            best.id,
            curr.ts,
            best.ts,
            1.5,
            `Chained via ${curr.triggerTopic} (${lagSec}s lag)`,
            { topic: curr.triggerTopic, lagSec, fromSeries: best.seriesId, toSeries: curr.seriesId }
          );
        }
      }

      // Cross-series time echoes: CROSS_TIME_ECHO (aggregated per (curr, prior), top 3 per run)
      const echoPairsByCurr = new Map(); // currId -> Map<priorId, { prior, entities: [] }>
      for (const [entityId, list] of runsByEntity.entries()) {
        const distinctSeries = new Set(list.map((r) => r.seriesId));
        if (distinctSeries.size < 2) continue;
        const entInfo = entityAgg.get(entityId);
        // Track latest run per series as we walk forward
        const lastBySeries = new Map();
        for (const curr of list) {
          let bestPrior = null;
          for (const [sid, prior] of lastBySeries.entries()) {
            if (sid === curr.seriesId) continue;
            if (!bestPrior || prior.ts > bestPrior.ts) bestPrior = prior;
          }
          if (bestPrior && curr.ts >= bestPrior.ts) {
            let pMap = echoPairsByCurr.get(curr.id);
            if (!pMap) {
              pMap = new Map();
              echoPairsByCurr.set(curr.id, pMap);
            }
            let bucket = pMap.get(bestPrior.id);
            if (!bucket) {
              bucket = { prior: bestPrior, entities: [] };
              pMap.set(bestPrior.id, bucket);
            }
            if (!bucket.entities.some((x) => x.id === entityId)) {
              bucket.entities.push({
                id: entityId,
                kind: entInfo ? entInfo.kind : "topic",
                label: entInfo ? entInfo.label : entityId,
              });
            }
          }
          lastBySeries.set(curr.seriesId, curr);
        }
      }

      for (const [currId, pMap] of echoPairsByCurr.entries()) {
        const currRow = rows.find((r) => r.id === currId);
        if (!currRow) continue;
        const ranked = Array.from(pMap.values())
          .sort((a, b) => {
            if (b.entities.length !== a.entities.length) return b.entities.length - a.entities.length;
            return b.prior.ts - a.prior.ts;
          })
          .slice(0, 3);
        for (const item of ranked) {
          const spanHours = Math.round(((currRow.ts - item.prior.ts) / 3600000) * 10) / 10;
          const labels = item.entities.map((e) => e.label).slice(0, 3).join(", ");
          emitEdge(
            "CROSS_TIME_ECHO",
            currRow.id,
            item.prior.id,
            currRow.ts,
            item.prior.ts,
            Math.min(2.0, 0.7 + item.entities.length * 0.25),
            `Shares ${labels} with ${item.prior.seriesId} (${spanHours}h ago)`,
            {
              entities: item.entities,
              spanHours,
              fromSeries: currRow.seriesId,
              toSeries: item.prior.seriesId,
            }
          );
        }
      }

      return { edges: edgeCount, days: sortedDays.length, entities: entityAgg.size };
    });
  }

  function ingestAgentRun(run, { skipRebuild = false } = {}) {
    if (closed || !run) return false;
    const ok = upsertAgentRunInternal(run);
    if (ok && !skipRebuild) rebuildLinks();
    return ok;
  }

  function syncAll() {
    if (closed) return { ok: false, error: "closed" };
    let ingestedRuns = 0;
    let ingestedJobs = 0;
    let ingestedSessions = 0;

    runInTransaction(() => {
      if (store && typeof store.listRuns === "function") {
        const runs = store.listRuns({ limit: 500 });
        // Chronological order helps merge candidates deterministically
        runs.sort((a, b) => parseTimestampMs(a.startedAt) - parseTimestampMs(b.startedAt));
        for (const r of runs) {
          if (upsertAgentRunInternal(r)) ingestedRuns += 1;
        }
      }
      if (queuePath) {
        const jobs = readJsonFileArray(queuePath, ["queue", "jobs", "items"]);
        jobs.sort((a, b) => parseTimestampMs(a.startedAt || a.createdAt) - parseTimestampMs(b.startedAt || b.createdAt));
        for (const j of jobs) {
          if (ingestAgyQueueJob(j)) ingestedJobs += 1;
        }
      }
      if (sessionsPath) {
        const sessions = readJsonFileArray(sessionsPath, ["sessions", "items"]);
        sessions.sort((a, b) => parseTimestampMs(a.createdAt || a.updatedAt) - parseTimestampMs(b.createdAt || b.updatedAt));
        for (const s of sessions) {
          if (ingestAgySession(s)) ingestedSessions += 1;
        }
      }
    });

    const linkRes = rebuildLinks();
    return {
      ok: true,
      ingested: { runs: ingestedRuns, jobs: ingestedJobs, sessions: ingestedSessions },
      rebuilt: linkRes,
      stats: getStats(),
    };
  }

  function getStats() {
    if (closed) return { totalRuns: 0, autonomousRuns: 0, days: 0, series: 0, entities: 0, manualLinks: 0, edgeCounts: {} };
    const totalRuns = db.prepare("SELECT COUNT(*) AS c FROM runs").get().c;
    const autonomousRuns = db.prepare("SELECT COUNT(*) AS c FROM runs WHERE autonomous = 1").get().c;
    const days = db.prepare("SELECT COUNT(*) AS c FROM days").get().c;
    const seriesCount = db.prepare("SELECT COUNT(*) AS c FROM series").get().c;
    const entities = db.prepare("SELECT COUNT(*) AS c FROM entities").get().c;
    const manualLinks = db.prepare("SELECT COUNT(*) AS c FROM manual_links").get().c;
    const edgeRows = db.prepare("SELECT edge_type, COUNT(*) AS c FROM temporal_edges GROUP BY edge_type").all();
    const edgeCounts = {};
    for (const row of edgeRows) edgeCounts[row.edge_type] = row.c;
    const range = db.prepare("SELECT MIN(day_key) AS minDay, MAX(day_key) AS maxDay FROM days").get();
    return {
      dbPath,
      totalRuns,
      autonomousRuns,
      days,
      series: seriesCount,
      entities,
      manualLinks,
      edgeCounts,
      minDay: range ? range.minDay : null,
      maxDay: range ? range.maxDay : null,
    };
  }

  function getGraph({
    windowDays = 30,
    scope = "autonomous",
    series = "",
    entity = "",
    q = "",
    limit = 220,
  } = {}) {
    const win = Number(windowDays);
    const lim = Math.max(10, Math.min(500, Number(limit) || 220));
    const cutoff = Number.isFinite(win) && win > 0 ? Date.now() - win * 86400000 : 0;
    const cleanScope = scope === "all" ? "all" : "autonomous";
    const cleanSeries = String(series || "").trim();
    const cleanEntity = String(entity || "").trim();
    const cleanQ = String(q || "").trim().toLowerCase();

    let runs = stmts.allRunsAsc.all().map(hydrateRun);
    if (cleanScope === "autonomous") runs = runs.filter((r) => r.autonomous);
    if (cutoff > 0) runs = runs.filter((r) => r.ts >= cutoff);
    if (cleanSeries && cleanSeries !== "all") runs = runs.filter((r) => r.seriesId === cleanSeries);
    if (cleanEntity) {
      runs = runs.filter((r) => Array.isArray(r.entities) && r.entities.some((e) => e.id === cleanEntity));
    }
    if (cleanQ) {
      runs = runs.filter((r) => {
        const hay = [
          r.id,
          r.seriesId,
          r.title,
          r.summary,
          r.triggerTopic,
          r.chainedTopic,
          ...(r.entities || []).map((e) => `${e.id} ${e.label}`),
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(cleanQ);
      });
    }

    const totalMatched = runs.length;
    if (runs.length > lim) {
      runs = runs.slice(-lim);
    }

    const visibleIds = new Set(runs.map((r) => r.id));
    const visibleSeriesIds = new Set(runs.map((r) => r.seriesId));
    const visibleDayKeys = new Set(runs.map((r) => r.dayKey));

    const allSeries = stmts.allSeries.all().map((s) => ({
      id: s.id,
      name: s.name,
      category: s.category,
      autonomous: Boolean(s.autonomous),
      color: s.color,
      runCount: s.run_count,
      firstTs: s.first_ts,
      lastTs: s.last_ts,
    }));
    const seriesOut = allSeries.filter((s) => visibleSeriesIds.has(s.id) || (cleanScope === "all" ? true : s.autonomous));

    const allDays = stmts.allDaysAsc.all().map((d) => ({
      dayKey: d.day_key,
      weekKey: d.week_key,
      firstTs: d.first_ts,
      lastTs: d.last_ts,
      runCount: d.run_count,
    }));
    const daysOut = allDays.filter((d) => visibleDayKeys.has(d.dayKey));

    const allEntities = stmts.allEntities.all().map((e) => ({
      id: e.id,
      kind: e.kind,
      label: e.label,
      mentionCount: e.mention_count,
      firstTs: e.first_ts,
      lastTs: e.last_ts,
    }));

    const entCountsInView = new Map();
    for (const r of runs) {
      for (const e of r.entities || []) {
        let entry = entCountsInView.get(e.id);
        if (!entry) {
          entry = { id: e.id, kind: e.kind, label: e.label, viewCount: 0, seriesSet: new Set() };
          entCountsInView.set(e.id, entry);
        }
        entry.viewCount += 1;
        entry.seriesSet.add(r.seriesId);
      }
    }
    const entityById = new Map(allEntities.map((e) => [e.id, e]));
    const entitiesOut = Array.from(entCountsInView.values())
      .map((ec) => {
        const base = entityById.get(ec.id);
        return {
          id: ec.id,
          kind: ec.kind,
          label: ec.label,
          viewCount: ec.viewCount,
          seriesCount: ec.seriesSet.size,
          mentionCount: base ? base.mentionCount : ec.viewCount,
          firstTs: base ? base.firstTs : null,
          lastTs: base ? base.lastTs : null,
        };
      })
      .sort((a, b) => (b.seriesCount - a.seriesCount) || (b.viewCount - a.viewCount) || a.id.localeCompare(b.id));

    const KEEP_TYPES = new Set([
      "FOLLOWS_SELF",
      "MEMORY_CARRIES",
      "REPEATS_PATTERN",
      "CHAINED_FROM",
      "CROSS_TIME_ECHO",
      "NEXT_DAY",
    ]);
    const stubNodeIds = new Set();
    const edges = [];
    for (const row of stmts.allEdges.all()) {
      if (!KEEP_TYPES.has(row.edge_type)) continue;
      if (row.edge_type === "NEXT_DAY") {
        const fd = row.from_id.replace(/^day:/, "");
        const td = row.to_id.replace(/^day:/, "");
        if (visibleDayKeys.has(fd) && visibleDayKeys.has(td)) edges.push(hydrateEdge(row));
        continue;
      }
      const fromVis = visibleIds.has(row.from_id);
      const toVis = visibleIds.has(row.to_id);
      if (fromVis && toVis) {
        edges.push(hydrateEdge(row));
      } else if (
        (row.edge_type === "CHAINED_FROM" || row.edge_type === "CROSS_TIME_ECHO" || row.edge_type === "REPEATS_PATTERN") &&
        (fromVis || toVis)
      ) {
        edges.push(hydrateEdge(row));
        if (!fromVis) stubNodeIds.add(row.from_id);
        if (!toVis) stubNodeIds.add(row.to_id);
      }
    }

    const manualLinks = [];
    for (const row of stmts.allManualLinks.all()) {
      const fromVis = visibleIds.has(row.from_id) || entCountsInView.has(row.from_id);
      const toVis = visibleIds.has(row.to_id) || entCountsInView.has(row.to_id);
      if (fromVis || toVis || !cleanSeries) {
        manualLinks.push(hydrateManualLink(row));
        if (!visibleIds.has(row.from_id) && !row.from_id.includes(":")) stubNodeIds.add(row.from_id);
        if (!visibleIds.has(row.to_id) && !row.to_id.includes(":")) stubNodeIds.add(row.to_id);
      }
    }

    const stubs = [];
    for (const sid of stubNodeIds) {
      const rr = stmts.getRunById.get(sid);
      if (rr) {
        const hr = hydrateRun(rr);
        stubs.push({ id: hr.id, seriesId: hr.seriesId, title: hr.title, dayKey: hr.dayKey, ts: hr.ts, status: hr.status });
      }
    }

    const recurringPatterns = entitiesOut.filter((e) => e.seriesCount >= 2 || e.viewCount >= 2).slice(0, 12);

    return {
      ok: true,
      stats: getStats(),
      filters: { windowDays: Number.isFinite(win) ? win : 30, scope: cleanScope, series: cleanSeries, entity: cleanEntity, q: cleanQ, limit: lim },
      totalMatched,
      days: daysOut,
      series: seriesOut,
      runs,
      stubs,
      entities: entitiesOut.slice(0, 60),
      edges,
      manualLinks,
      recurringPatterns,
    };
  }

  function resolvePeerSummary(id) {
    const r = stmts.getRunById.get(id);
    if (r) {
      return { id: r.id, kind: "run", seriesId: r.series_id, title: r.title, dayKey: r.day_key, ts: r.ts, status: r.status };
    }
    const e = stmts.getEntityById.get(id);
    if (e) {
      return { id: e.id, kind: "entity", entityKind: e.kind, label: e.label, mentionCount: e.mention_count };
    }
    if (String(id).startsWith("day:")) {
      return { id, kind: "day", label: id.slice(4) };
    }
    return { id, kind: "unknown", label: id };
  }

  function getNodeDetail(id) {
    const cleanId = String(id || "").trim();
    const runRow = stmts.getRunById.get(cleanId);
    if (!runRow) {
      const entRow = stmts.getEntityById.get(cleanId);
      if (entRow) return { ok: true, kind: "entity", ...getEntityTimeline(cleanId) };
      return null;
    }

    const node = hydrateRun(runRow);
    const seriesRow = stmts.getSeriesById.get(node.seriesId);

    const relRows = db.prepare(`SELECT * FROM temporal_edges WHERE from_id = ? OR to_id = ?`).all(cleanId, cleanId);
    const incoming = [];
    const outgoing = [];
    const threadIds = new Set([cleanId]);
    let prevSelf = null;
    let nextSelf = null;

    for (const row of relRows) {
      const edge = hydrateEdge(row);
      const isOut = edge.fromId === cleanId;
      const peerId = isOut ? edge.toId : edge.fromId;
      const peer = resolvePeerSummary(peerId);
      const enriched = { ...edge, peer };
      if (isOut) outgoing.push(enriched);
      else incoming.push(enriched);

      if (edge.edgeType === "FOLLOWS_SELF" && isOut) prevSelf = { ...peer, edge };
      if (edge.edgeType === "FOLLOWS_SELF" && !isOut) nextSelf = { ...peer, edge };
      if (peer.kind === "run") threadIds.add(peer.id);
    }

    // 2nd hop across time for run-to-run threads
    const firstHopRuns = Array.from(threadIds).filter((tid) => tid !== cleanId).slice(0, 20);
    for (const hopId of firstHopRuns) {
      const hRows = db
        .prepare(`SELECT from_id, to_id FROM temporal_edges WHERE (from_id = ? OR to_id = ?) AND edge_type IN ('FOLLOWS_SELF','CHAINED_FROM','REPEATS_PATTERN','CROSS_TIME_ECHO','MEMORY_CARRIES') LIMIT 20`)
        .all(hopId, hopId);
      for (const hr of hRows) {
        if (hr.from_id && !hr.from_id.includes(":")) threadIds.add(hr.from_id);
        if (hr.to_id && !hr.to_id.includes(":")) threadIds.add(hr.to_id);
      }
    }

    const manualRows = db.prepare(`SELECT * FROM manual_links WHERE from_id = ? OR to_id = ? ORDER BY created_at DESC`).all(cleanId, cleanId);
    const manualLinks = manualRows.map((row) => {
      const ml = hydrateManualLink(row);
      const isOut = ml.fromId === cleanId;
      const peer = resolvePeerSummary(isOut ? ml.toId : ml.fromId);
      if (peer.kind === "run") threadIds.add(peer.id);
      return { ...ml, direction: isOut ? "out" : "in", peer };
    });

    return {
      ok: true,
      kind: "run",
      node,
      series: seriesRow
        ? { id: seriesRow.id, name: seriesRow.name, category: seriesRow.category, color: seriesRow.color, autonomous: Boolean(seriesRow.autonomous) }
        : null,
      prevSelf,
      nextSelf,
      incoming,
      outgoing,
      manualLinks,
      timeThreadIds: Array.from(threadIds),
    };
  }

  function getEntityTimeline(entityId) {
    const cleanId = String(entityId || "").trim();
    const entRow = stmts.getEntityById.get(cleanId);
    if (!entRow) return null;
    const runs = stmts.allRunsAsc
      .all()
      .map(hydrateRun)
      .filter((r) => Array.isArray(r.entities) && r.entities.some((e) => e.id === cleanId));
    const seriesCounts = {};
    for (const r of runs) {
      seriesCounts[r.seriesId] = (seriesCounts[r.seriesId] || 0) + 1;
    }
    return {
      ok: true,
      entity: {
        id: entRow.id,
        kind: entRow.kind,
        label: entRow.label,
        mentionCount: entRow.mention_count,
        firstTs: entRow.first_ts,
        lastTs: entRow.last_ts,
      },
      runs,
      seriesCounts,
    };
  }

  function nodeExists(id) {
    if (!id) return false;
    return Boolean(stmts.getRunById.get(id) || stmts.getEntityById.get(id));
  }

  function addManualLink({ fromId, toId, linkType = "RELATES_TO", note = "", createdBy = "operator" } = {}) {
    const cleanFrom = String(fromId || "").trim();
    const cleanTo = String(toId || "").trim();
    const cleanType = String(linkType || "RELATES_TO").trim().toUpperCase();
    if (!cleanFrom || !cleanTo) {
      throw Object.assign(new Error("fromId and toId are required"), { statusCode: 400 });
    }
    if (cleanFrom === cleanTo) {
      throw Object.assign(new Error("Cannot link a node to itself"), { statusCode: 400 });
    }
    if (!VALID_MANUAL_LINK_TYPES.includes(cleanType)) {
      throw Object.assign(new Error(`Invalid linkType '${cleanType}'`), { statusCode: 400 });
    }
    if (!nodeExists(cleanFrom)) {
      throw Object.assign(new Error(`Source node '${cleanFrom}' not found`), { statusCode: 404 });
    }
    if (!nodeExists(cleanTo)) {
      throw Object.assign(new Error(`Target node '${cleanTo}' not found`), { statusCode: 404 });
    }
    const id = `ml_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const createdAt = new Date().toISOString();
    stmts.insertManualLink.run(
      id,
      cleanFrom,
      cleanTo,
      cleanType,
      String(note || "").trim().slice(0, 500),
      String(createdBy || "operator").trim().slice(0, 64),
      createdAt
    );
    return hydrateManualLink(stmts.getManualLink.get(id));
  }

  function deleteManualLink(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return false;
    const existing = stmts.getManualLink.get(cleanId);
    if (!existing) return false;
    stmts.deleteManualLink.run(cleanId);
    return true;
  }

  function exportForKnowledgeGraph({ limit = 120 } = {}) {
    const lim = Math.max(10, Math.min(300, Number(limit) || 120));
    const graph = getGraph({ windowDays: 0, scope: "autonomous", limit: lim });
    return {
      ok: true,
      exportedAt: new Date().toISOString(),
      stats: graph.stats,
      days: graph.days,
      series: graph.series,
      runs: graph.runs,
      edges: graph.edges,
      manualLinks: graph.manualLinks,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    try { db.close(); } catch {}
  }

  return {
    dbPath,
    VALID_MANUAL_LINK_TYPES,
    extractEntitiesFromRun,
    ingestAgentRun,
    syncAll,
    rebuildLinks,
    getStats,
    getGraph,
    getNodeDetail,
    getEntityTimeline,
    addManualLink,
    deleteManualLink,
    exportForKnowledgeGraph,
    close,
  };
}

module.exports = {
  VALID_MANUAL_LINK_TYPES,
  extractEntitiesFromRun,
  createChronoGraph,
};
