import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runContinuous } from './continuous.js';
import { finalizePullRequest, preparePrBranch } from './pull-request.js';
import { parsePorcelainLine } from './git-sync.js';

function git(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd }, (err, stdout, stderr) => err ? reject(new Error(`${args.join(' ')}: ${stderr}`)) : resolve(String(stdout).trim()));
  });
}

async function setupRepos() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-test-'));
  const bare = path.join(base, 'remote.git');
  await git(['init', '--bare', '-b', 'main', bare], base);
  const seed = path.join(base, 'seed');
  await git(['clone', bare, seed], base);
  await git(['config', 'user.email', 'test@example.com'], seed);
  await git(['config', 'user.name', 'Test'], seed);
  await git(['checkout', '-b', 'main'], seed).catch(() => {});
  await fs.writeFile(path.join(seed, 'README.md'), '# Demo\nRun npm run test.\n');
  await fs.writeFile(path.join(seed, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  await git(['add', '.'], seed);
  await git(['commit', '-m', 'initial'], seed);
  await git(['push', 'origin', 'main'], seed);

  const worker = path.join(base, 'worker');
  await git(['clone', bare, worker], base);
  await git(['config', 'user.email', 'marigold@example.com'], worker);
  await git(['config', 'user.name', 'Marigold'], worker);
  const pusher = path.join(base, 'pusher');
  await git(['clone', bare, pusher], base);
  await git(['config', 'user.email', 'dev@example.com'], pusher);
  await git(['config', 'user.name', 'Dev'], pusher);
  return { base, bare, worker, pusher };
}

async function pushTypo(pusher) {
  await fs.writeFile(path.join(pusher, 'README.md'), '# Demo\nRun npm run test and npm run tests.\n');
  await git(['add', 'README.md'], pusher);
  await git(['commit', '-m', 'docs: add tests command'], pusher);
  await git(['push', 'origin', 'main'], pusher);
}

test('auto-sync: remote README typo is fetched, solved, PR branch pushed by itself', async () => {
  const { base, worker, pusher } = await setupRepos();
  const events = [];
  const brain = {
    enabled: true, available: true, model: 'stub', host: 'stub', calls: [],
    async ensure() { return true; },
    async think({ agent, context }) {
      this.calls.push(agent);
      const cmd = context?.command;
      return { ok: true, agent, model: 'stub', thought: `${agent} stub thought`, confidence: 0.9, summary: null,
        decision: cmd ? 'safe_auto_fix' : 'accepted',
        tasks: cmd ? [{ command: cmd, decision: 'safe_auto_fix', targetScript: cmd.replace(/s$/, ''), reason: 'stub typo' }] : [] };
    }
  };
  const promise = runContinuous({
    repositoryPath: worker, createPr: true, durationMs: 7000, quiet: true,
    heartbeatMs: 300, debounceMs: 50, syncMs: 300,
    runsDir: path.join(base, 'runs'), logsDir: path.join(base, 'logs'),
    aiBrain: brain, ghCommand: path.join(base, 'no-such-gh'),
    onEvent: (e) => events.push(e)
  });
  await new Promise((r) => setTimeout(r, 1200));
  await pushTypo(pusher);
  const result = await promise;

  assert.ok(events.some((e) => e.event === 'remote_update'), 'remote_update logged');
  assert.strictEqual(result.counts.solved, 1, 'remote typo solved one by one');
  assert.ok(result.aiThoughts.map((t) => t.agent).includes('triager'), 'AI chain ran for remote task');
  // PR branch exists locally and was pushed to the bare remote; gh absent
  // -> exact finish command returned, main never pushed by agents.
  assert.ok(result.pullRequest, 'pull request step ran by itself');
  assert.ok(['branch_pushed_pr_pending', 'branch_prepared'].includes(result.pullRequest.status), result.pullRequest.status);
  assert.ok(result.pullRequest.command.includes('gh') || result.pullRequest.command.includes('pr create'), result.pullRequest.command);
  const remoteBranches = await git(['branch', '-r'], worker);
  assert.ok(remoteBranches.includes('origin/nightshift/'), remoteBranches);
  const branchReadme = await git(['show', `${result.pullRequest.branch}:README.md`], worker);
  assert.ok(!branchReadme.includes('npm run tests'), 'fix committed on PR branch');
  const mainReadme = await git(['show', 'origin/main:README.md'], worker);
  assert.ok(mainReadme.includes('npm run tests'), 'main untouched by agents');
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

test('auto-sync: dirty user tree blocks sync, nothing overwritten', async () => {
  const { base, worker, pusher } = await setupRepos();
  await pushTypo(pusher); // remote ahead before start
  await fs.writeFile(path.join(worker, 'my-notes.txt'), 'user work in progress\n');
  const events = [];
  const result = await runContinuous({
    repositoryPath: worker, createPr: true, durationMs: 1500, quiet: true,
    heartbeatMs: 300, debounceMs: 50, syncMs: 300,
    runsDir: path.join(base, 'runs'), logsDir: path.join(base, 'logs'),
    ai: 'off', ghCommand: path.join(base, 'no-such-gh'),
    onEvent: (e) => events.push(e)
  });
  assert.ok(events.some((e) => e.event === 'sync_blocked'), 'sync_blocked logged');
  assert.strictEqual(await fs.readFile(path.join(worker, 'my-notes.txt'), 'utf8'), 'user work in progress\n');
  const readme = await fs.readFile(path.join(worker, 'README.md'), 'utf8');
  assert.ok(!readme.includes('npm run tests'), 'remote change not pulled over dirty tree');
  assert.strictEqual(result.counts.solved, 0);
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

test('pr: existing PR is updated, not duplicated (mock gh)', async () => {
  const { base, worker } = await setupRepos();
  const stateFile = path.join(base, 'gh-state.json');
  await fs.writeFile(stateFile, JSON.stringify({ creates: 0 }));
  const mockGh = path.join(base, 'mock-gh.js');
  await fs.writeFile(mockGh, `
import fs from 'node:fs';
const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'pr' && args[1] === 'list') {
  console.log(JSON.stringify(state.creates ? [{ url: 'https://example.com/pr/1' }] : []));
} else if (args[0] === 'pr' && args[1] === 'create') {
  state.creates++;
  fs.writeFileSync(stateFile, JSON.stringify(state));
  console.log('https://example.com/pr/1');
}
`);
  const ctx = await preparePrBranch(worker, 'sync-pr-test');
  assert.ok(ctx.ok);
  await fs.writeFile(path.join(worker, 'README.md'), '# Demo\nRun npm run test. Fixed.\n');
  const first = await finalizePullRequest(ctx, { runId: 'sync-pr-test', ghCommand: mockGh, title: 'Night Shift', body: 'b', files: ['README.md'] });
  assert.strictEqual(first.status, 'pr_created');

  const ctx2 = await preparePrBranch(worker, 'sync-pr-test');
  await fs.writeFile(path.join(worker, 'README.md'), '# Demo\nRun npm run test. Fixed again.\n');
  const second = await finalizePullRequest(ctx2, { runId: 'sync-pr-test', ghCommand: mockGh, title: 'Night Shift', body: 'b2', files: ['README.md'] });
  assert.strictEqual(second.status, 'pr_updated');
  assert.strictEqual(second.prUrl, 'https://example.com/pr/1');
  assert.strictEqual(JSON.parse(await fs.readFile(stateFile, 'utf8')).creates, 1, 'gh pr create called once');
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
});

test('git-sync: porcelain filename keeps its first letter (package-lock.json)', () => {
  assert.strictEqual(parsePorcelainLine(' M package-lock.json'), 'package-lock.json');
  assert.strictEqual(parsePorcelainLine('M package-lock.json'), 'package-lock.json');
  assert.strictEqual(parsePorcelainLine('?? new-file.js'), 'new-file.js');
  assert.strictEqual(parsePorcelainLine('R  old.js -> new.js'), 'new.js');
});
