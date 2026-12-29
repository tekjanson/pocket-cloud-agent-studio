"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_FOLDER_NAME = "Pocket Cloud — Shared AI Context";
const PRIMARY_LINKER_SHEET_ID = "15qiuKwxUlVXap2zdursSpn8tIShl84vbB0eAFXFAL0w";
const TIMER_UNIT = "pocket-cloud-context-sync.timer";
const SERVICE_UNIT = "pocket-cloud-context-sync.service";
const EXPECTED_SHEET_KEYS = Object.freeze(["hub", "index", "inbox"]);
const EXPECTED_DOC_KEYS = Object.freeze(["doc00", "doc01", "doc02", "doc03", "doc04", "doc05"]);
const MAX_DOC_BYTES = 30 * 1024;
const DEFAULT_STALE_HOURS = 3;

const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
const SHEETS_BASE_URL = "https://sheets.googleapis.com/v4/spreadsheets";

const FORBIDDEN_PRIVATE_TITLES = Object.freeze([
  DEFAULT_FOLDER_NAME,
  "00 — README: Gemini Self-Configuration Guide",
  "Pocket Cloud — AI Context Hub",
  "Pocket Cloud — Projects & Architecture Index",
  "Pocket Cloud — Brainstorm Inbox",
]);

const PRIVATE_CONTEXT_NODE_IDS = new Set([
  "waymark_sheet:pocket_cloud_ai_context_hub",
  "waymark_sheet:pocket_cloud_projects_architecture_index",
  "waymark_sheet:pocket_cloud_brainstorm_inbox",
]);

const PRIMARY_LINKER_NODE_ID = "waymark_sheet:waymark_community";

function resolveRepoDir({ repoDir, homeDir }) {
  const explicit = repoDir || process.env.POCKET_CLOUD_REPO_DIR;
  if (explicit) {
    const candidate = path.resolve(explicit);
    if (fs.existsSync(path.join(candidate, "scripts", "clusterctl"))) return candidate;
    return candidate;
  }
  const relativeRoot = path.resolve(__dirname, "..", "..", "..");
  if (fs.existsSync(path.join(relativeRoot, "scripts", "clusterctl"))) return relativeRoot;
  const fallbackRoot = path.join(homeDir, "Documents", "Code", "android-server-cluster-setup");
  if (fs.existsSync(path.join(fallbackRoot, "scripts", "clusterctl"))) return fallbackRoot;
  return null;
}

function defaultRunCmd(bin, args = [], opts = {}) {
  const env = { ...process.env, ...(opts.env || {}) };
  if (!env.XDG_RUNTIME_DIR && typeof process.getuid === "function") {
    env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  }
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd || undefined,
        env,
        timeout: Math.max(1000, Number(opts.timeoutMs || 30000) || 30000),
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (err.code !== undefined ? err.code : 1) : 0,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          error: err ? err.message : null,
        });
      }
    );
  });
}

