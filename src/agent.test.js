import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractCommands, scoutRepository } from './agent.js';

test('extractCommands normalizes and extracts commands', () => {
  const content = 'Run `npm run dev`, `npm run demo`, `npm test`, and `npm start`. Also duplicate `npm run dev`.';
  const cmds = extractCommands(content);
  assert.deepStrictEqual(cmds.sort(), ['dev', 'demo', 'test', 'start'].sort());
});

test('scoutRepository finds missing commands and handles existing ones', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scout-test-'));
  
  await fs.writeFile(path.join(tempDir, 'README.md'), 'Use npm run dev, npm run demo, npm test, and npm start.');
  await fs.writeFile(path.join(tempDir, 'package.json'), JSON.stringify({
    scripts: {
      dev: 'node index.js',
      test: 'node --test',
      start: 'node index.js'
    }
  }));

  const result = await scoutRepository(tempDir);
  assert.deepStrictEqual(result.missing, ['demo']);

  await fs.rm(tempDir, { recursive: true, force: true });
});

test('scoutRepository handles missing README.md', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scout-test-'));
  await fs.writeFile(path.join(tempDir, 'package.json'), '{}');

  await assert.rejects(async () => {
    await scoutRepository(tempDir);
  }, /Missing README\.md/);

  await fs.rm(tempDir, { recursive: true, force: true });
});

test('scoutRepository handles missing package.json', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scout-test-'));
  await fs.writeFile(path.join(tempDir, 'README.md'), 'npm run dev');

  await assert.rejects(async () => {
    await scoutRepository(tempDir);
  }, /Missing package\.json/);

  await fs.rm(tempDir, { recursive: true, force: true });
});

test('scoutRepository handles invalid package.json', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scout-test-'));
  await fs.writeFile(path.join(tempDir, 'README.md'), 'npm run dev');
  await fs.writeFile(path.join(tempDir, 'package.json'), 'invalid json');

  await assert.rejects(async () => {
    await scoutRepository(tempDir);
  }, /Invalid package\.json/);

  await fs.rm(tempDir, { recursive: true, force: true });
});
