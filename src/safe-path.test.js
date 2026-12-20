import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveRepositoryPath, safeJoinInside, resolveFileInsideRoot, redactForLog } from './safe-path.js';
import { validateRepositoryPath } from './dashboard-server.js';
import { scoutRepository } from './agent.js';

test('safe-path: traversal outside allowed root is rejected', () => {
  const root = process.cwd();
  assert.equal(resolveRepositoryPath('../', { baseDir: root, allowedRoot: root }), null);
  assert.equal(resolveRepositoryPath('../../etc', { baseDir: root, allowedRoot: root }), null);
  assert.equal(safeJoinInside(root, '..', 'secret.txt'), null);
  assert.equal(resolveFileInsideRoot(root, '../secret.md'), null);
  assert.equal(resolveRepositoryPath('bad\0path'), null);
  assert.equal(resolveRepositoryPath(''), null);
  assert.equal(resolveRepositoryPath(null), null);
});

test('safe-path: dashboard validator returns sanitized path or null', () => {
  const sanitized = validateRepositoryPath('.');
  assert.equal(sanitized, process.cwd());
  assert.equal(validateRepositoryPath('../'), null);
  assert.equal(validateRepositoryPath('/etc'), null);
  assert.equal(validateRepositoryPath('..\\..\\windows'), null);
  assert.equal(validateRepositoryPath('node_modules'), null);
});

test('safe-path: absolute other-repo temp path still works for CLI', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'safe-path-repo-'));
  await fs.writeFile(path.join(dir, 'README.md'), 'Run npm run dev');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'x' } }));
  assert.equal(resolveRepositoryPath(dir), dir);
  const scout = await scoutRepository(dir);
  assert.deepEqual(scout.missing, []);
  assert.equal(safeJoinInside(dir, 'README.md'), path.join(dir, 'README.md'));
  assert.equal(safeJoinInside(dir, '..', 'README.md'), null);
});

test('safe-path: log redaction removes secrets and home paths', () => {
  const out = redactForLog('token=abc123 Bearer xyz /home/raj/repo C:\\Users\\raj\\repo');
  assert.ok(!out.includes('abc123'));
  assert.ok(!out.includes('xyz'));
  assert.ok(!out.includes('/home/raj'));
  assert.ok(!out.includes('Users\\raj'));
});

test('safe-path: log redaction keeps task event names intact', () => {
  assert.equal(redactForLog('task_started - Task tests: safe_auto_fix.'), 'task_started - Task tests: safe_auto_fix.');
  assert.equal(redactForLog('task_completed - Solved.'), 'task_completed - Solved.');
  const secret = 'sk-' + 'a'.repeat(20);
  assert.ok(!redactForLog(`key ${secret} end`).includes(secret));
});
