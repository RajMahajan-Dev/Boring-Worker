import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import { runPipeline } from './pipeline.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DASHBOARD_DIST = path.join(PROJECT_ROOT, 'dashboard', 'dist');
const LOGS_DIR = path.join(PROJECT_ROOT, 'logs');

const app = express();
app.use(express.json());

/**
 * Production repository path: a relative path inside the project root
 * ('.' for the root itself). Absolute paths, traversal outside the
 * root, and dependency/VCS folders are rejected.
 */
export function validateRepositoryPath(repoPath) {
  if (!repoPath || typeof repoPath !== 'string' || repoPath.length > 300) return false;
  if (path.isAbsolute(repoPath) || /^[a-zA-Z]:/.test(repoPath)) return false;
  const resolved = path.resolve(PROJECT_ROOT, repoPath);
  const rel = path.relative(PROJECT_ROOT, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (rel.split(path.sep).some((part) => ['node_modules', '.git', 'logs', 'runs'].includes(part))) return false;
  try {
    return statSync(resolved).isDirectory()
      && statSync(path.join(resolved, 'README.md')).isFile()
      && statSync(path.join(resolved, 'package.json')).isFile();
  } catch {
    return false;
  }
}

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'nightshift-dashboard' });
});

app.post('/api/run', async (req, res) => {
  const { repositoryPath } = req.body;
  
  if (!repositoryPath || !validateRepositoryPath(repositoryPath)) {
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
  const repositoryPath = req.query.repositoryPath;
  
  if (!repositoryPath || !validateRepositoryPath(repositoryPath)) {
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
        if (file.endsWith('.jsonl')) {
          const content = await fs.readFile(path.join(LOGS_DIR, file), 'utf8');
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
      if (event.event === 'run_started') {
        runsById.set(event.runId, {
          runId: event.runId,
          startedAt: event.timestamp,
          repositoryPath: event.repositoryPath,
          mode: event.mode,
          finalStatus: null,
          counts: event.counts || null,
          decisions: { accepted: 0, rejected: 0, rerouted: 0 }
        });
      } else if (event.event === 'run_completed' || event.event === 'run_failed' || event.event === 'run_interrupted') {
        const run = runsById.get(event.runId);
        if (run) {
          run.finalStatus = event.status;
          if (event.counts) run.counts = event.counts;
        }
      } else if (event.decision) {
        const run = runsById.get(event.runId);
        if (run && run.decisions) {
          if (event.decision === 'accepted') run.decisions.accepted++;
          else if (event.decision === 'rejected') run.decisions.rejected++;
          else if (event.decision === 'rerouted') run.decisions.rerouted++;
        }
      }
    }

    const recentRuns = Array.from(runsById.values())
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
      .slice(0, 10);

    let latestResult = null;
    let continuousState = null;
    try { latestResult = JSON.parse(await fs.readFile(path.join(LOGS_DIR, 'latest-result.json'), 'utf8')); } catch { /* none yet */ }
    try { continuousState = JSON.parse(await fs.readFile(path.join(LOGS_DIR, 'continuous-state.json'), 'utf8')); } catch { /* none yet */ }

    res.json({
      events: recentEvents,
      runs: recentRuns,
      latestResult,
      continuousState,
      skippedLines
    });
  } catch (err) {
    console.error('Logs error:', err);
    res.status(500).json({ error: 'Failed to read logs' });
  }
});

app.post('/api/decision', async (req, res) => {
  const { runId, command, decision } = req.body;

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
    const logFilePath = path.join(LOGS_DIR, `nightshift-${date}.jsonl`);
    await fs.mkdir(path.dirname(logFilePath), { recursive: true });
    await fs.appendFile(logFilePath, JSON.stringify(event) + '\n', 'utf8');
    res.json(event);
  } catch (err) {
    console.error('Decision log error:', err);
    res.status(500).json({ error: 'Failed to record decision' });
  }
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

const PORT = Number(process.env.PORT || 4173);
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`Night Shift Dashboard server running at http://127.0.0.1:${PORT}`);
  });
}

export default app;