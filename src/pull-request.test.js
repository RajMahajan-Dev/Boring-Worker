import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runPipeline } from './pipeline.js';
import { runContinuous } from './continuous.js';

const git = (args, cwd) => new Promise((resolve, reject) => {
  execFile('git', args, { cwd }, (e, stdout, stderr) => e ? reject(new Error(stderr || e.message)) : resolve(String(stdout).trim()));
});

async function gitRepo(readme, scripts) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-test-'));
  const dir = path.join(base, 'repo');
  const remote = path.join(base, 'remote.git');
  await fs.mkdir(dir);
  await git(['init', '--bare', remote], base);
  await git(['init', '-b', 'main'], dir);
  await git(['config', 'user.email', 'test@example.com'], dir);
  await git(['config', 'user.name', 'Night Shift Test'], dir);
  await fs.writeFile(path.join(dir, 'README.md'), readme);
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts }));
  await fs.writeFile(path.join(dir, 'LICENSE'), 'MIT');
  await fs.writeFile(path.join(dir, '.gitignore'), '.env\nnode_modules/\nlogs/\n');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'init'], dir);
  await git(['remote', 'add', 'origin', remote], dir);
  await git(['push', '-u', 'origin', 'main'], dir);
  // Mock gh as a Node script: run() invokes .js via process.execPath, so
  // this works on Windows too (a .sh mock fails there with spawn EFTYPE).
  const ghLog = path.join(base, 'gh.log');
  const gh = path.join(base, 'fake-gh.js');
  await fs.writeFile(gh, `require('node:fs').appendFileSync(${JSON.stringify(ghLog)}, process.argv.slice(2).join(' ') + '\\n');\nconsole.log('https://github.com/example/repo/pull/1');\n`);
  return { base, dir, remote, gh, ghLog };
}

test('PR mode: typo fix lands on nightshift branch, PR created, main untouched', async () => {
  const t = await gitRepo('Use npm run tests.', { test: 'node --test' });
  const result = await runPipeline(t.dir, { createPr: true, ghCommand: t.gh, logDir: path.join(t.base, 'logs') });
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.pullRequest.status, 'pr_created');
  assert.ok(result.pullRequest.branch.startsWith('nightshift/'));
  assert.strictEqual(await git(['rev-parse', '--abbrev-ref', 'HEAD'], t.dir), 'main');
  assert.ok((await fs.readFile(path.join(t.dir, 'README.md'), 'utf8')).includes('npm run tests'), 'main README unchanged');
  const branchReadme = await git(['show', `${result.pullRequest.branch}:README.md`], t.dir);
  assert.ok(branchReadme.includes('npm run test') && !branchReadme.includes('npm run tests'));
  const ghArgs = await fs.readFile(t.ghLog, 'utf8');
  assert.ok(ghArgs.includes('pr create') && ghArgs.includes(result.pullRequest.branch));
  await fs.rm(t.base, { recursive: true, force: true });
});

test('PR mode: unknown demo proposed in PR with report file, not blocked, no invented script', async () => {
  const t = await gitRepo('Use npm run demo.', { dev: 'node index.js' });
  const result = await runPipeline(t.dir, { createPr: true, ghCommand: t.gh, logDir: path.join(t.base, 'logs') });
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.summary.proposeInPr, 1);
  assert.strictEqual(result.summary.needsHuman, 0);
  assert.strictEqual(result.pullRequest.status, 'pr_created');
  const report = await git(['show', `${result.pullRequest.branch}:nightshift-report.md`], t.dir);
  assert.ok(report.includes('propose_in_pr'));
  const pkg = await git(['show', `${result.pullRequest.branch}:package.json`], t.dir);
  assert.ok(!pkg.includes('demo'), 'no demo script invented');
  await fs.rm(t.base, { recursive: true, force: true });
});

test('PR mode: gh unavailable keeps branch/commit local with exact command', async () => {
  const t = await gitRepo('Use npm run tests.', { test: 'node --test' });
  const result = await runPipeline(t.dir, { createPr: true, ghCommand: path.join(t.base, 'no-such-gh'), logDir: path.join(t.base, 'logs') });
  assert.strictEqual(result.pullRequest.status, 'branch_pushed_pr_pending');
  assert.ok(result.pullRequest.command.includes('pr create'));
  assert.ok(result.pullRequest.commit);
  await fs.rm(t.base, { recursive: true, force: true });
});

