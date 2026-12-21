import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runContinuous } from './continuous.js';
import { app, CONTROL_ACTIONS } from './dashboard-server.js';

async function writeControl(file, action) {
  await fs.writeFile(file, JSON.stringify({ id: crypto.randomBytes(8).toString('hex'), action, requestedAt: new Date().toISOString() }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('control: pause holds solving, resume solves, stop ends gracefully with checkpoint', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'control-test-'));
  await fs.writeFile(path.join(dir, 'README.md'), 'Run npm run test.');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'x', build: 'x' } }));
  const logsDir = path.join(dir, '_logs');
  const controlFile = path.join(logsDir, 'control.json');
  await fs.mkdir(logsDir, { recursive: true });
  const events = [];
  const promise = runContinuous({
    repositoryPath: dir, applySafe: true, durationMs: 30000, quiet: true,
    heartbeatMs: 250, debounceMs: 50, sync: false, ai: 'off',
    runsDir: path.join(dir, '_runs'), logsDir, controlFile, controlPollMs: 100,
    onEvent: (e) => events.push(e)
  });
  await sleep(700);
  await writeControl(controlFile, 'pause');
  await sleep(600);
  assert.ok(events.some((e) => e.event === 'paused'), 'paused logged');
  // New typo while paused must NOT be solved yet.
  await fs.writeFile(path.join(dir, 'README.md'), 'Run npm run test and npm run builds.');
  await sleep(900);
  assert.ok((await fs.readFile(path.join(dir, 'README.md'), 'utf8')).includes('npm run builds'), 'held while paused');
  await writeControl(controlFile, 'resume');
  await sleep(1500);
  assert.ok(events.some((e) => e.event === 'resumed'), 'resumed logged');
  const readme = await fs.readFile(path.join(dir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run build') && !readme.includes('npm run builds'), 'solved after resume');
  await writeControl(controlFile, 'stop');
  const result = await promise;
  assert.strictEqual(result.status, 'stopped');
  assert.strictEqual(result.counts.solved, 1);
  const checkpoint = JSON.parse(await fs.readFile(result.checkpointPath, 'utf8'));
  assert.strictEqual(checkpoint.completed.length, 1, 'checkpoint saved on stop');
  await fs.rm(dir, { recursive: true, force: true });
});

test('control endpoint: allowlist validation and truthful not-running errors', async () => {
  assert.deepStrictEqual(CONTROL_ACTIONS, ['start', 'pause', 'resume', 'stop', 'sync_now', 'scan_now', 'create_pr']);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const bad = await fetch(`${base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'rm -rf /' }) });
    assert.strictEqual(bad.status, 400);
    const traversal = await fetch(`${base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start', hours: 6, repositoryPath: '../outside' }) });
    assert.ok([400, 409].includes(traversal.status), 'path traversal rejected or already running');
    const badHours = await fetch(`${base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'start', hours: 999 }) });
    assert.ok([400, 409].includes(badHours.status));
    const status = await (await fetch(`${base}/api/control/status`)).json();
    assert.strictEqual(typeof status.running, 'boolean');
    if (!status.running) {
      const pause = await fetch(`${base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'pause' }) });
      assert.strictEqual(pause.status, 409, 'pause truthfully refused when not running');
    }
  } finally {
    server.close();
  }
});

test('repository allowlist: only server-discovered repos selectable', async () => {
  const { validateRepositoryPath, discoverRepositories } = await import('./dashboard-server.js');
  assert.ok(validateRepositoryPath('.'), 'root allowed');
  assert.ok(validateRepositoryPath('examples/sample-service'), 'example allowed');
  for (const bad of ['../outside', '/etc', 'C:\\Windows', '--help', '.;rm', 'examples/unknown', 'dashboard', 'node_modules', 'examples/sample-service/../../etc', '']) {
    assert.strictEqual(validateRepositoryPath(bad), null, `rejects ${bad}`);
  }
  assert.ok(discoverRepositories().has('examples/typo-service'));
});
