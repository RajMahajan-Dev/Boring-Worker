import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { verifyRepository } from './verifier.js';

async function createTempRepo(files) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'verifier-test-'));
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(tempDir, name), content);
  }
  return tempDir;
}

test('verifyRepository: sample-service style demo task returns pr_ready, no human gate', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run demo.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await verifyRepository(tempDir, false);
  
  assert.strictEqual(result.agent, 'verifier');
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.repositoryPath, tempDir);
  assert.strictEqual(result.checks.readmeCommandsExist, false);
  assert.strictEqual(result.checks.safeFixPending, false);
  assert.strictEqual(result.checks.humanDecisionRequired, false);
  assert.strictEqual(result.checks.prProposalPending, true);
  assert.strictEqual(result.checks.tests.status, 'not_run');
  assert.strictEqual(result.missingCommands.length, 1);
  assert.strictEqual(result.missingCommands[0], 'demo');
  assert.strictEqual(result.summary.proposeInPr, 1);
  assert.strictEqual(result.summary.needsHuman, 0);
  assert.strictEqual(result.summary.safeAutoFix, 0);
  assert.ok(result.message.includes('pull request'));
  assert.ok(result.message.includes('demo'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: typo-service style tests task returns fix_pending', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run tests.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await verifyRepository(tempDir, false);
  
  assert.strictEqual(result.status, 'fix_pending');
  assert.strictEqual(result.checks.readmeCommandsExist, false);
  assert.strictEqual(result.checks.safeFixPending, true);
  assert.strictEqual(result.checks.humanDecisionRequired, false);
  assert.strictEqual(result.missingCommands.length, 1);
  assert.strictEqual(result.missingCommands[0], 'tests');
  assert.strictEqual(result.summary.safeAutoFix, 1);
  assert.strictEqual(result.summary.needsHuman, 0);
  assert.ok(result.message.includes('safe fix'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: after Fixer applies tests -> test, Verifier returns passed', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run test.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await verifyRepository(tempDir, false);
  
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.checks.readmeCommandsExist, true);
  assert.strictEqual(result.checks.safeFixPending, false);
  assert.strictEqual(result.checks.humanDecisionRequired, false);
  assert.strictEqual(result.missingCommands.length, 0);
  assert.strictEqual(result.summary.total, 0);
  assert.ok(result.message.includes('No action needed'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: clean repository with no missing commands returns passed', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test and npm run build.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test', build: 'echo build' } })
  });
  
  const result = await verifyRepository(tempDir, false);
  
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.checks.readmeCommandsExist, true);
  assert.strictEqual(result.missingCommands.length, 0);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: invalid repositoryPath returns failed and edits nothing', async () => {
  let result = await verifyRepository(null, false);
  assert.strictEqual(result.status, 'failed');
  assert.ok(result.error.includes('Invalid repositoryPath'));
  
  result = await verifyRepository('.', false);
  assert.notStrictEqual(result.status, 'failed');
  assert.ok(!result.error);
  
  result = await verifyRepository('nonexistent-dir', false);
  assert.strictEqual(result.status, 'failed');
  
  // File instead of folder
  const tempFile = path.join(os.tmpdir(), `nightshift-ver-${Date.now()}.txt`);
  await fs.writeFile(tempFile, 'x');
  result = await verifyRepository(tempFile, false);
  assert.strictEqual(result.status, 'failed');
  await fs.rm(tempFile, { force: true });
  
  // Unsafe traversal
  result = await verifyRepository('../outside', false);
  assert.strictEqual(result.status, 'failed');
});

test('verifyRepository: never edits README.md or package.json', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run tests.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const originalReadme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  const originalPkg = await fs.readFile(path.join(tempDir, 'package.json'), 'utf8');
  
  await verifyRepository(tempDir, false);
  
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  const pkg = await fs.readFile(path.join(tempDir, 'package.json'), 'utf8');
  
  assert.strictEqual(readme, originalReadme);
  assert.strictEqual(pkg, originalPkg);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: without --run-tests, tests.status is not_run and no target command runs', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const result = await verifyRepository(tempDir, false);
  
  assert.strictEqual(result.checks.tests.status, 'not_run');
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: with --run-tests and passing test, tests.status is passed', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const result = await verifyRepository(tempDir, true);
  
  assert.strictEqual(result.checks.tests.status, 'passed');
  assert.strictEqual(result.checks.tests.exitCode, 0);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: with --run-tests and path containing spaces, tests.status is passed', async () => {
  const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'verifier test space-'));
  const tempDir = path.join(parentDir, 'sub dir with spaces');
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(path.join(tempDir, 'README.md'), 'Use npm run test.');
  await fs.writeFile(path.join(tempDir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  
  const result = await verifyRepository(tempDir, true);
  
  assert.strictEqual(result.checks.tests.status, 'passed');
  assert.strictEqual(result.checks.tests.exitCode, 0);
  
  await fs.rm(parentDir, { recursive: true, force: true });
});

test('verifyRepository: with --run-tests and failing test, status is failed', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test.',
    'package.json': JSON.stringify({ scripts: { test: 'node -e "process.exit(1)"' } })
  });
  
  const result = await verifyRepository(tempDir, true);
  
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.checks.tests.status, 'failed');
  assert.notStrictEqual(result.checks.tests.exitCode, 0);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: with --run-tests and no test script, tests.status is not_available', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js' } })
  });
  
  const result = await verifyRepository(tempDir, true);
  
  assert.strictEqual(result.checks.tests.status, 'not_available');
  assert.strictEqual(result.checks.tests.exitCode, null);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('verifyRepository: multiple missing commands with mixed decisions', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run tests and npm run demo and npm run deploy.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const result = await verifyRepository(tempDir, false);
  
  // tests -> safe_auto_fix, demo -> propose_in_pr, deploy -> extreme_human_approval
  // Overall blocked only because of the extreme risky command
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.checks.humanDecisionRequired, true);
  assert.strictEqual(result.checks.safeFixPending, true);
  assert.strictEqual(result.missingCommands.length, 3);
  assert.ok(result.missingCommands.includes('tests'));
  assert.ok(result.missingCommands.includes('demo'));
  assert.ok(result.missingCommands.includes('deploy'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});
