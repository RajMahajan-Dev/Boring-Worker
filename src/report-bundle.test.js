import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildReportBundle, enrichRun } from './report-bundle.js';
import { runContinuous } from './continuous.js';

test('report bundle: running run never mixes old failed spoken summary', () => {
  const now = Date.now();
  const bundle = buildReportBundle({
    nowMs: now,
    latestResult: {
      runId: 'continuous-old', status: 'blocked',
      startedAt: new Date(now - 3600000).toISOString(), finishedAt: new Date(now - 3500000).toISOString(),
      spokenSummary: "AI FAILED. Task blocked, not solved. Ollama response gave no decision for 'reports'",
      markdown: '# old', pullRequest: null, counts: { solved: 0, planned: 0, proposed: 0, blocked: 1, remaining: 0, totalProcessed: 1 }
    },
    continuousState: {
      runId: 'continuous-new', status: 'running', watchState: 'watching',
      startedAt: new Date(now - 120000).toISOString(), updatedAt: new Date(now - 5000).toISOString(),
      endTime: new Date(now + 3600000).toISOString(), finishedAt: null,
      completed: [{ command: 'tests', from: 'npm run tests', to: 'npm run test', file: 'README.md', line: 3 },
        { command: 'reports', from: 'npm run reports', to: 'npm run report', file: 'README.md', line: 4 },
        { command: 'dashboards', from: 'npm run dashboards', to: 'npm run dashboard', file: 'README.md', line: 5 }],
      proposed: [{ command: 'demo', title: 'demo', file: 'README.md', line: 6 }],
      planned: [], blocked: [], queue: [],
      counts: { solved: 3, planned: 0, proposed: 1, blocked: 0, remaining: 0, totalProcessed: 4 },
      pullRequest: { status: 'pr_created', branch: 'nightshift/continuous-new', prUrl: 'https://github.com/x/y/pull/2' },
      aiThoughts: Array.from({ length: 11 }, (_, i) => ({ agent: 'scout', thought: `t${i}` })),
      aiStatus: { ai_status: 'working', model: 'qwen2.5:3b' }
    }
  });
  assert.strictEqual(bundle.runId, 'continuous-new');
  assert.strictEqual(bundle.status, 'running');
  assert.strictEqual(bundle.statusLabel, 'Running');
  assert.ok(!bundle.spokenSummary.includes('AI FAILED'), bundle.spokenSummary);
  assert.ok(bundle.spokenSummary.includes('Solved 3'));
  assert.strictEqual(bundle.successRate, 0.75);
  assert.ok(bundle.elapsedMs >= 120000, `elapsed ${bundle.elapsedMs}`);
  assert.strictEqual(bundle.pullRequest.prUrl, 'https://github.com/x/y/pull/2');
  assert.strictEqual(bundle.aiThoughts.length, 11);
  assert.ok(bundle.markdown.includes('README.md:3'));
  assert.ok(!bundle.markdown.includes('# old'));
});

test('report bundle: completed same-run bundle kept, success/runtime real', () => {
  const now = Date.now();
  const bundle = buildReportBundle({
    nowMs: now,
    latestResult: {
      runId: 'r1', status: 'pr_ready', phase: 'completed',
      startedAt: new Date(now - 60000).toISOString(), finishedAt: new Date(now - 10000).toISOString(),
      updatedAt: new Date(now - 10000).toISOString(),
      spokenSummary: 'Solved 3, proposed 1 in a pull request.',
      markdown: '# Marigold Continuous Report\nsimple file:line report',
      counts: { solved: 3, planned: 0, proposed: 1, blocked: 0, remaining: 0, totalProcessed: 4 },
      completed: [], proposed: [], planned: [], blocked: [], queue: [],
      aiThoughts: [], aiStatus: { ai_status: 'working' }, pullRequest: { status: 'pr_created', branch: 'b' }
    },
    continuousState: { runId: 'r1', status: 'pr_ready', startedAt: new Date(now - 60000).toISOString(), finishedAt: new Date(now - 10000).toISOString(), updatedAt: new Date(now - 10000).toISOString() }
  });
  assert.strictEqual(bundle.statusLabel, 'Completed');
  assert.strictEqual(bundle.successRate, 0.75);
  assert.strictEqual(bundle.elapsedMs, 50000);
  assert.ok(bundle.markdown.includes('simple file:line'));
});

