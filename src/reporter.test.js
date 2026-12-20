import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateReport } from './reporter.js';

async function createTempRepo(files) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reporter-test-'));
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(tempDir, name), content);
  }
  return tempDir;
}

test('generateReport: sample-service style pr_ready result produces correct Markdown', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run demo.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await generateReport(tempDir, false);
  
  assert.strictEqual(result.agent, 'reporter');
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.repositoryPath, tempDir);
  assert.ok(result.markdown.includes('Status: pr_ready'));
  assert.ok(result.markdown.includes('demo'));
  assert.ok(result.markdown.includes('propose_in_pr'));
  assert.ok(result.markdown.includes('Extreme human approval required: no'));
  assert.ok(result.markdown.includes('Open a pull request proposing `npm run demo`'));
  assert.ok(result.markdown.includes('Reporter did not edit any file'));
  assert.ok(result.markdown.includes('No missing script was invented'));
  assert.ok(result.markdown.includes('No target-repository command was run'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('generateReport: typo-service style fix_pending result produces correct Markdown', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run tests.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await generateReport(tempDir, false);
  
  assert.strictEqual(result.status, 'fix_pending');
  assert.ok(result.markdown.includes('Status: fix_pending'));
  assert.ok(result.markdown.includes('npm run tests -> npm run test'));
  assert.ok(result.markdown.includes('planned, not applied'));
  assert.ok(result.markdown.includes('Review the planned change'));
  assert.ok(result.markdown.includes('npm run fix --'));
  assert.ok(result.markdown.includes('Reporter did not edit any file'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('generateReport: clean repository result produces passed status and No action needed', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test and npm run build.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test', build: 'echo build' } })
  });
  
  const result = await generateReport(tempDir, false);
  
  assert.strictEqual(result.status, 'passed');
  assert.ok(result.markdown.includes('Status: passed'));
  assert.ok(result.markdown.includes('Repository is clean. All README npm commands exist.'));
  assert.ok(result.markdown.includes('No action needed.'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('generateReport: invalid repositoryPath returns failed and edits nothing', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const originalReadme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  const originalPkg = await fs.readFile(path.join(tempDir, 'package.json'), 'utf8');
  
  let result = await generateReport(null, false);
  assert.strictEqual(result.status, 'failed');
  assert.ok(result.error.includes('Invalid repositoryPath'));
  
  result = await generateReport('.', false);
  assert.notStrictEqual(result.status, 'failed');
  assert.ok(!result.error);
  
  result = await generateReport('nonexistent-dir', false);
  assert.strictEqual(result.status, 'failed');
  
  // File instead of folder
  const tempFile = path.join(os.tmpdir(), `nightshift-rep-${Date.now()}.txt`);
  await fs.writeFile(tempFile, 'x');
  result = await generateReport(tempFile, false);
  assert.strictEqual(result.status, 'failed');
  await fs.rm(tempFile, { force: true });
  
  // Unsafe traversal
  result = await generateReport('../outside', false);
  assert.strictEqual(result.status, 'failed');
  
  // Verify no files were edited
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  const pkg = await fs.readFile(path.join(tempDir, 'package.json'), 'utf8');
  assert.strictEqual(readme, originalReadme);
  assert.strictEqual(pkg, originalPkg);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('generateReport: JSON output contains all required fields', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run demo.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await generateReport(tempDir, true);
  
  assert.strictEqual(result.agent, 'reporter');
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.repositoryPath, tempDir);
  assert.ok(typeof result.headline === 'string' && result.headline.length > 0);
  assert.ok(typeof result.nextAction === 'string' && result.nextAction.length > 0);
  assert.ok(typeof result.summary === 'object');
  assert.strictEqual(result.summary.missingCommands.length, 1);
  assert.strictEqual(result.summary.missingCommands[0], 'demo');
  assert.strictEqual(result.summary.safeAutoFix, 0);
  assert.strictEqual(result.summary.proposeInPr, 1);
  assert.strictEqual(result.summary.needsHuman, 0);
  assert.strictEqual(result.summary.plannedChanges, 0);
  assert.strictEqual(result.summary.appliedChanges, 0);
  assert.ok(typeof result.markdown === 'string' && result.markdown.length > 0);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('generateReport: typo-service JSON has fix_pending with correct summary', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run tests.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await generateReport(tempDir, true);
  
  assert.strictEqual(result.status, 'fix_pending');
  assert.strictEqual(result.summary.missingCommands.length, 1);
  assert.strictEqual(result.summary.missingCommands[0], 'tests');
  assert.strictEqual(result.summary.safeAutoFix, 1);
  assert.strictEqual(result.summary.needsHuman, 0);
  assert.strictEqual(result.summary.plannedChanges, 1);
  assert.strictEqual(result.summary.appliedChanges, 0);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('generateReport: Reporter never edits README.md or package.json', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run tests.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const originalReadme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  const originalPkg = await fs.readFile(path.join(tempDir, 'package.json'), 'utf8');
  
  await generateReport(tempDir, false);
  
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  const pkg = await fs.readFile(path.join(tempDir, 'package.json'), 'utf8');
  
  assert.strictEqual(readme, originalReadme);
  assert.strictEqual(pkg, originalPkg);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('generateReport: Reporter uses Fixer dry-run only, appliedChanges is 0', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run tests.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const result = await generateReport(tempDir, false);
  
  assert.strictEqual(result.summary.appliedChanges, 0);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('generateReport: failed Scout input produces failed report with error message', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test.',
    'package.json': 'invalid json'
  });
  
  const result = await generateReport(tempDir, false);
  
  assert.strictEqual(result.status, 'failed');
  assert.ok(result.markdown.includes('Error:'));
  assert.ok(result.error);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});
