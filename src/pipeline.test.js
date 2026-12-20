import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runPipeline } from './pipeline.js';
import { parseCliArgs } from './nightshift-cli.js';

async function createTempRepo(files) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeline-test-'));
  for (const [name, content] of Object.entries(files)) {
    const fullPath = path.join(tempDir, name);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
  }
  return tempDir;
}

test('parseCliArgs: parses valid options correctly', () => {
  const parsed = parseCliArgs(['examples/sample-service', '--apply-safe', '--run-tests', '--json', '--out', 'reports/test.md']);
  assert.strictEqual(parsed.repositoryPath, 'examples/sample-service');
  assert.strictEqual(parsed.applySafe, true);
  assert.strictEqual(parsed.runTests, true);
  assert.strictEqual(parsed.json, true);
  assert.strictEqual(parsed.out, 'reports/test.md');
  assert.strictEqual(parsed.error, null);
});

test('parseCliArgs: rejects unknown options', () => {
  const parsed = parseCliArgs(['examples/sample-service', '--unknown-flag']);
  assert.notStrictEqual(parsed.error, null);
});

test('parseCliArgs: rejects path traversal in --out', () => {
  const parsed = parseCliArgs(['examples/sample-service', '--out', '../escape.md']);
  assert.notStrictEqual(parsed.error, null);
  
  const parsedAbsolute = parseCliArgs(['examples/sample-service', '--out', '/absolute/path.md']);
  assert.notStrictEqual(parsedAbsolute.error, null);
});

test('runPipeline: sample-service style pipeline returns pr_ready with 5-agent timeline', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run demo.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await runPipeline(tempDir, { applySafe: false, runTests: false });
  
  assert.strictEqual(result.agent, 'nightshift');
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.mode, 'dry-run');
  assert.strictEqual(result.timeline.length, 5);
  
  const expectedAgents = ['scout', 'triager', 'fixer', 'verifier', 'reporter'];
  const expectedStatuses = ['completed', 'completed', 'pr_ready', 'completed', 'pr_ready'];
  for (let i = 0; i < 5; i++) {
    assert.strictEqual(result.timeline[i].agent, expectedAgents[i]);
    assert.strictEqual(result.timeline[i].status, expectedStatuses[i]);
    assert.ok(result.timeline[i].startedAt);
    assert.ok(result.timeline[i].finishedAt);
    assert.ok(typeof result.timeline[i].durationMs === 'number');
    assert.ok(result.timeline[i].summary);
  }
  
  // Timeline statuses match each agent's own result status.
  assert.strictEqual(result.timeline[0].status, 'completed');
  assert.strictEqual(result.timeline[1].status, 'completed');
  assert.strictEqual(result.timeline[2].status, 'pr_ready');
  assert.strictEqual(result.timeline[4].status, 'pr_ready');
  
  assert.strictEqual(result.summary.proposeInPr, 1);
  assert.strictEqual(result.summary.needsHuman, 0);
  assert.strictEqual(result.summary.appliedChanges, 0);
  assert.ok(result.markdown.includes('Agent timeline'));
  assert.ok(result.markdown.includes('pull request'));
  assert.ok(result.spokenSummary.includes('pull request'));
  assert.ok(!result.spokenSummary.includes('human must decide'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('runPipeline: typo-service style dry-run returns fix_pending, plans 1, applied 0', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run tests.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await runPipeline(tempDir, { applySafe: false, runTests: false });
  
  assert.strictEqual(result.status, 'fix_pending');
  assert.strictEqual(result.summary.plannedChanges, 1);
  assert.strictEqual(result.summary.appliedChanges, 0);
  
  // Verify README was not edited
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run tests'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('runPipeline: temporary typo repository with applySafe returns passed, applies 1 change', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run tests.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const result = await runPipeline(tempDir, { applySafe: true, runTests: false });
  
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.summary.appliedChanges, 1);
  assert.ok(result.markdown.includes('Applied changes: 1'));
  
  // Verify README was updated
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run test'));
  assert.ok(!readme.includes('npm run tests'));
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('runPipeline: propose_in_pr task with applySafe remains pr_ready and edits nothing', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run dev and npm run demo.',
    'package.json': JSON.stringify({ scripts: { dev: 'node index.js', test: 'node --test' } })
  });
  
  const originalReadme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  
  const result = await runPipeline(tempDir, { applySafe: true, runTests: false });
  
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.summary.appliedChanges, 0);
  
  const readme = await fs.readFile(path.join(tempDir, 'README.md'), 'utf8');
  assert.strictEqual(readme, originalReadme);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('runPipeline: clean repository returns passed with no action needed', async () => {
  const tempDir = await createTempRepo({
    'README.md': 'Use npm run test and npm run build.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test', build: 'echo build' } })
  });
  
  const result = await runPipeline(tempDir, { applySafe: false, runTests: false });
  
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.summary.missingCommands.length, 0);
  
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('runPipeline: invalid repositoryPath returns failed result', async () => {
  let error = null;
  try {
    await runPipeline('nonexistent-repo-path', {});
  } catch (err) {
    error = err;
  }
  assert.ok(error);
  assert.ok(error.message.includes('Invalid repositoryPath') || error.message.includes('must be an existing directory'));
});

test('runPipeline: root dot is valid', async () => {
  const result = await runPipeline('.', { applySafe: false, runTests: false, ai: 'off' });
  assert.notStrictEqual(result.status, 'failed');
  assert.ok(result.timeline.length === 5);
  assert.ok(result.timeline.some(e => e.agent === 'reporter'));
  for (const e of result.timeline) {
    assert.ok(['completed', 'no_action', 'passed', 'dry_run', 'fix_pending', 'pr_ready'].includes(e.status), `${e.agent}: ${e.status}`); // seeded live test tasks make root fix_pending until Marigold PR merges
  }
});

test('runPipeline: --out writes Markdown report inside project folder', async () => {
  const tempRepo = await createTempRepo({
    'README.md': 'Use npm run demo.',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } })
  });
  
  const outFilePath = 'reports/test-sample-report.md';
  const resolvedOut = path.resolve(outFilePath);
  
  const result = await runPipeline(tempRepo, { applySafe: false, runTests: false, out: outFilePath });
  
  assert.strictEqual(result.reportPath, outFilePath);
  
  const writtenContent = await fs.readFile(resolvedOut, 'utf8');
  assert.ok(writtenContent.includes('Marigold Report'));
  assert.ok(writtenContent.includes('Agent timeline'));
  
  // Clean up written report and temp repo
  await fs.rm(resolvedOut, { force: true });
  await fs.rm(tempRepo, { recursive: true, force: true });
});
