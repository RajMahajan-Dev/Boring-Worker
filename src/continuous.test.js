import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runContinuous, resumeContinuous } from './continuous.js';

async function tempRepo(readme, scripts) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'continuous-test-'));
  await fs.writeFile(path.join(dir, 'README.md'), readme);
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts }));
  const runsDir = path.join(dir, '_runs');
  const logsDir = path.join(dir, '_logs');
  return { dir, runsDir, logsDir };
}
const opts = (t, extra = {}) => ({ repositoryPath: t.dir, runsDir: t.runsDir, logsDir: t.logsDir, durationMs: 0, quiet: true, heartbeatMs: 200, debounceMs: 50, ...extra });

test('continuous: multiple safe typos solved one by one with apply-safe, passed', async () => {
  const t = await tempRepo('Run npm run tests and npm run builds and npm run devs.', { test: 'x', build: 'x', dev: 'x' });
  const events = [];
  const result = await runContinuous(opts(t, { applySafe: true, onEvent: (e) => events.push(e) }));
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.counts.solved, 3);
  const readme = await fs.readFile(path.join(t.dir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run test') && readme.includes('npm run build') && readme.includes('npm run dev'));
  assert.ok(!readme.includes('npm run tests'));
  // One-by-one order: started/completed strictly alternate, no interval wait.
  const taskEvents = events.filter((e) => e.event === 'task_started' || e.event === 'task_completed');
  assert.deepStrictEqual(taskEvents.map((e) => `${e.event}:${e.command}`), [
    'task_started:tests', 'task_completed:tests',
    'task_started:builds', 'task_completed:builds',
    'task_started:devs', 'task_completed:devs'
  ]);
  const times = taskEvents.map((e) => new Date(e.timestamp).getTime());
  assert.ok(times[times.length - 1] - times[0] < 10000, 'tasks ran back-to-back');
  assert.ok(events.some((e) => e.event === 'queue_created'));
  assert.ok(events.some((e) => e.event === 'rescan'));
  assert.ok(events.some((e) => e.event === 'run_completed'));
  const checkpoint = JSON.parse(await fs.readFile(result.checkpointPath, 'utf8'));
  assert.strictEqual(checkpoint.completed.length, 3);
  await fs.rm(t.dir, { recursive: true, force: true });
});

test('continuous: mixed safe + unknown + risky: solves safe, proposes unknown in PR, blocks only extreme', async () => {
  const t = await tempRepo('Run npm run demo and npm run tests and npm run deploy.', { test: 'x' });
  const result = await runContinuous(opts(t, { applySafe: true }));
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.counts.solved, 1);
  assert.strictEqual(result.counts.proposed, 1);
  assert.strictEqual(result.counts.blocked, 1);
  const readme = await fs.readFile(path.join(t.dir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run test'));
  assert.ok(readme.includes('npm run demo') && readme.includes('npm run deploy'));
  await fs.rm(t.dir, { recursive: true, force: true });
});

test('continuous: dry-run plans safe fix and edits nothing', async () => {
  const t = await tempRepo('Run npm run tests.', { test: 'x' });
  const before = await fs.readFile(path.join(t.dir, 'README.md'), 'utf8');
  const result = await runContinuous(opts(t));
  assert.strictEqual(result.status, 'fix_pending');
  assert.strictEqual(result.counts.planned, 1);
  assert.strictEqual(await fs.readFile(path.join(t.dir, 'README.md'), 'utf8'), before);
  await fs.rm(t.dir, { recursive: true, force: true });
});

test('continuous: clean repo short watch passes with heartbeat', async () => {
  const t = await tempRepo('Run npm run test.', { test: 'x' });
  const events = [];
  const result = await runContinuous(opts(t, { durationMs: 700, onEvent: (e) => events.push(e) }));
  assert.strictEqual(result.status, 'passed');
  assert.ok(events.some((e) => e.event === 'watch_started'));
  assert.ok(events.some((e) => e.event === 'heartbeat'));
  await fs.rm(t.dir, { recursive: true, force: true });
});

test('continuous: resume mid-queue does not repeat completed task', async () => {
  const t = await tempRepo('Run npm run tests and npm run builds.', { test: 'x', build: 'x' });
  const first = await runContinuous(opts(t, { applySafe: true, runId: 'resume-test', stopAfterTasks: 1 }));
  assert.strictEqual(first.status, 'interrupted');
  assert.strictEqual(first.counts.solved, 1);
  assert.strictEqual(first.queue.length, 1);
  const second = await resumeContinuous('resume-test', opts(t, { applySafe: true }));
  assert.strictEqual(second.status, 'passed');
  assert.strictEqual(second.counts.solved, 2);
  assert.deepStrictEqual(second.completed.map((c) => c.command), ['tests', 'builds']);
  await fs.rm(t.dir, { recursive: true, force: true });
});

test('continuous: watch reacts immediately to README change and solves it', async () => {
  const t = await tempRepo('Run npm run test.', { test: 'x', build: 'x' });
  const promise = runContinuous(opts(t, { applySafe: true, durationMs: 4000 }));
  await new Promise((r) => setTimeout(r, 500));
  await fs.writeFile(path.join(t.dir, 'README.md'), 'Run npm run test and npm run builds.');
  const result = await promise;
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.counts.solved, 1);
  const readme = await fs.readFile(path.join(t.dir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run build') && !readme.includes('npm run builds'));
  await fs.rm(t.dir, { recursive: true, force: true });
});

test('continuous: root dot dry-run short test is truthful, never failed', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'continuous-root-'));
  const result = await runContinuous({ repositoryPath: '.', durationMs: 0, quiet: true, runsDir: path.join(tmp, 'runs'), logsDir: path.join(tmp, 'logs') });
  assert.ok(['passed', 'blocked', 'fix_pending', 'pr_ready'].includes(result.status), result.status);
  await fs.rm(tmp, { recursive: true, force: true });
});

test('continuous: invalid path fails clearly', async () => {
  await assert.rejects(() => runContinuous({ repositoryPath: 'no-such-dir-xyz', durationMs: 0, quiet: true }), /Invalid repositoryPath/);
});
