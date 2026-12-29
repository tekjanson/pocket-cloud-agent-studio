"use strict";

const crypto = require("crypto");
const { getByPath, matchesCron, computeNextRun } = require("./template-engine");

function sha256Short(val) {
  const str = typeof val === "string" ? val : JSON.stringify(val ?? "");
  return crypto.createHash("sha256").update(str, "utf8").digest("hex").slice(0, 16);
}

function createTriggerEngine({
  store,
  emitToBus,
  fetchFn = globalThis.fetch,
  resolveClusterToken = () => "",
  tickIntervalMs = 15000,
  onTriggerUpdate = null,
} = {}) {
  let timer = null;
  let ticking = false;
  const lastCronMinuteByTrigger = new Map();

  function notify(trigger) {
    if (typeof onTriggerUpdate === "function" && trigger) {
      try {
        onTriggerUpdate(trigger);
      } catch {}
    }
  }

  function emitTriggerEvent(trigger, payload, summary = "") {
    const topic = trigger.mqttTopic || `pocketcloud/v1/triggers/${trigger.id}`;
    const env = emitToBus(topic, {
      triggerId: trigger.id,
      triggerName: trigger.name,
      triggerKind: trigger.kind,
      summary: summary || `Trigger fired: ${trigger.name}`,
      data: payload && typeof payload === "object" ? payload : { value: payload },
      _hopCount: 0,
    });
    return env;
  }

  async function executeHttpPoll(trigger, { isManual = false, nowMs = Date.now() } = {}) {
    const cfg = trigger.config || {};
    const url = String(cfg.url || "").trim();
    if (!url) throw new Error("http-poll trigger missing config.url");

    const method = String(cfg.method || "GET").toUpperCase();
    const headers = { ...(cfg.headers && typeof cfg.headers === "object" ? cfg.headers : {}) };
    if (cfg.useClusterToken) {
      const tok = resolveClusterToken();
      if (tok && !headers["X-Cluster-Token"]) headers["X-Cluster-Token"] = tok;
    }
    const fetchOpts = {
      method,
      headers,
      signal: AbortSignal.timeout(Math.max(1000, Number(cfg.timeoutMs || 15000) || 15000)),
    };
    if (method !== "GET" && method !== "HEAD" && cfg.body !== undefined) {
      if (!headers["Content-Type"] && !headers["content-type"]) {
        headers["Content-Type"] = "application/json";
      }
      fetchOpts.body = typeof cfg.body === "string" ? cfg.body : JSON.stringify(cfg.body);
    }

    const res = await fetchFn(url, fetchOpts);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { rawText: text };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} polling ${url}`);
    }

    const emitMode = String(cfg.emitMode || "on-new-items").toLowerCase();
    const emitted = [];
    let nextSeen = Array.isArray(trigger.seenKeys) ? trigger.seenKeys.slice() : [];
    let nextFingerprint = trigger.lastFingerprint || null;

    if (emitMode === "always" || isManual && emitMode === "on-change" && !data) {
      emitted.push(emitTriggerEvent(trigger, data, `${trigger.name}: poll snapshot`));
    } else if (emitMode === "on-change") {
      const target = cfg.fingerprintPath ? getByPath(data, cfg.fingerprintPath) : data;
      const fp = sha256Short(target);
      if (isManual || fp !== trigger.lastFingerprint) {
        nextFingerprint = fp;
        emitted.push(emitTriggerEvent(trigger, { fingerprint: fp, payload: data }, `${trigger.name}: value changed (${fp})`));
      }
    } else {
      // on-new-items
      const rawItems = cfg.itemsPath
        ? getByPath(data, cfg.itemsPath)
        : Array.isArray(data)
          ? data
          : (Array.isArray(data && data.items) ? data.items : []);
      const items = Array.isArray(rawItems) ? rawItems : [];
      const keyPath = String(cfg.itemKeyPath || "id").trim();
      const maxEmit = Math.max(1, Math.min(50, Number(cfg.maxEmitPerPoll || 10) || 10));
      const seenSet = new Set(nextSeen);
      const fresh = [];
      for (const item of items) {
        const rawKey = getByPath(item, keyPath);
        const key = rawKey !== undefined && rawKey !== null && rawKey !== "" ? String(rawKey) : sha256Short(item);
        if (seenSet.has(key) && !isManual) continue;
        fresh.push({ key, item });
      }
      if (fresh.length) {
        const toEmit = fresh.slice(0, maxEmit);
        for (const f of toEmit) {
          if (!seenSet.has(f.key)) {
            seenSet.add(f.key);
            nextSeen.push(f.key);
          }
        }
        nextSeen = nextSeen.slice(-store.MAX_SEEN_KEYS);
        if (cfg.batchMode) {
          emitted.push(
            emitTriggerEvent(
              trigger,
              { count: toEmit.length, items: toEmit.map((f) => f.item) },
              `${trigger.name}: ${toEmit.length} new item(s)`
            )
          );
        } else {
          for (const f of toEmit) {
            const payload = f.item && typeof f.item === "object" ? { ...f.item, _itemKey: f.key } : { value: f.item, _itemKey: f.key };
            emitted.push(emitTriggerEvent(trigger, payload, `${trigger.name}: new item ${f.key}`));
          }
        }
      }
    }

    const updated = store.patchTrigger(trigger.id, {
      seenKeys: nextSeen,
      lastFingerprint: nextFingerprint,
      lastFiredAt: emitted.length ? new Date(nowMs).toISOString() : trigger.lastFiredAt,
      nextRunAt: computeNextRun(cfg, nowMs),
      fireCount: (trigger.fireCount || 0) + emitted.length,
      lastError: null,
    });
    notify(updated);
    return { ok: true, firedCount: emitted.length, events: emitted };
  }

  async function runTrigger(trigger, { nowMs = Date.now(), isManual = false, overrideData = null } = {}) {
    if (!trigger) return { ok: false, error: "Trigger not found", firedCount: 0, events: [] };
    if (trigger.kind === "http-poll" && overrideData === null) {
      try {
        return await executeHttpPoll(trigger, { isManual, nowMs });
      } catch (err) {
        const updated = store.patchTrigger(trigger.id, {
          lastError: err && err.message ? err.message : String(err),
          nextRunAt: computeNextRun(trigger.config || {}, nowMs),
        });
        notify(updated);
        return { ok: false, error: err && err.message ? err.message : String(err), firedCount: 0, events: [] };
      }
    }

    const payload = overrideData !== null
      ? overrideData
      : (trigger.config && trigger.config.payload && typeof trigger.config.payload === "object"
          ? { ...trigger.config.payload, firedAt: new Date(nowMs).toISOString(), manual: isManual }
          : { firedAt: new Date(nowMs).toISOString(), manual: isManual });
    const env = emitTriggerEvent(trigger, payload, `${trigger.name}${isManual ? " (manual)" : ""}`);
    const nextRunAt = trigger.kind === "schedule" ? computeNextRun(trigger.config || {}, nowMs) : trigger.nextRunAt;
    const updated = store.patchTrigger(trigger.id, {
      lastFiredAt: new Date(nowMs).toISOString(),
      nextRunAt,
      fireCount: (trigger.fireCount || 0) + 1,
      lastError: null,
    });
    notify(updated);
    return { ok: true, firedCount: 1, events: [env] };
  }

  async function tick(nowMs = Date.now()) {
    if (ticking) return { skipped: true, reason: "already_ticking" };
    if (store.getGlobalPaused()) return { skipped: true, reason: "global_paused" };
    ticking = true;
    const results = [];
    try {
      const nowDate = new Date(nowMs);
      const minBucket = `${nowDate.getUTCFullYear()}-${nowDate.getUTCMonth()}-${nowDate.getUTCDate()}-${nowDate.getUTCHours()}-${nowDate.getUTCMinutes()}`;
      const triggers = store.listTriggers();
      for (const trg of triggers) {
        if (!trg.enabled || trg.kind === "webhook") continue;
        const cfg = trg.config || {};
        const cron = String(cfg.cron || "").trim();
        let shouldFire = false;
        if (trg.kind === "schedule" && cron && cron.split(/\s+/).length === 5) {
          if (matchesCron(cron, nowDate) && lastCronMinuteByTrigger.get(trg.id) !== minBucket) {
            lastCronMinuteByTrigger.set(trg.id, minBucket);
            shouldFire = true;
          }
        } else {
          const intervalSec = Math.max(5, Number(cfg.intervalSec || 3600) || 3600);
          if (!trg.nextRunAt) {
            if (trg.kind === "http-poll" || cfg.fireOnStart) {
              shouldFire = true;
            } else {
              const initialized = store.patchTrigger(trg.id, { nextRunAt: computeNextRun(cfg, nowMs) });
              notify(initialized);
            }
          } else {
            const nextMs = Date.parse(trg.nextRunAt);
            if (!Number.isFinite(nextMs) || nowMs >= nextMs) {
              shouldFire = true;
            }
          }
          if (!shouldFire && trg.lastFiredAt) {
            const elapsedSec = (nowMs - Date.parse(trg.lastFiredAt)) / 1000;
            if (elapsedSec >= intervalSec && !trg.nextRunAt) shouldFire = true;
          }
        }
        if (shouldFire) {
          const res = await runTrigger(trg, { nowMs, isManual: false });
          results.push({ triggerId: trg.id, ...res });
        }
      }
    } finally {
      ticking = false;
    }
    return { ok: true, results };
  }

  function handleWebhook(hookId, payload = {}, meta = {}) {
    const cleanHook = String(hookId || "").trim();
    if (!cleanHook) return { ok: false, statusCode: 400, error: "Missing hookId" };
    const triggers = store.listTriggers();
    const trigger = triggers.find(
      (t) => t.kind === "webhook" && (t.id === cleanHook || (t.config && t.config.hookId === cleanHook))
    );
    if (!trigger) {
      return { ok: false, statusCode: 404, error: `Webhook trigger '${cleanHook}' not found` };
    }
    if (!trigger.enabled) {
      return { ok: false, statusCode: 409, error: `Webhook trigger '${cleanHook}' is disabled` };
    }
    if (store.getGlobalPaused()) {
      return { ok: false, statusCode: 423, error: "Agent Studio is globally paused" };
    }
    const secret = trigger.config && trigger.config.secret ? String(trigger.config.secret) : "";
    if (secret) {
      const provided = String(meta.secret || (payload && payload.secret) || "").trim();
      if (provided !== secret) {
        return { ok: false, statusCode: 401, error: "Invalid webhook secret" };
      }
    }
    const topic = trigger.mqttTopic || `pocketcloud/v1/hooks/${cleanHook}`;
    const env = emitToBus(topic, {
      triggerId: trigger.id,
      triggerName: trigger.name,
      triggerKind: "webhook",
      summary: `Webhook ${cleanHook} received`,
      data: payload && typeof payload === "object" ? payload : { value: payload },
      _hopCount: 0,
    });
    const updated = store.patchTrigger(trigger.id, {
      lastFiredAt: new Date().toISOString(),
      fireCount: (trigger.fireCount || 0) + 1,
      lastError: null,
    });
    notify(updated);
    return { ok: true, statusCode: 202, triggerId: trigger.id, topic, event: env };
  }

  async function fireTrigger(triggerId, overrideData = null) {
    const trigger = store.getTrigger(triggerId);
    if (!trigger) return { ok: false, notFound: true, error: `Trigger '${triggerId}' not found`, firedCount: 0, events: [] };
    return runTrigger(trigger, { nowMs: Date.now(), isManual: true, overrideData });
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch(() => {});
    }, Math.max(2000, tickIntervalMs));
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    tick,
    fireTrigger,
    handleWebhook,
  };
}

module.exports = {
  createTriggerEngine,
};