test('PR mode: gh spawn failure (EFTYPE/ENOENT) falls back, never throws', async () => {
  const t = await gitRepo('Use npm run tests.', { test: 'node --test' });
  // A non-executable script file: spawn EFTYPE on Windows, EACCES on Linux.
  const badGh = path.join(t.base, 'fake-gh.sh');
  await fs.writeFile(badGh, '#!/bin/sh\necho should-not-run\n', { mode: 0o644 });
  const result = await runPipeline(t.dir, { createPr: true, ghCommand: badGh, logDir: path.join(t.base, 'logs') });
  assert.strictEqual(result.pullRequest.status, 'branch_pushed_pr_pending');
  assert.ok(result.pullRequest.command.includes('pr create'));
  assert.ok(result.pullRequest.commit);
  assert.ok(result.pullRequest.error.includes('gh pr create failed'));
  await fs.rm(t.base, { recursive: true, force: true });
});

test('continuous PR mode: safe typo solved on branch, PR created once', async () => {
  const t = await gitRepo('Use npm run tests.', { test: 'node --test' });
  const result = await runContinuous({
    repositoryPath: t.dir, createPr: true, ghCommand: t.gh, durationMs: 0, quiet: true,
    runsDir: path.join(t.base, 'runs'), logsDir: path.join(t.base, 'logs')
  });
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.counts.solved, 1);
  assert.strictEqual(result.pullRequest.status, 'pr_created');
  assert.strictEqual(await git(['rev-parse', '--abbrev-ref', 'HEAD'], t.dir), 'main');
  await fs.rm(t.base, { recursive: true, force: true });
});

test('extreme risky command is the only human gate', async () => {
  const t = await gitRepo('Use npm run deploy and npm run demo.', { dev: 'x' });
  const result = await runPipeline(t.dir, { logDir: path.join(t.base, 'logs') });
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.summary.extremeHumanApproval, 1);
  assert.strictEqual(result.summary.proposeInPr, 1);
  assert.ok(result.spokenSummary.includes('Extreme case'));
  await fs.rm(t.base, { recursive: true, force: true });
});

test('continuous PR report while watching: reporter thought, watching label, real PR URL, simple file:line', async () => {
  const t = await gitRepo('Use npm run tests and npm run demo.', { test: 'node --test' });
  const brain = {
    enabled: true, available: true, model: 'stub-model', host: 'stub://ollama', required: true,
    async ensure() { return true; },
    async think({ agent }) {
      return { ok: true, agent, model: 'stub-model', thought: `${agent} thought`, decision: 'accepted', confidence: 0.9,
        summary: agent === 'reporter' ? 'Marigold fixed tests and proposed demo for maintainer review.' : null,
        tasks: agent === 'triager' ? [{ command: 'tests', decision: 'safe_auto_fix', targetScript: 'test', reason: 'typo', thought: 'tests is typo of test' },
          { command: 'demo', decision: 'propose_in_pr', targetScript: null, reason: 'unknown', thought: 'demo unknown' }] : [] };
    }
  };
  const promise = runContinuous({
    repositoryPath: t.dir, createPr: true, ghCommand: t.gh, durationMs: 4000, quiet: true, aiBrain: brain, sync: false, env: {},
    runsDir: path.join(t.base, 'runs'), logsDir: path.join(t.base, 'logs')
  });
  // While watching, the PR report file must say watching, not Finished.
  let watchingReport = '';
  for (let i = 0; i < 40 && !watchingReport.includes('Watching until:'); i++) {
    await new Promise((r) => setTimeout(r, 250));
    const branches = await git(['branch', '--list', 'nightshift/*'], t.dir).catch(() => '');
    const branch = branches.replace('*', '').trim().split('\n')[0]?.trim();
    if (branch) watchingReport = await git(['show', `${branch}:nightshift-report.md`], t.dir).catch(() => '');
  }
  assert.ok(watchingReport.includes('Watching until:'), 'initial PR report labels watching');
  assert.ok(watchingReport.includes('Initial queue finished'));
  assert.ok(!watchingReport.includes('{{PR_URL}}'));
  assert.ok(watchingReport.includes('reporter'), 'reporter thought in initial PR report');
  const result = await promise;
  assert.strictEqual(result.status, 'pr_ready');
  assert.ok(result.pullRequest.prUrl.includes('/pull/1'));
  assert.ok(result.markdown.includes(result.pullRequest.prUrl));
  assert.ok(!result.markdown.includes('{{PR_URL}}'));
  assert.ok(result.markdown.includes('### What was fixed'));
  assert.ok(result.markdown.includes('README.md:1'));
  assert.ok(result.aiThoughts.some((x) => x.agent === 'reporter'));
  const body = await fs.readFile(result.pullRequest.bodyPath, 'utf8');
  assert.ok(body.includes('### What maintainer must decide'));
  assert.ok(!body.includes('{{PR_URL}}'));
  assert.ok(!body.includes('npm run Broken'));
  await fs.rm(t.base, { recursive: true, force: true });
});
