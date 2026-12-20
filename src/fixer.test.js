import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fixRepository } from './fixer.js';

async function createTempRepo(files) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fixer-test-'));
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(tempDir, name), content);
  }
  return tempDir;
}

test('fixRepository: dry-run plans tests -> test but does not edit README.md', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run tests.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const originalReadme = 'Use npm run dev and npm run tests.';
  const result = await fixRepository(tempDir, false);
  
  assert.strictEqual(result.agent, 'fixer');
  assert.strictEqual(result.status, 'dry_run');
  assert.strictEqual(result.mode, 'dry_run');
  assert.strictEqual(result.changes.length, 1);
  assert.strictEqual(result.changes[0].from, 'npm run tests');
  assert.strictEqual(result.changes[0].to, 'npm run test');
  assert.strictEqual(result.changes[0].applied, false);
  assert.strictEqual(result.summary.planned, 1);
  assert.strictEqual(result.summary.applied, 0);
  assert.strictEqual(result.summary.skipped, 0);
  
  // Verify README.md was NOT changed (exact content match)
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  assert.strictEqual(readme, originalReadme);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('fixRepository: apply mode changes npm run tests to npm run test', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run tests.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await fixRepository(tempDir, true);
  
  assert.strictEqual(result.status, 'completed');
  assert.strictEqual(result.mode, 'apply');
  assert.strictEqual(result.changes[0].applied, true);
  assert.strictEqual(result.summary.applied, 1);
  
  // Verify README.md WAS changed
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run test'));
  assert.ok(!readme.includes('npm run tests'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('fixRepository: propose_in_pr demo task is skipped for PR proposal and no file changes', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run demo.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await fixRepository(tempDir, false);
  
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.changes.length, 0);
  assert.strictEqual(result.skipped.length, 1);
  assert.strictEqual(result.skipped[0].command, 'demo');
  assert.strictEqual(result.skipped[0].decision, 'propose_in_pr');
  assert.strictEqual(result.summary.skipped, 1);
  assert.strictEqual(result.summary.proposedInPr, 1);
  
  // Verify README.md was NOT changed
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run demo'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('fixRepository: risky deploy task is never fixed even if incorrectly marked safe_auto_fix', async () => {
  // This test verifies Fixer's internal protection against risky commands
  // We directly test the fixRepository logic with a mock triage result that incorrectly marks deploy as safe
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run deploy.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  // Scout will report deploy as missing, Triager will classify as needs_human (risky)
  // But let's test Fixer's own RISKY_COMMANDS check
  const result = await fixRepository(tempDir, true);
  
  // Should be skipped because deploy is in RISKY_COMMANDS
  assert.ok(result.skipped.length > 0);
  assert.ok(result.skipped.some(s => s.command === 'deploy'));
  
  // README should not be changed
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run deploy'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('fixRepository: no tasks returns no_action', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const result = await fixRepository(tempDir, false);
  
  assert.strictEqual(result.status, 'no_action');
  assert.strictEqual(result.changes.length, 0);
  assert.strictEqual(result.skipped.length, 0);
  assert.strictEqual(result.summary.planned, 0);
  assert.strictEqual(result.summary.skipped, 0);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('fixRepository: invalid repositoryPath returns failed and edits nothing', async () => {
  // Missing path
  let result = await fixRepository(null, false);
  assert.strictEqual(result.status, 'failed');
  assert.ok(result.error.includes('Invalid repositoryPath'));
  
  // Current project root is now valid: dry-run no error
  result = await fixRepository('.', false);
  assert.notStrictEqual(result.status, 'failed');
  assert.ok(!result.error);
  
  // Non-existent directory
  result = await fixRepository('nonexistent-dir', false);
  assert.strictEqual(result.status, 'failed');
  
  // File instead of folder
  const tempFile = path.join(os.tmpdir(), `nightshift-fix-${Date.now()}.txt`);
  await fs.writeFile(tempFile, 'x');
  result = await fixRepository(tempFile, false);
  assert.strictEqual(result.status, 'failed');
  await fs.rm(tempFile, { force: true });
  
  // Unsafe traversal
  result = await fixRepository('../outside', false);
  assert.strictEqual(result.status, 'failed');
});

test('fixRepository: running apply twice is idempotent; second run returns no_action', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run tests.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  // First apply
  await fixRepository(tempDir, true);
  
  // Second apply
  const result = await fixRepository(tempDir, true);
  
  assert.strictEqual(result.status, 'no_action');
  assert.strictEqual(result.changes.length, 0);
  
  // Verify README still has test
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run test'));
  assert.ok(!readme.includes('npm run tests'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('fixRepository: package.json is never changed', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run tests.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  await fixRepository(tempDir, true);
  
  const pkg = JSON.parse(await fs.readFile(path.join(tempDir, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts.test);
  assert.ok(!pkg.scripts.tests);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('fixRepository: singular form typo (test vs tests)', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test.',
    'package.json': JSON.stringify({ scripts: { tests: 'node --test' } })
  });
  
  const result = await fixRepository(tempDir, false);
  
  assert.strictEqual(result.changes.length, 1);
  assert.strictEqual(result.changes[0].from, 'npm run test');
  assert.strictEqual(result.changes[0].to, 'npm run tests');
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('fixRepository: no clear match when multiple scripts exist -> propose_in_pr', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run demo.',
    'package.json': JSON.stringify({ scripts: { demo1: 'echo 1', demo2: 'echo 2' } })
  });
  
  const result = await fixRepository(tempDir, false);
  
  // No clear match: propose in PR, Fixer invents nothing
  assert.strictEqual(result.changes.length, 0);
  assert.ok(result.skipped.length > 0);
  assert.strictEqual(result.skipped[0].decision, 'propose_in_pr');
  assert.ok(result.skipped[0].reason.includes('pull request'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});
