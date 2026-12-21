import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { statSync, openSync, closeSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { runPipeline } from './pipeline.js';
import { resolveRepositoryPath, safeJoinInside } from './safe-path.js';
import { getCloudDb, queueCloudEvent } from './cloud-db.js';
import { buildActivitySeries } from './chart-series.js';
import { addRepository, listRepositories, parseGitHubRepo } from './repo-link.js';
import { buildReportBundle, enrichRun } from './report-bundle.js';
import { hiddenSpawnOptions } from './executables.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DASHBOARD_DIST = path.join(PROJECT_ROOT, 'dashboard', 'dist');
const LOGS_DIR = path.join(PROJECT_ROOT, 'logs');
const RUNS_DIR = path.join(PROJECT_ROOT, 'runs');

const SERVER_STARTED_AT = Date.now();
const app = express();
app.disable('x-powered-by');
app.use(express.json());

/**
 * Repository allowlist (Sonar S6350): user input only selects a key.
 * Values are canonical paths built server-side from directory names
 * discovered on disk; no user-derived string reaches spawn/pipeline.
 */
const REPO_EXCLUDE = new Set(['node_modules', '.git', 'logs', 'runs', 'dashboard', '.omega']);
function isRepoDir(abs) {
  try {
    const readme = safeJoinInside(abs, 'README.md');
    const pkg = safeJoinInside(abs, 'package.json');
    return Boolean(readme && pkg && statSync(readme).isFile() && statSync(pkg).isFile());
  } catch { return false; }
}
export function discoverRepositories(root = PROJECT_ROOT) {
  const found = new Map();
  if (isRepoDir(root)) found.set('.', root);
  const scan = (abs, rel, depth) => {
    if (depth > 2) return;
    let entries = [];
    try { entries = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || REPO_EXCLUDE.has(entry.name) || entry.name.startsWith('.')) continue;
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isRepoDir(childAbs)) found.set(childRel, childAbs);
      scan(childAbs, childRel, depth + 1);
    }
  };
  scan(root, '', 1);
  return found;
}
export function validateRepositoryPath(repoPath, root = PROJECT_ROOT) {
  if (!repoPath || typeof repoPath !== 'string' || repoPath.length > 300) return null;
  const key = repoPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return discoverRepositories(root).get(key) ?? null;
}

const REPO_STATE_FILE = () => safeJoinInside(LOGS_DIR, 'repositories.json');
async function repoState() {
  const saved = await readJsonSafe(REPO_STATE_FILE()).catch(() => null);
  const repositories = await listRepositories(PROJECT_ROOT, discoverRepositories);
  const selected = repositories.some((r) => r.repositoryPath === saved?.selected) ? saved.selected : '.';
  return { repositories, selected };
}
app.get('/api/repositories', async (req, res) => {
  res.json(await repoState());
});
app.post('/api/repositories', async (req, res) => {
  const input = req.body?.repository || req.body?.url || '';
  if (req.body?.select) {
    const selected = validateRepositoryPath(req.body.select);
    if (!selected) return res.status(400).json({ error: 'Unknown repository. Add it first, then select it.' });
    const key = req.body.select.replace(/\\/g, '/').replace(/^\.\//, '');
    await fs.mkdir(LOGS_DIR, { recursive: true });
    await fs.writeFile(REPO_STATE_FILE(), JSON.stringify({ selected: key }, null, 2));
    return res.json({ ok: true, selected: key, ...(await repoState()) });
  }
  if (!parseGitHubRepo(input)) {
    return res.status(400).json({ error: 'Enter a GitHub repo link like https://github.com/owner/repo or owner/repo.' });
  }
  const result = await addRepository(input, { projectRoot: PROJECT_ROOT });
  if (!result.ok) return res.status(422).json(result);
  const ready = validateRepositoryPath(result.repositoryPath);
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.writeFile(REPO_STATE_FILE(), JSON.stringify({ selected: result.repositoryPath, slug: result.slug }, null, 2));
  return res.json({ ...result, ready: Boolean(ready),
    message: ready ? result.message : `${result.slug} cloned, but it has no README.md + package.json, so Marigold cannot run on it yet.`,
    ...(await repoState()) });
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'nightshift-dashboard' });
});

