import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Supabase (free Postgres) cloud store for Marigold.
 * Local JSONL remains the source of truth on disk; cloud sync is a
 * best-effort mirror that never blocks solving and never throws.
 * Configure with SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY in .env
 * (service_role key: local .env only, never commit, never frontend).
 * Without a key everything still works and status says not_configured.
 */

const SECRET_KEY = /(token|password|passwd|secret|api[_-]?key|authorization|service[_-]?role|anon[_-]?key|private[_-]?key)/i;

export function redactDeep(value) {
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : redactDeep(v);
    return out;
  }
  if (typeof value === 'string') {
    return value
      .replace(/bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, '[redacted]')
      .replace(/\b(?:ghp|github_pat|sk|sbp|xox[baprs])[-_][A-Za-z0-9-_]{8,}\b/g, '[redacted]')
      .replace(/(token|password|passwd|secret|api[_-]?key|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
      .replace(/(?:[A-Za-z]:\\Users\\|\/home\/|\/Users\/)[^\\/\s]+/g, '[home]');
  }
  return value;
}

export function cloudConfig(env = process.env) {
  const enabled = String(env.MARIGOLD_CLOUD_SYNC ?? 'on').toLowerCase() !== 'off';
  let url = String(env.SUPABASE_URL || '').trim();
  while (url.endsWith('/')) url = url.slice(0, -1);
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anonKey = String(env.SUPABASE_ANON_KEY || '').trim();
  const key = serviceKey || anonKey;
  return { enabled, url, key, keyType: serviceKey ? 'service_role' : anonKey ? 'anon' : null, configured: Boolean(enabled && url && key) };
}

const hashId = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function severityOf(event = {}) {
  const decision = event.decision || event.task?.decision;
  if (decision === 'extreme_human_approval' || event.event === 'task_blocked') return 'extreme';
  if (decision === 'propose_in_pr' || event.event === 'task_proposed') return 'complex';
  if (decision === 'safe_auto_fix' || event.event === 'task_completed') return 'simple';
  return event.task?.severity || event.severity || null;
}

export function eventRow(event = {}) {
  const payload = redactDeep(event);
  return {
    id: String(event.id || event.eventId || hashId(payload)),
    run_id: event.runId || event.run_id || null,
    ts: event.timestamp || event.ts || new Date().toISOString(),
    type: event.event || event.type || 'event',
    agent: event.agent || null,
    status: event.status || null,
    command: event.command || event.task?.command || null,
    severity: severityOf(event),
    payload
  };
}

export function runRow(result = {}) {
  const payload = redactDeep(result);
  return {
    id: String(result.runId || result.id || hashId(payload)),
    started_at: result.startedAt || null,
    finished_at: result.finishedAt || null,
    status: result.status || null,
    mode: result.mode || null,
    repository_path: result.repositoryPath || null,
    counts: redactDeep(result.counts || result.summary || {}),
    pull_request: redactDeep(result.pullRequest || null),
    ai_status: redactDeep(result.aiStatus || (result.ai_status ? { ai_status: result.ai_status } : null)),
    payload
  };
}

export function taskRows(result = {}) {
  const runId = result.runId || result.id || null;
  const groups = [
    ['completed', result.completed], ['planned', result.planned],
    ['proposed', result.proposed], ['blocked', result.blocked], ['queued', result.queue],
    ['triaged', result.results?.triager?.tasks]
  ];
  const rows = [];
  for (const [outcome, tasks] of groups) {
    for (const task of Array.isArray(tasks) ? tasks : []) {
      const t = typeof task === 'string' ? { command: task } : task;
      const command = t.command || t.from || t.title || null;
      if (!command) continue;
      const payload = redactDeep(t);
      rows.push({
        id: hashId({ runId, command, outcome, decision: t.decision || null }),
        run_id: runId, command,
        status: outcome, decision: t.decision || null,
        severity: severityOf({ decision: t.decision, event: outcome === 'blocked' ? 'task_blocked' : outcome === 'proposed' ? 'task_proposed' : outcome === 'completed' ? 'task_completed' : null, task: t }),
        payload
      });
    }
  }
  return rows;
}

export function reportRow(result = {}) {
  if (!result.markdown && !result.spokenSummary) return null;
  return {
    id: hashId({ runId: result.runId || null, markdown: result.markdown || '', spoken: result.spokenSummary || '' }),
    run_id: result.runId || result.id || null,
    status: result.status || null,
    spoken_summary: result.spokenSummary || null,
    markdown: result.markdown || null,
    pull_request: redactDeep(result.pullRequest || null),
    payload: redactDeep({ counts: result.counts || result.summary || null, aiStatus: result.aiStatus || null, aiThoughts: result.aiThoughts || [], scoutExtras: result.scoutExtras || null })
  };
}

export class CloudDb {
  constructor(options = {}) {
    if (!options.env && typeof process.loadEnvFile === 'function') {
      try { process.loadEnvFile(options.envFile || '.env'); } catch { /* no .env yet: not_configured, local only */ }
    }
    this.config = cloudConfig(options.env || process.env);
    this.fetchFn = options.fetchFn || globalThis.fetch;
    this.queueFile = options.queueFile || path.join(process.cwd(), 'logs', 'cloud-queue.jsonl');
    this.batchSize = options.batchSize || 100;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.flushDelayMs = options.flushDelayMs ?? 250;
    this.queue = [];
    this.loadedQueue = false;
    this.flushing = null;
    this.timer = null;
    this.flushTimer = null;
    this.lastSyncAt = null;
    this.lastError = null;
    this.lastMetricsAt = 0;
    this.writeChain = Promise.resolve();
  }

  status(pendingOverride) {
    const pending = pendingOverride ?? this.queue.length;
    const state = !this.config.enabled ? 'off'
      : !this.config.configured ? 'not_configured'
      : this.lastError ? 'failed'
      : this.lastSyncAt ? 'connected' : 'configured';
    return {
      provider: 'supabase', enabled: this.config.enabled, configured: this.config.configured,
      connected: state === 'connected', state, keyType: this.config.keyType,
      host: this.config.url ? new URL(this.config.url).host : null,
      pending, lastSyncAt: this.lastSyncAt, lastError: this.lastError
    };
  }

  async statusWithQueueFile() {
    let pending = this.queue.length;
    try {
      const text = await fs.readFile(this.queueFile, 'utf8');
      pending = Math.max(pending, text.split('\n').filter(Boolean).length);
    } catch { /* no queue file */ }
    return this.status(pending);
  }

  async loadQueue() {
    if (this.loadedQueue) return;
    this.loadedQueue = true;
    try {
      const text = await fs.readFile(this.queueFile, 'utf8');
      const seen = new Set(this.queue.map((r) => `${r.table}:${r.row.id}`));
      for (const line of text.split('\n').filter(Boolean)) {
        try {
          const rec = JSON.parse(line);
          const key = `${rec.table}:${rec.row?.id}`;
          if (rec.table && rec.row?.id && !seen.has(key)) { this.queue.push(rec); seen.add(key); }
        } catch { /* skip corrupt queue line, local JSONL still has it */ }
      }
    } catch { /* no offline queue yet */ }
  }

  persistQueue() {
    const snapshot = this.queue.map((r) => JSON.stringify(r)).join('\n');
    this.writeChain = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.queueFile), { recursive: true });
      await fs.writeFile(this.queueFile, snapshot ? snapshot + '\n' : '', 'utf8');
    }).catch(() => { /* queue file is best-effort; local JSONL is truth */ });
    return this.writeChain;
  }

  async enqueue(table, row) {
    if (!this.config.enabled || !row?.id) return this.status();
    await this.loadQueue();
    if (!this.queue.some((r) => r.table === table && r.row.id === row.id)) {
      this.queue.push({ table, row: redactDeep(row) });
      await this.persistQueue();
    }
    this.scheduleFlush();
    return this.status();
  }

  enqueueEvent(event) { return this.enqueue('marigold_events', eventRow(event)); }

  async enqueueResult(result = {}) {
    if (!result.runId && !result.id) return this.status();
    await this.enqueue('marigold_runs', runRow(result));
    for (const row of taskRows(result)) await this.enqueue('marigold_tasks', row);
    const report = reportRow(result);
    if (report) await this.enqueue('marigold_reports', report);
    return this.status();
  }

  /** Metrics snapshot at most once a minute (dashboard polls every 3s). */
  async enqueueMetrics(metrics, runId = null) {
    if (Date.now() - this.lastMetricsAt < 60000) return this.status();
    this.lastMetricsAt = Date.now();
    return this.enqueueEvent({ timestamp: new Date().toISOString(), runId, event: 'metrics_snapshot', agent: 'marigold', status: 'snapshot', summary: 'Dashboard metrics snapshot.', metrics });
  }

  scheduleFlush() {
    if (!this.config.configured || this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; void this.flush(); }, this.flushDelayMs);
    this.flushTimer.unref?.();
  }

  start(intervalMs = 30000) {
    void this.loadQueue().then(() => this.scheduleFlush());
    if (!this.timer) {
      this.timer = setInterval(() => void this.flush(), intervalMs);
      this.timer.unref?.();
    }
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.timer = null; this.flushTimer = null;
  }

  async postBatch(table, rows) {
    const res = await this.fetchFn(`${this.config.url}/rest/v1/${table}?on_conflict=id`, {
      method: 'POST',
      headers: {
        apikey: this.config.key,
        Authorization: `Bearer ${this.config.key}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify(rows)
    });
    if (!res.ok) throw new Error(`Supabase ${table} insert failed: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }

  async flush() {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      await this.loadQueue();
      if (!this.config.configured) return this.status();
      let attempt = 0;
      while (this.queue.length && attempt < this.maxAttempts) {
        attempt++;
        try {
          while (this.queue.length) {
            const table = this.queue[0].table;
            const batch = [];
            for (const rec of this.queue) {
              if (rec.table === table && batch.length < this.batchSize) batch.push(rec);
            }
            await this.postBatch(table, batch.map((r) => r.row));
            const done = new Set(batch);
            this.queue = this.queue.filter((r) => !done.has(r));
            await this.persistQueue();
          }
          this.lastSyncAt = new Date().toISOString();
          this.lastError = null;
        } catch (err) {
          this.lastError = String(err.message || err).slice(0, 300);
          await this.persistQueue();
          if (attempt < this.maxAttempts) await new Promise((r) => setTimeout(r, this.retryDelayMs * 2 ** (attempt - 1)));
        }
      }
      return this.status();
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }
}

let singleton = null;
export function getCloudDb(options = {}) {
  if (!singleton || options.fresh) singleton = new CloudDb(options).start();
  return singleton;
}
/** Fire-and-forget hooks: never block or break agent solving. */
export function queueCloudEvent(event, options) {
  try { void getCloudDb(options).enqueueEvent(event).catch(() => {}); } catch { /* local JSONL already saved */ }
}
export function queueCloudResult(result, options) {
  try { void getCloudDb(options).enqueueResult(result).catch(() => {}); } catch { /* local files already saved */ }
}

async function readJsonl(file, out) {
  try {
    const text = await fs.readFile(file, 'utf8');
    for (const line of text.split('\n').filter(Boolean)) {
      try { out.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
    }
  } catch { /* missing file */ }
}
async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
}

/** Upload all existing local history once. Dedupe by row id/hash. */
export async function backfillCloud({ logsDir = 'logs', runsDir = 'runs', cloud = getCloudDb() } = {}) {
  const events = [];
  try {
    for (const file of await fs.readdir(logsDir)) {
      if (file.endsWith('.jsonl') && file !== 'cloud-queue.jsonl') await readJsonl(path.join(logsDir, file), events);
    }
  } catch { /* no logs dir */ }
  const results = [];
  try {
    for (const entry of await fs.readdir(runsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        await readJsonl(path.join(runsDir, entry.name, 'events.jsonl'), events);
        const result = await readJson(path.join(runsDir, entry.name, 'result.json'));
        const checkpoint = await readJson(path.join(runsDir, entry.name, 'checkpoint.json'));
        if (result) results.push(result);
        else if (checkpoint) results.push(checkpoint);
        try {
          const markdown = await fs.readFile(path.join(runsDir, entry.name, 'report.md'), 'utf8');
          results.push({ runId: entry.name, status: result?.status || checkpoint?.status || null, markdown, spokenSummary: result?.spokenSummary || null, pullRequest: result?.pullRequest || checkpoint?.pullRequest || null });
        } catch { /* no report */ }
      } else if (entry.name.endsWith('.jsonl')) {
        await readJsonl(path.join(runsDir, entry.name), events);
      }
    }
  } catch { /* no runs dir */ }
  for (const name of ['latest-result.json', 'continuous-state.json']) {
    const value = await readJson(path.join(logsDir, name));
    if (value?.runId) results.push(value);
  }
  const seenEvents = new Set();
  let queuedEvents = 0;
  for (const event of events) {
    const row = eventRow(event);
    if (seenEvents.has(row.id)) continue;
    seenEvents.add(row.id);
    await cloud.enqueue('marigold_events', row);
    queuedEvents++;
  }
  const seenResults = new Set();
  let queuedResults = 0;
  for (const result of results) {
    const key = `${result.runId}:${hashId(result.markdown || result.finishedAt || result.status || '')}`;
    if (!result.runId || seenResults.has(key)) continue;
    seenResults.add(key);
    await cloud.enqueueResult(result);
    queuedResults++;
  }
  const status = await cloud.flush();
  return { events: queuedEvents, results: queuedResults, status };
}