function parseSystemdProps(raw) {
  const out = {};
  for (const line of String(raw || "").split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function extractJsonObject(text) {
  const src = String(text || "").trim();
  if (!src) return null;
  try {
    const parsed = JSON.parse(src);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    // Fall back to extracting the outer JSON object (ignores Node ExperimentalWarning lines)
  }
  const start = src.indexOf("{");
  const end = src.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(src.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function inspectLogTail(logPath) {
  const info = {
    exists: false,
    logTailOk: true,
    lastLogDoneAt: null,
    lastErrorLine: null,
  };
  if (!logPath || !fs.existsSync(logPath)) return info;
  info.exists = true;
  try {
    const raw = fs.readFileSync(logPath, "utf8");
    const lines = raw.split(/\r?\n/).slice(-250);
    let lastStartIdx = -1;
    let lastDoneIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes("gemini-context-sync: start")) {
        lastStartIdx = i;
      }
      const doneMatch = line.match(/^\[([^\]]+)\]\s+gemini-context-sync:\s+done/);
      if (doneMatch) {
        lastDoneIdx = i;
        info.lastLogDoneAt = doneMatch[1];
      }
    }
    if (lastStartIdx >= 0 && lastDoneIdx < lastStartIdx) {
      const tail = lines.slice(lastStartIdx);
      const errLine = tail.find((l) => /\b(error|failed|exception|fatal|traceback)\b/i.test(l));
      if (errLine) {
        info.logTailOk = false;
        info.lastErrorLine = errLine.slice(0, 240);
      }
    } else if (lastStartIdx >= 0) {
      const tail = lines.slice(lastStartIdx, lastDoneIdx + 1);
      const errLine = tail.find((l) => /"ok"\s*:\s*false|\b(fatal|traceback)\b/i.test(l));
      if (errLine) {
        info.logTailOk = false;
        info.lastErrorLine = errLine.slice(0, 240);
      }
    }
  } catch {
    // Non-fatal
  }
  return info;
}

async function getOAuthAccessToken(oauthTokenPath, fetchFn) {
  if (!oauthTokenPath || !fs.existsSync(oauthTokenPath)) {
    throw new Error("Waymark OAuth token file not found");
  }
  const tok = JSON.parse(fs.readFileSync(oauthTokenPath, "utf8"));
  if (!tok || typeof tok !== "object") {
    throw new Error("Waymark OAuth token file is invalid JSON");
  }
  const now = Date.now();
  if (tok.access_token && Number(tok.expiry_date) > now + 60 * 1000) {
    return tok.access_token;
  }
  if (!tok.refresh_token || !tok.client_id || !tok.client_secret) {
    if (tok.access_token) return tok.access_token;
    throw new Error("Waymark OAuth token missing refresh credentials");
  }
  const body = new URLSearchParams({
    client_id: String(tok.client_id),
    client_secret: String(tok.client_secret),
    refresh_token: String(tok.refresh_token),
    grant_type: "refresh_token",
  }).toString();
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Waymark OAuth refresh failed (HTTP ${res.status})`);
  }
  const updated = {
    ...tok,
    access_token: data.access_token,
    expiry_date: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    updated_via: "agent-studio-context-sync-health",
    updated_at: new Date().toISOString(),
  };
  const tmp = `${oauthTokenPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(updated, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, oauthTokenPath);
  try {
    fs.chmodSync(oauthTokenPath, 0o600);
  } catch {}
  return updated.access_token;
}

async function googleGetJson(url, token, fetchFn) {
  const res = await fetchFn(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`Google API HTTP ${res.status}: ${url}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function collectNodeList(graph) {
  if (!graph || !graph.nodes) return [];
  if (Array.isArray(graph.nodes)) return graph.nodes;
  if (typeof graph.nodes === "object") return Object.values(graph.nodes);
  return [];
}

function collectEdgeList(graph) {
  if (!graph || !graph.edges) return [];
  if (Array.isArray(graph.edges)) return graph.edges;
  if (typeof graph.edges === "object") return Object.values(graph.edges);
  return [];
}

async function checkContextSyncHealth(opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const resolvedRepoDir = resolveRepoDir({ repoDir: opts.repoDir, homeDir });
  const statePath = opts.statePath || path.join(homeDir, ".cluster", "gemini-context-sync.json");
  const oauthTokenPath = opts.oauthTokenPath || path.join(homeDir, ".config", "gcloud", "waymark-oauth-token.json");
  const logPath = opts.logPath || path.join(homeDir, ".cluster", "logs", "gemini-context-sync.log");
  const graphPath = opts.graphPath !== undefined
    ? opts.graphPath
    : (resolvedRepoDir ? path.join(resolvedRepoDir, ".cluster", "knowledge-graph.json") : null);
  const verifyDrive = Boolean(opts.verifyDrive);
  const runPreview = Boolean(opts.runPreview);
  const disableNetwork = Boolean(opts.disableNetwork);
  const staleHours = Number.isFinite(Number(opts.staleHours)) && Number(opts.staleHours) > 0
    ? Number(opts.staleHours)
    : DEFAULT_STALE_HOURS;
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const runCmd = typeof opts.runCmd === "function" ? opts.runCmd : defaultRunCmd;
  const fetchFn = typeof opts.fetchFn === "function" ? opts.fetchFn : globalThis.fetch;

  const issues = [];
  const pushIssue = (severity, code, message) => {
    issues.push({ severity, code, message });
  };

  // 1. Systemd timer & service check
  const logInfo = inspectLogTail(logPath);
  const timer = {
    unit: TIMER_UNIT,
    serviceUnit: SERVICE_UNIT,
    enabled: false,
    active: false,
    activeState: "unknown",
    subState: "unknown",
    unitFileState: "unknown",
    lastTrigger: null,
    nextElapse: null,
    serviceResult: null,
    serviceExitStatus: null,
    logTailOk: logInfo.logTailOk,
    lastLogDoneAt: logInfo.lastLogDoneAt,
    lastErrorLine: logInfo.lastErrorLine,
  };

  try {
    const tRes = await runCmd(
      "systemctl",
      ["--user", "show", TIMER_UNIT, "-p", "ActiveState,SubState,UnitFileState,LastTriggerUSec,NextElapseUSecRealtime", "--no-pager"],
      { timeoutMs: 10000 }
    );
    const tProps = parseSystemdProps(tRes.stdout);
    if (tProps.ActiveState) timer.activeState = tProps.ActiveState;
    if (tProps.SubState) timer.subState = tProps.SubState;
    if (tProps.UnitFileState) timer.unitFileState = tProps.UnitFileState;
    if (tProps.LastTriggerUSec) timer.lastTrigger = tProps.LastTriggerUSec;
    if (tProps.NextElapseUSecRealtime) timer.nextElapse = tProps.NextElapseUSecRealtime;
    timer.enabled = timer.unitFileState === "enabled";
    timer.active = timer.activeState === "active";

    const sRes = await runCmd(
      "systemctl",
      ["--user", "show", SERVICE_UNIT, "-p", "ActiveState,SubState,Result,ExecMainStatus,ActiveExitTimestamp", "--no-pager"],
      { timeoutMs: 10000 }
    );
    const sProps = parseSystemdProps(sRes.stdout);
    if (sProps.Result) timer.serviceResult = sProps.Result;
    if (sProps.ExecMainStatus !== undefined && sProps.ExecMainStatus !== "") {
      timer.serviceExitStatus = sProps.ExecMainStatus;
    }
  } catch (err) {
    pushIssue("error", "timer_check_failed", `Failed to inspect ${TIMER_UNIT}: ${err && err.message ? err.message : String(err)}`);
  }

  if (!timer.enabled) {
    pushIssue("error", "timer_disabled", `${TIMER_UNIT} is not enabled (UnitFileState=${timer.unitFileState})`);
  }
  if (!timer.active) {
    pushIssue("error", "timer_inactive", `${TIMER_UNIT} is not active (ActiveState=${timer.activeState})`);
  }
  if (timer.serviceResult && timer.serviceResult !== "success") {
    pushIssue("error", "service_failed", `${SERVICE_UNIT} last Result=${timer.serviceResult}`);
  } else if (timer.serviceExitStatus !== null && timer.serviceExitStatus !== "" && timer.serviceExitStatus !== "0") {
    pushIssue("error", "service_failed", `${SERVICE_UNIT} exited with status ${timer.serviceExitStatus}`);
  }
  if (!timer.logTailOk && timer.lastErrorLine) {
    pushIssue("warn", "sync_log_error", `Recent sync log reported error: ${timer.lastErrorLine}`);
  }

  // 2. Sync status & artifact verification
  let statusObj = null;
  let statusCliOk = false;
  const clusterctlPath = resolvedRepoDir ? path.join(resolvedRepoDir, "scripts", "clusterctl") : null;
  if (clusterctlPath && fs.existsSync(clusterctlPath)) {
    const stRes = await runCmd(clusterctlPath, ["graph", "context-sync", "status"], {
      cwd: resolvedRepoDir,
      timeoutMs: 30000,
    });
    const parsed = stRes.ok ? extractJsonObject(stRes.stdout) : null;
    if (parsed && parsed.ok !== false) {
      statusObj = parsed;
      statusCliOk = true;
    }
  }
  if (!statusObj) {
    const fallbackState = readJsonSafe(statePath);
    if (fallbackState) {
      statusObj = {
        ok: true,
        tokenPresent: fs.existsSync(oauthTokenPath),
        oauthTokenPath,
        statePath,
        folderId: fallbackState.folderId || null,
        folderName: fallbackState.folderName || null,
        folderUrl: fallbackState.folderUrl || null,
        syncedAt: fallbackState.syncedAt || null,
        gitHead: fallbackState.gitHead || null,
        sheets: fallbackState.sheets || {},
        docs: fallbackState.docs || {},
      };
    }
  }

  const syncedAt = statusObj && statusObj.syncedAt ? String(statusObj.syncedAt) : null;
  const syncedMs = syncedAt ? Date.parse(syncedAt) : NaN;
  const ageHours = Number.isFinite(syncedMs) ? Math.round(((nowMs - syncedMs) / 3600000) * 100) / 100 : null;
  const status = {
    ok: Boolean(statusObj),
    statusCliOk,
    tokenPresent: Boolean(statusObj && statusObj.tokenPresent),
    folderId: (statusObj && statusObj.folderId) || null,
    folderName: (statusObj && statusObj.folderName) || null,
    folderUrl: (statusObj && statusObj.folderUrl) || null,
    syncedAt,
    ageHours,
    gitHead: (statusObj && statusObj.gitHead) || null,
    staleHours,
    isStale: !Number.isFinite(syncedMs) || ageHours > staleHours,
  };

  if (!status.ok) {
    pushIssue("error", "status_unavailable", "Could not load Waymark-to-Drive context sync status");
  }
  if (!status.tokenPresent) {
    pushIssue("error", "oauth_token_missing", `Waymark OAuth token missing at ${oauthTokenPath}`);
  }
  if (!status.folderId || status.folderName !== DEFAULT_FOLDER_NAME) {
    pushIssue(
      "error",
      "folder_state_invalid",
      `Expected private Drive folder "${DEFAULT_FOLDER_NAME}" with valid folderId, got "${status.folderName || ""}" (${status.folderId || "none"})`
    );
  }
  if (status.ok && status.isStale) {
    pushIssue(
      ageHours !== null && ageHours > staleHours * 2 ? "error" : "warn",
      "sync_stale",
      syncedAt
        ? `Last context sync is ${ageHours}h old (threshold ${staleHours}h)`
        : "Context sync state is missing syncedAt timestamp"
    );
  }

  const stateSheets = (statusObj && statusObj.sheets && typeof statusObj.sheets === "object") ? statusObj.sheets : {};
  const stateDocs = (statusObj && statusObj.docs && typeof statusObj.docs === "object") ? statusObj.docs : {};
  const missingSheets = [];
  const sheetsMissingHash = [];
  let sheetsCount = 0;
  for (const key of EXPECTED_SHEET_KEYS) {
    const entry = stateSheets[key];
    if (entry && entry.sheetId) {
      sheetsCount += 1;
      if ((key === "hub" || key === "index") && !entry.sha256) {
        sheetsMissingHash.push(key);
      }
    } else {
      missingSheets.push(key);
    }
  }
  const missingDocs = [];
  const oversizedDocs = [];
  const docsMissingHash = [];
  let docsCount = 0;
  for (const key of EXPECTED_DOC_KEYS) {
    const entry = stateDocs[key];
    if (entry && entry.fileId) {
      docsCount += 1;
      if (!entry.sha256) docsMissingHash.push(key);
      const bytes = Number(entry.bytes || 0);
      if (!(bytes > 0 && bytes <= MAX_DOC_BYTES)) {
        oversizedDocs.push({ key, bytes });
      }
    } else {
      missingDocs.push(key);
    }
  }

  const artifacts = {
    sheetsCount,
    expectedSheets: EXPECTED_SHEET_KEYS.length,
    missingSheets,
    sheetsMissingHash,
    docsCount,
    expectedDocs: EXPECTED_DOC_KEYS.length,
    missingDocs,
    docsMissingHash,
    oversizedDocs,
    totalFiles: sheetsCount + docsCount,
  };

  if (missingSheets.length > 0) {
    pushIssue("error", "missing_sheets", `Missing Waymark sheet state entries: ${missingSheets.join(", ")}`);
  }
  if (sheetsMissingHash.length > 0) {
    pushIssue("warn", "missing_sheet_hash", `Sheets missing sha256 hash: ${sheetsMissingHash.join(", ")}`);
  }
  if (missingDocs.length > 0) {
    pushIssue("error", "missing_docs", `Missing Google Doc state entries: ${missingDocs.join(", ")}`);
  }
  if (docsMissingHash.length > 0) {
    pushIssue("warn", "missing_doc_hash", `Docs missing sha256 hash: ${docsMissingHash.join(", ")}`);
  }
  if (oversizedDocs.length > 0) {
    pushIssue(
      "error",
      "doc_size_exceeded",
      `Google Docs outside 1..${MAX_DOC_BYTES} byte limit: ${oversizedDocs.map((d) => `${d.key}=${d.bytes}B`).join(", ")}`
    );
  }

  // 3. Deterministic preview & idempotency check
  const driftedKeys = [];
  const preview = {
    checked: false,
    ok: null,
    idempotent: null,
    folderName: null,
    docsCount: 0,
    sheetsCount: 0,
    oversizedDocs: [],
    driftedKeys,
    redactions: 0,
    stats: null,
    error: null,
  };

  if (runPreview) {
    preview.checked = true;
    if (!clusterctlPath || !fs.existsSync(clusterctlPath)) {
      preview.ok = false;
      preview.idempotent = false;
      preview.error = "clusterctl binary not found";
      pushIssue("error", "preview_failed", "Cannot run context-sync dry-run preview: clusterctl not found");
    } else {
      const pvRes = await runCmd(clusterctlPath, ["graph", "context-sync", "run", "--dry-run"], {
        cwd: resolvedRepoDir,
        timeoutMs: 45000,
      });
      const pv = pvRes.ok ? extractJsonObject(pvRes.stdout) : null;
      if (!pv || pv.ok !== true) {
        preview.ok = false;
        preview.idempotent = false;
        preview.error = pvRes.error || pvRes.stderr.slice(0, 240) || "Invalid dry-run JSON output";
        pushIssue("error", "preview_failed", `context-sync preview failed: ${preview.error}`);
      } else {
        const pvDocs = Array.isArray(pv.docs) ? pv.docs : [];
        const pvSheets = Array.isArray(pv.sheets) ? pv.sheets : [];
        preview.ok = true;
        preview.folderName = pv.folderName || null;
        preview.docsCount = pvDocs.length;
        preview.sheetsCount = pvSheets.length;
        preview.redactions = Number(pv.redactions || 0) || 0;
        preview.stats = pv.stats || null;

        if (pv.folderName !== DEFAULT_FOLDER_NAME) {
          pushIssue("error", "preview_folder_mismatch", `Preview folderName mismatch: "${pv.folderName || ""}"`);
        }
        if (pvDocs.length !== EXPECTED_DOC_KEYS.length || pvSheets.length !== EXPECTED_SHEET_KEYS.length) {
          pushIssue(
            "error",
            "preview_count_mismatch",
            `Preview expected ${EXPECTED_DOC_KEYS.length} docs & ${EXPECTED_SHEET_KEYS.length} sheets, got ${pvDocs.length} & ${pvSheets.length}`
          );
        }

        for (const doc of pvDocs) {
          const bytes = Number(doc && doc.bytes ? doc.bytes : 0);
          if (!(bytes > 0 && bytes <= MAX_DOC_BYTES)) {
            preview.oversizedDocs.push({ key: doc && doc.key, bytes });
          }
          const savedHash = stateDocs[doc.key] && stateDocs[doc.key].sha256;
          if (!savedHash || doc.sha256 !== savedHash) {
            driftedKeys.push(doc.key);
          }
        }
        for (const sheet of pvSheets) {
          // Brainstorm Inbox is never overwritten after initial seed, so skip hash comparison for inbox.
          if (sheet && (sheet.key === "hub" || sheet.key === "index")) {
            const savedHash = stateSheets[sheet.key] && stateSheets[sheet.key].sha256;
            if (!savedHash || sheet.sha256 !== savedHash) {
              driftedKeys.push(sheet.key);
            }
          }
        }
        preview.idempotent = driftedKeys.length === 0;
        if (preview.oversizedDocs.length > 0) {
          pushIssue(
            "error",
            "preview_doc_oversized",
            `Preview docs outside 1..${MAX_DOC_BYTES}B limit: ${preview.oversizedDocs.map((d) => `${d.key}=${d.bytes}B`).join(", ")}`
          );
        }
        if (driftedKeys.length > 0) {
          pushIssue("warn", "sync_drift", `Compiled preview hashes differ from synced state for: ${driftedKeys.join(", ")}`);
        }
      }
    }
  }

  // 4. Live Google Drive verification
  const drive = {
    checked: false,
    ok: null,
    folderActive: false,
    activeSheetsCount: 0,
    activeDocsCount: 0,
    activeFileCount: 0,
    missingOrTrashed: [],
    wrongParent: [],
    error: null,
  };

  let accessToken = null;
  if (verifyDrive && !disableNetwork) {
    drive.checked = true;
    try {
      accessToken = await getOAuthAccessToken(oauthTokenPath, fetchFn);
    } catch (err) {
      drive.ok = false;
      drive.error = err && err.message ? err.message : String(err);
      pushIssue("error", "drive_auth_failed", `Google OAuth failed for Drive check: ${drive.error}`);
    }

    if (accessToken && status.folderId) {
      try {
        const folderMeta = await googleGetJson(
          `${DRIVE_FILES_URL}/${encodeURIComponent(status.folderId)}?fields=id,name,mimeType,trashed,parents,webViewLink`,
          accessToken,
          fetchFn
        );
        if (
          folderMeta &&
          folderMeta.id &&
          !folderMeta.trashed &&
          folderMeta.mimeType === "application/vnd.google-apps.folder" &&
          folderMeta.name === DEFAULT_FOLDER_NAME
        ) {
          drive.folderActive = true;
        } else {
          drive.missingOrTrashed.push({ kind: "folder", key: "folder", id: status.folderId });
          pushIssue(
            "error",
            "drive_folder_invalid",
            `Private Drive folder invalid or trashed (${status.folderId})`
          );
        }
      } catch (err) {
        drive.missingOrTrashed.push({ kind: "folder", key: "folder", id: status.folderId, error: err.message });
        pushIssue("error", "drive_folder_invalid", `Failed to fetch Drive folder ${status.folderId}: ${err.message}`);
      }

      const verifyChild = async (kind, key, fileId, expectedMime) => {
        if (!fileId) {
          drive.missingOrTrashed.push({ kind, key, id: null });
          return;
        }
        try {
          const meta = await googleGetJson(
            `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?fields=id,name,mimeType,trashed,parents,webViewLink`,
            accessToken,
            fetchFn
          );
          if (!meta || !meta.id || meta.trashed || meta.mimeType !== expectedMime) {
            drive.missingOrTrashed.push({ kind, key, id: fileId, mimeType: meta && meta.mimeType, trashed: Boolean(meta && meta.trashed) });
            return;
          }
          const parents = Array.isArray(meta.parents) ? meta.parents : [];
          if (!parents.includes(status.folderId)) {
            drive.wrongParent.push({ kind, key, id: fileId, parents });
          }
          if (kind === "sheet") drive.activeSheetsCount += 1;
          else drive.activeDocsCount += 1;
        } catch (err) {
          drive.missingOrTrashed.push({ kind, key, id: fileId, error: err.message });
        }
      };

      for (const key of EXPECTED_SHEET_KEYS) {
        const sid = stateSheets[key] && stateSheets[key].sheetId;
        await verifyChild("sheet", key, sid, "application/vnd.google-apps.spreadsheet");
      }
      for (const key of EXPECTED_DOC_KEYS) {
        const fid = stateDocs[key] && stateDocs[key].fileId;
        await verifyChild("doc", key, fid, "application/vnd.google-apps.document");
      }

      drive.activeFileCount = drive.activeSheetsCount + drive.activeDocsCount;
      drive.ok = drive.folderActive && drive.missingOrTrashed.length === 0 && drive.wrongParent.length === 0;
      if (drive.missingOrTrashed.some((m) => m.kind !== "folder")) {
        const bad = drive.missingOrTrashed.filter((m) => m.kind !== "folder").map((m) => `${m.kind}:${m.key}`).join(", ");
        pushIssue("error", "drive_files_missing", `Drive files missing, trashed, or wrong MIME type: ${bad}`);
      }
      if (drive.wrongParent.length > 0) {
        const bad = drive.wrongParent.map((m) => `${m.kind}:${m.key}`).join(", ");
        pushIssue("error", "drive_wrong_parent", `Drive files not inside private folder ${status.folderId}: ${bad}`);
      }
    } else if (accessToken && !status.folderId) {
      drive.ok = false;
      drive.error = "Missing folderId in sync state";
    }
  }

  // 5. Privacy invariant & 6. Brainstorm Inbox read-back / anti-echo
  const forbiddenIds = Array.from(
    new Set(
      [
        status.folderId,
        ...EXPECTED_SHEET_KEYS.map((k) => stateSheets[k] && stateSheets[k].sheetId),
        ...EXPECTED_DOC_KEYS.map((k) => stateDocs[k] && stateDocs[k].fileId),
      ]
        .filter(Boolean)
        .map(String)
    )
  );
  const forbiddenIdSet = new Set(forbiddenIds);

  const privacy = {
    ok: true,
    checkedGraph: false,
    checkedCommunitySheet: false,
    violations: [],
  };

  if (forbiddenIdSet.has(PRIMARY_LINKER_SHEET_ID)) {
    privacy.violations.push("Private context sync state collides with PRIMARY_LINKER_SHEET_ID (waymark_community)");
  }

  const graph = graphPath ? readJsonSafe(graphPath) : null;
  const nodes = collectNodeList(graph);
  const edges = collectEdgeList(graph);
  const nodeById = new Map();
  for (const n of nodes) {
    if (n && n.id) nodeById.set(n.id, n);
  }

  const inbox = {
    checkedGraph: false,
    inboxInGraph: null,
    echoedDocIds: [],
    antiEchoOk: null,
    readbackOk: null,
  };

  if (graph) {
    privacy.checkedGraph = true;
    const communityNodeIds = new Set([PRIMARY_LINKER_NODE_ID]);
    for (const n of nodes) {
      if (n && n.attrs && n.attrs.sheetId === PRIMARY_LINKER_SHEET_ID) {
        communityNodeIds.add(n.id);
      }
    }
    for (const edge of edges) {
      if (!edge) continue;
      const from = edge.from || edge.source;
      const to = edge.to || edge.target;
      let otherId = null;
      if (communityNodeIds.has(from)) otherId = to;
      else if (communityNodeIds.has(to)) otherId = from;
      if (!otherId) continue;

      if (PRIVATE_CONTEXT_NODE_IDS.has(otherId)) {
        privacy.violations.push(`Graph links waymark_community to private node ${otherId}`);
        continue;
      }
      const otherNode = nodeById.get(otherId);
      if (otherNode) {
        const sid = otherNode.attrs && (otherNode.attrs.sheetId || otherNode.attrs.fileId || otherNode.attrs.driveId);
        if (sid && forbiddenIdSet.has(String(sid))) {
          privacy.violations.push(`Graph links waymark_community to private Drive/Waymark ID ${sid} (${otherId})`);
        }
      }
    }

    // Brainstorm Inbox read-back & anti-echo
    inbox.checkedGraph = true;
    const inboxSheetId = stateSheets.inbox && stateSheets.inbox.sheetId ? String(stateSheets.inbox.sheetId) : null;
    inbox.inboxInGraph = nodes.some((n) => {
      if (!n || n.type !== "waymark_sheet") return false;
      if (n.id === "waymark_sheet:pocket_cloud_brainstorm_inbox") return true;
      return Boolean(inboxSheetId && n.attrs && String(n.attrs.sheetId) === inboxSheetId);
    });

    const docIdSet = new Set(
      EXPECTED_DOC_KEYS.map((k) => stateDocs[k] && stateDocs[k].fileId).filter(Boolean).map(String)
    );
    const echoed = new Set();
    for (const n of nodes) {
      if (!n || (n.type !== "drive_doc" && n.type !== "discourse_doc")) continue;
      const attrs = n.attrs || {};
      const candidates = [
        attrs.fileId,
        attrs.driveId,
        attrs.externalId,
        n.id,
        ...(Array.isArray(n.aliases) ? n.aliases : []),
      ].filter(Boolean).map(String);
      for (const id of docIdSet) {
        if (candidates.some((c) => c === id || c.includes(id))) {
          echoed.add(id);
        }
      }
    }
    inbox.echoedDocIds = Array.from(echoed);
    inbox.antiEchoOk = inbox.echoedDocIds.length === 0;
    inbox.readbackOk = Boolean(inbox.inboxInGraph && inbox.antiEchoOk);

    if (!inbox.inboxInGraph) {
      pushIssue("warn", "inbox_readback_missing", "Brainstorm Inbox waymark_sheet node not found in Knowledge Graph");
    }
    if (!inbox.antiEchoOk) {
      pushIssue("warn", "anti_echo_violation", `Generated Context Docs echoed into Knowledge Graph: ${inbox.echoedDocIds.join(", ")}`);
    }
  }

  if (verifyDrive && !disableNetwork && accessToken) {
    try {
      const sheetVals = await googleGetJson(
        `${SHEETS_BASE_URL}/${encodeURIComponent(PRIMARY_LINKER_SHEET_ID)}/values/A1:ZZ200`,
        accessToken,
        fetchFn
      );
      privacy.checkedCommunitySheet = true;
      const rows = Array.isArray(sheetVals && sheetVals.values) ? sheetVals.values : [];
      const allCells = [];
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        for (const cell of row) {
          if (cell !== undefined && cell !== null) allCells.push(String(cell));
        }
      }
      const joinedLower = allCells.join("\n").toLowerCase();
      for (const fid of forbiddenIds) {
        if (joinedLower.includes(fid.toLowerCase())) {
          privacy.violations.push(`waymark_community contains forbidden private ID ${fid}`);
        }
      }
      for (const title of FORBIDDEN_PRIVATE_TITLES) {
        if (joinedLower.includes(title.toLowerCase())) {
          privacy.violations.push(`waymark_community contains forbidden private title "${title}"`);
        }
      }
    } catch (err) {
      pushIssue("warn", "community_sheet_check_failed", `Could not read waymark_community for live privacy scan: ${err.message}`);
    }
  }

  privacy.ok = privacy.violations.length === 0;
  if (!privacy.ok) {
    for (const v of privacy.violations) {
      pushIssue("critical", "privacy_violation", v);
    }
  }

  const healthy = issues.length === 0 && privacy.ok;
  const statusLevel = !privacy.ok ? "critical" : healthy ? "healthy" : "degraded";

  return {
    ok: true,
    healthy,
    statusLevel,
    checkedAt: new Date(nowMs).toISOString(),
    repoDir: resolvedRepoDir,
    timer,
    status,
    artifacts,
    preview,
    drive,
    privacy,
    inbox,
    driftedKeys,
    issues,
  };
}

module.exports = {
  checkContextSyncHealth,
  DEFAULT_FOLDER_NAME,
  PRIMARY_LINKER_SHEET_ID,
  TIMER_UNIT,
  SERVICE_UNIT,
  EXPECTED_SHEET_KEYS,
  EXPECTED_DOC_KEYS,
  MAX_DOC_BYTES,
};