app.post('/api/run', async (req, res) => {
  const repositoryPath = validateRepositoryPath(req.body?.repositoryPath);
  if (!repositoryPath) {
    return res.status(400).json({ error: 'Invalid repositoryPath. Use a relative path inside the project root (for example . ) containing README.md and package.json.' });
  }

  try {
    const result = await runPipeline(repositoryPath, { applySafe: false, runTests: false });
    res.json(result);
  } catch (err) {
    console.error('Pipeline error:', err);
    res.status(500).json({ error: 'Pipeline failed' });
  }
});

app.get('/api/run-stream', async (req, res) => {
  const repositoryPath = validateRepositoryPath(req.query.repositoryPath);
  if (!repositoryPath) {
    return res.status(400).json({ error: 'Invalid repositoryPath. Use a relative path inside the project root (for example . ) containing README.md and package.json.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let closed = false;
  const close = () => {
    closed = true;
    res.end();
  };

  req.on('close', close);
  req.on('end', close);

  const sendEvent = (event, data) => {
    if (closed) return;
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await runPipeline(repositoryPath, { 
      applySafe: false, 
      runTests: false,
      onEvent: (event) => {
        if (!closed) {
          sendEvent('pipeline', event);
        }
      }
    });
    
    if (!closed) {
      sendEvent('result', result);
      close();
    }
  } catch (err) {
    console.error('Pipeline stream error:', err);
    if (!closed) {
      sendEvent('error', { error: err.message || 'Pipeline failed' });
      close();
    }
  }
});

app.get('/api/logs', async (req, res) => {
  try {
    let allLines = [];
    let skippedLines = 0;
    
    try {
      const files = await fs.readdir(LOGS_DIR);
      for (const file of files) {
        if (file.startsWith('nightshift-') && file.endsWith('.jsonl')) { // cloud-queue.jsonl is an upload queue, not history
          const safeLogFile = safeJoinInside(LOGS_DIR, file);
          if (!safeLogFile) continue;
          const content = await fs.readFile(safeLogFile, 'utf8');
          const lines = content.trim().split('\n').filter(Boolean);
          for (const line of lines) {
            try {
              allLines.push(JSON.parse(line));
            } catch {
              skippedLines++;
            }
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    allLines.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    const recentEvents = allLines.slice(-100);

    const runsById = new Map();
    for (const event of allLines) {
      if (!event.runId) continue;
      if (!runsById.has(event.runId)) {
        runsById.set(event.runId, {
          runId: event.runId, startedAt: event.timestamp,
          repositoryPath: event.repositoryPath, mode: event.mode,
          finalStatus: null, counts: event.counts || null,
          lastEventAt: event.timestamp,
          decisions: { accepted: 0, rejected: 0, rerouted: 0 }
        });
      }
      const run = runsById.get(event.runId);
      run.lastEventAt = event.timestamp;
      if (event.counts) run.counts = event.counts;
      if (event.event === 'run_started') { run.startedAt = event.timestamp; run.repositoryPath = event.repositoryPath; run.mode = event.mode; }
      if (['run_completed', 'run_failed', 'run_interrupted', 'run_stopped'].includes(event.event)) {
        run.finalStatus = event.status;
        run.finishedAt = event.timestamp;
      }
      if (event.decision) {
        if (run.decisions) {
          if (event.decision === 'accepted') run.decisions.accepted++;
          else if (event.decision === 'rejected') run.decisions.rejected++;
          else if (event.decision === 'rerouted') run.decisions.rerouted++;
        }
      }
    }

    let latestResult = null;
    let continuousState = null;
    try { latestResult = JSON.parse(await fs.readFile(safeJoinInside(LOGS_DIR, 'latest-result.json'), 'utf8')); } catch { /* none yet */ }
    try { continuousState = JSON.parse(await fs.readFile(safeJoinInside(LOGS_DIR, 'continuous-state.json'), 'utf8')); } catch { /* none yet */ }

    // Merge per-run files (result/checkpoint/report) so Recent runs and
    // MD downloads carry each run's own updated simple report.
    try {
      const runDirs = await fs.readdir(RUNS_DIR, { withFileTypes: true });
      for (const entry of runDirs) {
        if (!entry.isDirectory()) continue;
        const runId = entry.name;
        const result = await readJsonSafe(safeJoinInside(RUNS_DIR, runId, 'result.json'));
        const checkpoint = await readJsonSafe(safeJoinInside(RUNS_DIR, runId, 'checkpoint.json'));
        if (!result && !checkpoint && !runsById.has(runId)) continue;
        const run = runsById.get(runId) || { runId, decisions: { accepted: 0, rejected: 0, rerouted: 0 } };
        run.result = result;
        run.checkpoint = checkpoint;
        run.startedAt = run.startedAt || result?.startedAt || checkpoint?.startedAt || null;
        run.finishedAt = run.finishedAt || result?.finishedAt || checkpoint?.finishedAt || null;
        run.status = result?.status || checkpoint?.status || run.status || null;
        run.mode = run.mode || result?.mode || checkpoint?.mode || null;
        run.repositoryPath = run.repositoryPath || result?.repositoryPath || checkpoint?.repositoryPath || null;
        run.updatedAt = result?.updatedAt || checkpoint?.updatedAt || checkpoint?.reportUpdatedAt || null;
        run.lastEventAt = run.lastEventAt || run.updatedAt;
        try { run.markdown = await fs.readFile(safeJoinInside(RUNS_DIR, runId, 'report.md'), 'utf8'); } catch { run.markdown = result?.markdown || null; }
        runsById.set(runId, run);
      }
    } catch { /* no runs dir yet */ }

    const nowMs = Date.now();
    const report = buildReportBundle({ latestResult, continuousState, nowMs });
    const recentRuns = Array.from(runsById.values())
      .sort((a, b) => new Date(b.startedAt || 0).getTime() - new Date(a.startedAt || 0).getTime())
      .slice(0, 10)
      .map((r) => enrichRun(r, nowMs));

    // Real live metrics for the dashboard. Every value is counted from
    // actual log events / run state; nothing is estimated or dummy.
    const now = Date.now();
    const severityCounts = { simple: 0, complex: 0, extreme: 0 };
    const severityPoints = [];
    const agentDurationsMs = {};
    let heartbeatCount = 0;
    let lastHeartbeatAt = null;
    let aiThoughtCount = 0;
    for (const event of allLines) {
      const sev = event.event === 'task_completed' ? [1, 'simple'] : event.event === 'task_proposed' ? [2, 'complex'] : event.event === 'task_blocked' ? [3, 'extreme'] : null;
      if (sev) { severityCounts[sev[1]]++; severityPoints.push({ x: severityPoints.length + 1, y: sev[0], severity: sev[1], command: event.command || '', timestamp: event.timestamp || null }); }
      else if (event.event === 'heartbeat') { heartbeatCount++; lastHeartbeatAt = event.timestamp; }
      else if (event.event === 'ai_thought') aiThoughtCount++;
      if (event.agent && Number.isFinite(event.durationMs)) {
        agentDurationsMs[event.agent] = (agentDurationsMs[event.agent] || 0) + event.durationMs;
      }
    }
    for (const entry of latestResult?.timeline || []) {
      if (entry.agent && Number.isFinite(entry.durationMs) && !agentDurationsMs[entry.agent]) {
        agentDurationsMs[entry.agent] = entry.durationMs;
      }
    }
    const finishedRuns = recentRuns.filter((r) => r.finalStatus);
    const successfulRuns = finishedRuns.filter((r) => ['passed', 'pr_ready', 'fix_pending'].includes(r.finalStatus)).length;
    const runStartedAt = report?.startedAt || null;
    const runFinishedAt = report?.finishedAt || null;
    const metrics = {
      serverUptimeMs: now - SERVER_STARTED_AT,
      totalEvents: allLines.length,
      heartbeatCount,
      lastHeartbeatAt,
      aiThoughtCount,
      severityCounts,
      severityPoints,
      series: buildActivitySeries(allLines),
      agentDurationsMs,
      totalRuns: recentRuns.length,
      finishedRuns: finishedRuns.length,
      successfulRuns,
      successRate: report?.successRate ?? null,
      overallSuccessRate: finishedRuns.length ? successfulRuns / finishedRuns.length : null,
      runElapsedMs: report?.elapsedMs ?? null,
      runStartedAt,
      runFinishedAt,
      cloud: await getCloudDb().statusWithQueueFile()
    };
    void getCloudDb().enqueueMetrics({ ...metrics, cloud: undefined }, continuousState?.runId || latestResult?.runId || null).catch(() => {});

    res.json({
      events: recentEvents,
      runs: recentRuns,
      latestResult,
      continuousState,
      report,
      metrics,
      skippedLines
    });
  } catch (err) {
    console.error('Logs error:', err);
    res.status(500).json({ error: 'Failed to read logs' });
  }
});

app.post('/api/decision', async (req, res) => {
  const { decision } = req.body || {};
  const runId = typeof req.body?.runId === 'string' ? req.body.runId.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 80) : '';
  const command = typeof req.body?.command === 'string' ? req.body.command.replace(/[^a-zA-Z0-9:_-]/g, '').slice(0, 80) : '';

  if (!runId || !command || !['allow', 'deny'].includes(decision)) {
    return res.status(400).json({ error: 'Missing runId, command, or invalid decision (must be allow or deny)' });
  }

  const event = {
    timestamp: new Date().toISOString(),
    runId,
    event: 'human_decision',
    agent: 'human',
    status: decision,
    repositoryPath: '',
    mode: 'dry-run',
    durationMs: null,
    summary: `Human ${decision}ed decision for command: ${command}`,
    error: null,
    fromAgent: 'human',
    toAgent: 'fixer',
    decision,
    message: `Human ${decision}ed the decision for missing command: ${command}`
  };

  try {
    const date = new Date().toISOString().split('T')[0];
    const logFilePath = safeJoinInside(LOGS_DIR, `nightshift-${date}.jsonl`);
    await fs.mkdir(path.dirname(logFilePath), { recursive: true });
    await fs.appendFile(logFilePath, JSON.stringify(event) + '\n', 'utf8');
    queueCloudEvent(event);
    res.json(event);
  } catch (err) {
    console.error('Decision log error:', err);
    res.status(500).json({ error: 'Failed to record decision' });
  }
});

export const CONTROL_ACTIONS = ['start', 'pause', 'resume', 'stop', 'sync_now', 'scan_now', 'create_pr'];
const CONTROL_FILE = () => safeJoinInside(LOGS_DIR, 'control.json');
const PID_FILE = () => safeJoinInside(LOGS_DIR, 'continuous.pid.json');

async function readJsonSafe(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
}
function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
export async function controlStatus() {
  const [state, pidInfo, control] = await Promise.all([
    readJsonSafe(safeJoinInside(LOGS_DIR, 'continuous-state.json')),
    readJsonSafe(PID_FILE()),
    readJsonSafe(CONTROL_FILE())
  ]);
  const alive = pidAlive(pidInfo?.pid);
  const stateRunning = state?.status === 'running';
  return {
    running: alive || stateRunning,
    pid: alive ? pidInfo.pid : null,
    spawnedByDashboard: alive,
    runId: state?.runId || null,
    status: state?.status || 'idle',
    watchState: state?.watchState || null,
    paused: Boolean(state?.paused),
    currentTask: state?.currentTask || null,
    queue: (state?.queue || []).map((t) => t.command || t),
    counts: state?.counts || null,
    pullRequest: state?.pullRequest || null,
    lastControl: control ? { action: control.action, requestedAt: control.requestedAt } : null
  };
}

app.get('/api/control/status', async (req, res) => {
  res.json(await controlStatus());
});

/**
 * Real run controls. start spawns Continuous Mode (detached, logged);
 * other actions write logs/control.json, which the continuous loop polls
 * every 500ms. Allowlisted actions only; no shell, no arbitrary paths.
 */
let startInProgress = false; // synchronous lock: double-click/parallel POSTs must never spawn two runs
app.post('/api/control', async (req, res) => {
  const action = req.body?.action;
  if (action === 'start') {
    if (startInProgress) return res.status(409).json({ error: 'Start already in progress.' });
    startInProgress = true;
    res.on('finish', () => { startInProgress = false; });
  }
  if (!CONTROL_ACTIONS.includes(action)) {
    return res.status(400).json({ error: `Invalid action. Allowed: ${CONTROL_ACTIONS.join(', ')}` });
  }
  const status = await controlStatus();
  if (action === 'start') {
    if (status.running) return res.status(409).json({ error: 'Continuous Mode is already running.', status });
    const hours = Number(req.body?.hours ?? 6);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24) {
      return res.status(400).json({ error: 'hours must be between 0 and 24.' });
    }
    const repositoryPath = validateRepositoryPath(req.body?.repositoryPath || '.');
    if (!repositoryPath) return res.status(400).json({ error: 'Invalid repositoryPath.' });
    const createPr = req.body?.createPr !== false;
    await fs.mkdir(LOGS_DIR, { recursive: true });
    const logFd = openSync(safeJoinInside(LOGS_DIR, 'continuous-dashboard.log'), 'a');
    const args = ['src/omega-cli.js', 'continuous', repositoryPath, '--hours', String(hours), '--ai', 'ollama', ...(createPr ? ['--create-pr'] : ['--apply-safe'])];
    // windowsHide: detached console child must not open a terminal window
    // on Windows; its output goes to the log file only.
    const child = spawn(process.execPath, args, hiddenSpawnOptions({ cwd: PROJECT_ROOT, detached: true, stdio: ['ignore', logFd, logFd] }));
    child.unref();
    closeSync(logFd); // child holds its own copy; parent must not leak the fd
    child.on('error', () => {}); // crash is reported via state/log, never auto-restarted
    child.on('exit', async () => {
      const pidInfo = await readJsonSafe(PID_FILE());
      if (pidInfo?.pid === child.pid) await fs.rm(PID_FILE(), { force: true }).catch(() => {});
    });
    await fs.writeFile(PID_FILE(), JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString(), hours, createPr, repositoryPath }, null, 2));
    return res.json({ ok: true, action, pid: child.pid, hours, createPr, message: `Continuous Mode started for ${hours}h${createPr ? ' in PR mode' : ''}.` });
  }
  if (!status.running) {
    return res.status(409).json({ error: `Cannot ${action}: Continuous Mode is not running. Start it first.`, status });
  }
  if (action === 'pause' && status.paused) return res.status(409).json({ error: 'Already paused.', status });
  if (action === 'resume' && !status.paused) return res.status(409).json({ error: 'Not paused.', status });
  await fs.mkdir(LOGS_DIR, { recursive: true });
  const control = { id: crypto.randomBytes(8).toString('hex'), action, requestedAt: new Date().toISOString() };
  const tmp = safeJoinInside(LOGS_DIR, 'control.json.tmp');
  await fs.writeFile(tmp, JSON.stringify(control, null, 2));
  await fs.rename(tmp, CONTROL_FILE());
  return res.json({ ok: true, action, controlId: control.id, message: `${action} sent to Continuous Mode.` });
});

app.use(express.static(DASHBOARD_DIST, {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.use((req, res, next) => {
  if (req.method === 'GET' && !req.path.startsWith('/api')) {
    res.sendFile(path.join(DASHBOARD_DIST, 'index.html'));
  } else {
    next();
  }
});

export { app };
const PORT = Number(process.env.PORT || 4173);
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`Night Shift Dashboard server running at http://127.0.0.1:${PORT}`);
  });
}

export default app;