test('recent runs: stale running is Stopped, fresh is Running, own MD', () => {
  const now = Date.now();
  const stale = enrichRun({
    runId: 'old', startedAt: new Date(now - 7200000).toISOString(),
    lastEventAt: new Date(now - 3600000).toISOString(), status: 'running',
    counts: { solved: 1, planned: 0, proposed: 0, blocked: 0, remaining: 2, totalProcessed: 1 },
    markdown: '# old run report'
  }, now);
  assert.strictEqual(stale.status, 'stopped');
  assert.strictEqual(stale.statusLabel, 'Stopped');
  assert.strictEqual(stale.markdown, '# old run report');
  assert.ok(stale.summaryLine.includes('Solved 1'));
  const fresh = enrichRun({
    runId: 'new', startedAt: new Date(now - 60000).toISOString(),
    lastEventAt: new Date(now - 5000).toISOString(), status: 'running', watchState: 'watching',
    counts: { solved: 2, planned: 0, proposed: 1, blocked: 0, remaining: 0, totalProcessed: 3 },
    markdown: '# new run report'
  }, now);
  assert.strictEqual(fresh.status, 'running');
  assert.strictEqual(fresh.statusLabel, 'Running');
  assert.strictEqual(fresh.finishedAt, null);
  assert.ok(fresh.durationMs >= 60000);
});

test('continuous: report bundle updates while running and at completion, same runId', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'report-bundle-'));
  await fs.writeFile(path.join(dir, 'README.md'), 'Run npm run tests and npm run demo.');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
  const runsDir = path.join(dir, '_runs');
  const logsDir = path.join(dir, '_logs');
  const promise = runContinuous({
    repositoryPath: dir, runsDir, logsDir, applySafe: true, durationMs: 2500,
    quiet: true, heartbeatMs: 300, debounceMs: 50, sync: false, ai: 'off', runId: 'bundle-test'
  });
  // Poll latest-result while the run is still watching.
  let mid = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(logsDir, 'latest-result.json'), 'utf8'));
      if (parsed.status === 'running' && parsed.counts?.solved === 1 && parsed.counts?.proposed === 1) { mid = parsed; break; }
    } catch { /* not written yet */ }
  }
  assert.ok(mid, 'running bundle published after completed task');
  assert.strictEqual(mid.runId, 'bundle-test');
  assert.strictEqual(mid.statusLabel, 'Running');
  assert.strictEqual(mid.counts.proposed, 1);
  assert.ok(mid.successRate > 0, `success ${mid.successRate}`);
  assert.ok(mid.elapsedMs > 0);
  assert.ok(mid.spokenSummary.includes('Solved 1'), mid.spokenSummary);
  assert.ok(mid.markdown.includes('README.md:'), 'file:line in report');
  const midMd = await fs.readFile(path.join(runsDir, 'bundle-test', 'report.md'), 'utf8');
  assert.ok(midMd.includes('Status: Running'));
  const result = await promise;
  assert.strictEqual(result.runId, 'bundle-test');
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.statusLabel, 'Completed');
  assert.ok(result.finishedAt);
  assert.ok(result.successRate > 0 && result.elapsedMs >= 2000);
  const latest = JSON.parse(await fs.readFile(path.join(logsDir, 'latest-result.json'), 'utf8'));
  assert.strictEqual(latest.runId, result.runId);
  assert.strictEqual(latest.spokenSummary, result.spokenSummary);
  assert.strictEqual(latest.markdown, result.markdown);
  const finalMd = await fs.readFile(path.join(runsDir, 'bundle-test', 'report.md'), 'utf8');
  assert.ok(finalMd.includes('Status: Completed'));
  await fs.rm(dir, { recursive: true, force: true });
});
