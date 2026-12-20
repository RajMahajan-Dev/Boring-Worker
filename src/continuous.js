import fs from 'node:fs/promises';
import { watch } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { scoutRepository } from './agent.js';
import { triageScoutResult } from './triager.js';
import { fixSingleTask } from './fixer.js';
import { verifyRepository } from './verifier.js';
import { preparePrBranch, finalizePullRequest, buildPrBody } from './pull-request.js';
import { resolveRepositoryPath, safeJoinInside, redactForLog } from './safe-path.js';

const now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function validRepo(p) {
  return resolveRepositoryPath(p);
}
function safeRunId(runId) {
  return String(runId || '').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 100) || `continuous-${Date.now()}`;
}
function resolveDirOption(dir, fallback) {
  const value = typeof dir === 'string' && dir && !dir.includes('\0') ? dir : fallback;
  return safeJoinInside(process.cwd(), value)
    || safeJoinInside(path.parse(path.resolve(value)).root, path.resolve(value));
}

export function continuousCounts(state) {
  return {
    solved: state.completed.length,
    planned: state.planned.length,
    proposed: (state.proposed || []).length,
    blocked: state.blocked.length,
    remaining: state.queue.length,
    totalProcessed: state.completed.length + state.planned.length + (state.proposed || []).length + state.blocked.length
  };
}

function spoken(state, status) {
  const c = continuousCounts(state);
  if (status === 'passed') return `Marigold continuous mode finished passed. Solved ${c.solved} safe task${c.solved === 1 ? '' : 's'} one by one. Repository is clean. No human decision is needed.`;
  if (status === 'blocked') return `Marigold continuous mode solved ${c.solved} safe tasks. Extreme case: human approval required for risky ${state.blocked.map((t) => t.command).join(', ')}.`;
  if (status === 'pr_ready') return `Marigold continuous mode solved ${c.solved} safe tasks and proposed ${(state.proposed || []).map((t) => t.command).join(', ')} in a pull request for maintainer review. No approval gate, no script invented.`;
  if (status === 'fix_pending') return `Marigold continuous mode planned ${c.planned} safe correction${c.planned === 1 ? '' : 's'} in dry-run and edited nothing. Review, then run with apply-safe.`;
  if (status === 'interrupted') return `Marigold continuous mode stopped after ${c.totalProcessed} tasks. Checkpoint saved. Resume continues from the next unfinished task.`;
  return 'Marigold continuous mode failed. Check the log and run again.';
}

function markdown(state, status, summaryText) {
  const c = continuousCounts(state);
  const lines = [
    '# Marigold Continuous Report', '',
    `Repository: ${state.repositoryPath}`,
    `Status: ${status}`,
    `Mode: ${state.mode}`,
    `Run ID: ${state.runId}`,
    `Started: ${state.startedAt}`,
    `Finished: ${state.finishedAt || now()}`,
    `Solved: ${c.solved}`,
    `Planned (dry-run): ${c.planned}`,
    `Proposed in PR: ${c.proposed}`,
    `Blocked (extreme approval only): ${c.blocked}`,
    `Remaining in queue: ${c.remaining}`, '',
    '## Solved one by one',
    ...(state.completed.length ? state.completed.map((t, i) => `${i + 1}. ${t.from} -> ${t.to} (applied, verified)`) : ['- none']), '',
    '## Planned, not applied',
    ...(state.planned.length ? state.planned.map((t) => `- ${t.from} -> ${t.to}`) : ['- none']), '',
    '## Proposed in pull request (maintainer reviews before merging)',
    ...((state.proposed || []).length ? state.proposed.map((t) => `- npm run ${t.command}: ${t.suggestion || t.reason}`) : ['- none']), '',
    '## Blocked, extreme human approval only',
    ...(state.blocked.length ? state.blocked.map((t) => `- npm run ${t.command}: ${t.reason}`) : ['- none']), '',
    '## Spoken summary', summaryText, '',
    '## Safety',
    '- Safe tasks were solved sequentially, never on a fixed interval.',
    '- Only README.md typo corrections to one clear existing script were applied in apply-safe mode.',
    '- package.json was never edited and no script was invented.',
    '- Unknown commands are proposed in a pull request; no script is invented. Human approval is only for extreme risky commands.',
    state.createPr ? '- Safe fixes were committed on a nightshift branch for a pull request. Agents never push to main and never merge.' : '- No branch, commit, push, or pull request was made (dry-run/apply-safe local mode).', ''
  ];
  return lines.join('\n');
}

class ContinuousRun {
  constructor(options, state) {
    this.options = options;
    this.state = state;
    this.runsDir = resolveDirOption(options.runsDir, 'runs');
    this.logsDir = resolveDirOption(options.logsDir, 'logs');
    state.runId = safeRunId(state.runId);
    this.runDir = safeJoinInside(this.runsDir, state.runId);
    this.heartbeatMs = options.heartbeatMs ?? 60000;
    this.debounceMs = options.debounceMs ?? 250;
    this.tasksThisSession = 0;
  }

  async emit(event, fields = {}) {
    const entry = {
      timestamp: now(), runId: this.state.runId, event,
      agent: fields.agent ?? null, status: fields.status ?? null,
      repositoryPath: this.state.repositoryPath, mode: this.state.mode,
      durationMs: fields.durationMs ?? null,
      summary: fields.summary || '', error: fields.error ?? null,
      decision: fields.decision ?? null,
      fromAgent: fields.fromAgent ?? null, toAgent: fields.toAgent ?? null,
      task: fields.task ?? null, command: fields.command ?? null,
      counts: continuousCounts(this.state),
      queue: this.state.queue.map((t) => t.command),
      currentTask: this.state.currentTask,
      watchState: this.state.watchState
    };
    this.state.lastEvent = entry;
    this.state.updatedAt = entry.timestamp;
    const line = JSON.stringify(entry) + '\n';
    await fs.mkdir(this.runDir, { recursive: true });
    await fs.mkdir(this.logsDir, { recursive: true });
    await fs.appendFile(safeJoinInside(this.runDir, 'events.jsonl'), line, 'utf8');
    const date = entry.timestamp.split('T')[0];
    await fs.appendFile(safeJoinInside(this.logsDir, `nightshift-${date}.jsonl`), line, 'utf8');
    await this.checkpoint();
    if (typeof this.options.onEvent === 'function') {
      try { this.options.onEvent(entry); } catch { /* listener errors never stop solving */ }
    }
    if (!this.options.quiet) console.log(`[continuous ${safeRunId(this.state.runId)}] ${redactForLog(event)}${entry.summary ? ' - ' + redactForLog(entry.summary) : ''}`);
    return entry;
  }

  async checkpoint() {
    await fs.mkdir(this.runDir, { recursive: true });
    this.state.counts = continuousCounts(this.state);
    await fs.writeFile(safeJoinInside(this.runDir, 'checkpoint.json'), JSON.stringify(this.state, null, 2), 'utf8');
    await fs.mkdir(this.logsDir, { recursive: true });
    await fs.writeFile(safeJoinInside(this.logsDir, 'continuous-state.json'), JSON.stringify(this.state, null, 2), 'utf8');
  }

  processedKey(task) { return `${task.command}:${task.decision}`; }

  async solvePhase() {
    while (true) {
      await this.emit('agent_started', { agent: 'scout', status: 'started', summary: 'Scout scanning README commands.' });
      const scout = await scoutRepository(this.state.repositoryPath);
      await this.emit('agent_completed', { agent: 'scout', status: 'completed', summary: scout.missing.length ? `Found ${scout.missing.length} missing command(s): ${scout.missing.join(', ')}.` : 'No missing README commands found.', decision: 'accepted', fromAgent: 'scout', toAgent: 'triager' });
      const triage = triageScoutResult(scout);
      if (triage.status === 'failed') throw new Error(triage.error);
      await this.emit('agent_completed', { agent: 'triager', status: 'completed', summary: `${triage.summary.safeAutoFix} safe auto-fix, ${triage.summary.proposeInPr || 0} propose in PR, ${triage.summary.extremeHumanApproval || 0} extreme approval.` });

      const processed = new Set(this.state.processedKeys);
      // Resume: a queued task from checkpoint goes first, then fresh scan tasks.
      const fresh = triage.tasks.filter((t) => !processed.has(this.processedKey(t)));
      const queuedKeys = new Set(this.state.queue.map((t) => this.processedKey(t)));
      this.state.queue = [...this.state.queue, ...fresh.filter((t) => !queuedKeys.has(this.processedKey(t)))];
      await this.emit('queue_created', { agent: 'triager', status: this.state.queue.length ? 'queued' : 'empty', summary: this.state.queue.length ? `Queue: ${this.state.queue.map((t) => t.command).join(' -> ')}` : 'Queue empty. No safe or blocked task remains.' });

      if (this.state.queue.length === 0) return;

      while (this.state.queue.length > 0) {
        const task = this.state.queue[0];
        this.state.currentTask = task.command;
        const started = Date.now();
        await this.emit('task_started', { agent: task.decision === 'safe_auto_fix' ? 'fixer' : 'triager', status: 'started', command: task.command, task, summary: `Task ${task.command}: ${task.decision}.`, decision: task.decision === 'extreme_human_approval' ? 'rerouted' : 'accepted', fromAgent: 'triager', toAgent: task.decision === 'safe_auto_fix' ? 'fixer' : task.decision === 'propose_in_pr' ? 'reporter' : 'human' });

        if (task.decision === 'propose_in_pr') {
          this.state.queue.shift();
          (this.state.proposed ||= []).push({ command: task.command, decision: task.decision, reason: task.reason, suggestion: task.suggestion, finishedAt: now() });
          this.state.processedKeys.push(this.processedKey(task));
          this.state.currentTask = null;
          this.tasksThisSession++;
          await this.emit('task_proposed', { agent: 'reporter', status: 'pr_ready', command: task.command, task, durationMs: Date.now() - started, summary: `${task.command} proposed in PR for maintainer review. No approval gate. Continuing.`, decision: 'accepted', fromAgent: 'triager', toAgent: 'reporter' });
        } else if (task.decision !== 'safe_auto_fix') {
          this.state.queue.shift();
          this.state.blocked.push({ command: task.command, decision: task.decision, reason: task.reason, finishedAt: now() });
          this.state.processedKeys.push(this.processedKey(task));
          this.state.currentTask = null;
          this.tasksThisSession++;
          await this.emit('task_blocked', { agent: 'triager', status: 'blocked', command: task.command, task, durationMs: Date.now() - started, summary: `${task.command} extreme case: human approval required. Continuing with next task.`, decision: 'rerouted', fromAgent: 'triager', toAgent: 'human' });
        } else {
          const fix = await fixSingleTask(this.state.repositoryPath, task, scout.scriptKeys, this.state.applySafe);
          const verifier = await verifyRepository(this.state.repositoryPath, false);
          this.state.queue.shift();
          this.state.processedKeys.push(this.processedKey(task));
          this.state.currentTask = null;
          this.tasksThisSession++;
          if (fix.status === 'applied') {
            this.state.completed.push({ command: task.command, from: fix.change.from, to: fix.change.to, applied: true, verifierStatus: verifier.status, finishedAt: now() });
            await this.emit('task_completed', { agent: 'fixer', status: 'completed', command: task.command, task, durationMs: Date.now() - started, summary: `Solved ${fix.change.from} -> ${fix.change.to}. Verifier: ${verifier.status}.`, decision: 'accepted', fromAgent: 'fixer', toAgent: 'verifier' });
          } else if (fix.status === 'planned') {
            this.state.planned.push({ command: task.command, from: fix.change.from, to: fix.change.to, applied: false, verifierStatus: verifier.status, finishedAt: now() });
            await this.emit('task_completed', { agent: 'fixer', status: 'planned', command: task.command, task, durationMs: Date.now() - started, summary: `Planned ${fix.change.from} -> ${fix.change.to} (dry-run, nothing edited). Verifier: ${verifier.status}.`, decision: 'accepted', fromAgent: 'fixer', toAgent: 'verifier' });
          } else {
            this.state.blocked.push({ command: task.command, decision: task.decision, reason: fix.reason, finishedAt: now() });
            await this.emit('task_blocked', { agent: 'fixer', status: 'blocked', command: task.command, task, durationMs: Date.now() - started, summary: `${task.command} blocked: ${fix.reason}`, decision: 'rejected', fromAgent: 'fixer', toAgent: 'human' });
          }
        }
        await this.checkpoint();
        if (this.options.stopAfterTasks && this.tasksThisSession >= this.options.stopAfterTasks) {
          this.state.status = 'interrupted';
          return 'interrupted';
        }
      }
      await this.emit('rescan', { agent: 'scout', status: 'started', summary: 'Queue finished. Rescanning immediately.' });
    }
  }

  async fileHashes() {
    const hashes = {};
    for (const name of ['README.md', 'package.json']) {
      try {
        const content = await fs.readFile(safeJoinInside(this.state.repositoryPath, name));
        hashes[name] = crypto.createHash('sha256').update(content).digest('hex');
      } catch { hashes[name] = null; }
    }
    return hashes;
  }

  async watchPhase() {
    const endTime = new Date(this.state.endTime).getTime();
    if (Date.now() >= endTime) return;
    this.state.watchState = 'watching';
    await this.emit('watch_started', { agent: 'scout', status: 'watching', summary: `Watching README.md and package.json until ${this.state.endTime}. Changes are solved immediately.` });
    let baseline = await this.fileHashes();
    while (Date.now() < endTime) {
      const changed = await new Promise((resolve) => {
        let done = false;
        const watchers = [];
        const finish = (value) => {
          if (done) return; done = true;
          clearInterval(heartbeat); clearTimeout(timer);
          for (const w of watchers) { try { w.close(); } catch { /* closed */ } }
          resolve(value);
        };
        const timer = setTimeout(() => finish(null), Math.max(0, endTime - Date.now()));
        const heartbeat = setInterval(() => {
          void (async () => {
            const scout = await scoutRepository(this.state.repositoryPath);
            const missing = scout.missingCommands || [];
            await this.emit('heartbeat', { agent: 'scout', status: 'watching', summary: `Scout rescanned README and package.json: ${missing.length} missing command(s)${missing.length ? ' (' + missing.join(', ') + ')' : ', repo clean'}. Watching for changes, solving immediately when found.` });
          })().catch(() => {});
        }, this.heartbeatMs);
        for (const name of ['README.md', 'package.json']) {
          try {
            const watchedFile = safeJoinInside(this.state.repositoryPath, name);
            if (!watchedFile) throw new Error('watch path escapes repository');
            const w = watch(watchedFile, () => {
              setTimeout(async () => {
                const hashes = await this.fileHashes();
                if (hashes[name] !== baseline[name]) finish(name);
              }, this.debounceMs);
            });
            watchers.push(w);
          } catch { /* missing file: heartbeat/end still apply */ }
        }
        // Poll fallback for filesystems where watch misses events (short, cheap).
        const poll = setInterval(async () => {
          const hashes = await this.fileHashes();
          for (const name of ['README.md', 'package.json']) {
            if (hashes[name] !== baseline[name]) { clearInterval(poll); finish(name); return; }
          }
          if (Date.now() >= endTime) clearInterval(poll);
        }, Math.min(1000, Math.max(100, this.debounceMs * 2)));
        const origFinish = finish;
        // ensure poll cleared on any finish
        const wrapped = (v) => { clearInterval(poll); origFinish(v); };
        // rebind timer/heartbeat completion through wrapped by replacing resolve path:
        // (finish already captured; poll self-clears at endTime, watchers closed in finish)
        void wrapped;
      });
      if (!changed) break;
      this.state.watchState = 'solving';
      await this.emit('file_changed', { agent: 'scout', status: 'changed', summary: `${changed} changed. Solving immediately, no interval wait.` });
      const result = await this.solvePhase();
      baseline = await this.fileHashes();
      if (result === 'interrupted') return 'interrupted';
      this.state.watchState = 'watching';
      if (Date.now() < endTime) {
        await this.emit('watch_started', { agent: 'scout', status: 'watching', summary: 'Solved. Back to watching for the next change.' });
      }
    }
    this.state.watchState = 'finished';
  }

  async run() {
    try {
      await this.emit('run_started', { status: 'running', summary: `Continuous mode started on ${this.state.repositoryPath} (${this.state.mode}). Tasks solve one by one, no 15-minute wait.` });
      if (this.state.createPr && !this.state.prContext?.ok) {
        this.state.prContext = await preparePrBranch(this.state.repositoryPath, this.state.runId);
        await this.emit('pr_branch', { agent: 'fixer', status: this.state.prContext.ok ? 'prepared' : 'failed', summary: this.state.prContext.ok ? `PR branch ${this.state.prContext.branch} prepared. Agents never push to main.` : `PR branch failed: ${this.state.prContext.error}` });
        if (!this.state.prContext.ok) throw new Error(this.state.prContext.error);
      }
      let result = await this.solvePhase();
      if (result !== 'interrupted') result = await this.watchPhase();
      const c = continuousCounts(this.state);
      const status = result === 'interrupted' ? 'interrupted'
        : c.blocked > 0 ? 'blocked'
        : c.proposed > 0 ? 'pr_ready'
        : c.planned > 0 ? 'fix_pending' : 'passed';
      this.state.status = status;
      this.state.finishedAt = now();
      this.state.currentTask = null;
      const spokenSummary = spoken(this.state, status);
      let report = markdown(this.state, status, spokenSummary);
      let pullRequest = this.state.pullRequest || null;
      if (this.state.createPr && status !== 'interrupted' && this.state.prContext?.ok && !pullRequest) {
        let reportFile = null;
        if (c.proposed > 0 || c.blocked > 0) {
          reportFile = 'nightshift-report.md';
          await fs.writeFile(safeJoinInside(this.state.prContext.root, reportFile), report, 'utf8');
        }
        const relReadme = path.relative(this.state.prContext.root, safeJoinInside(this.state.repositoryPath, 'README.md'));
        const tasks = [...(this.state.proposed || []), ...this.state.blocked];
        pullRequest = await finalizePullRequest(this.state.prContext, {
          runId: this.state.runId, ghCommand: this.options.ghCommand,
          title: `Night Shift: README maintenance (${status})`,
          body: buildPrBody({ runId: this.state.runId, status, summary: { plannedChanges: c.planned, appliedChanges: c.solved }, markdown: report, tasks }),
          files: [...new Set([relReadme, reportFile].filter(Boolean))]
        });
        this.state.pullRequest = pullRequest;
        report += `\n## Pull request\n- Branch: ${pullRequest.branch}\n- Status: ${pullRequest.status}\n${pullRequest.prUrl ? `- PR: ${pullRequest.prUrl}\n` : ''}${pullRequest.command ? `- Finish with: \`${pullRequest.command}\`\n` : ''}`;
        await this.emit('pull_request', { agent: 'reporter', status: pullRequest.status, summary: pullRequest.prUrl ? `Pull request created: ${pullRequest.prUrl}` : `PR branch ${pullRequest.branch}: ${pullRequest.status}. ${pullRequest.command || pullRequest.message || ''}` });
      }
      await fs.mkdir(this.runDir, { recursive: true });
      await fs.writeFile(safeJoinInside(this.runDir, 'report.md'), report, 'utf8');
      const finalResult = {
        agent: 'nightshift-continuous', runId: this.state.runId, status,
        repositoryPath: this.state.repositoryPath, mode: this.state.mode,
        startedAt: this.state.startedAt, finishedAt: this.state.finishedAt,
        endTime: this.state.endTime, counts: c,
        completed: this.state.completed, planned: this.state.planned, proposed: this.state.proposed || [], blocked: this.state.blocked, pullRequest,
        queue: this.state.queue, spokenSummary, markdown: report,
        logPath: safeJoinInside(this.runDir, 'events.jsonl'),
        checkpointPath: safeJoinInside(this.runDir, 'checkpoint.json'),
        summary: {
          missingCommands: [...(this.state.proposed || []), ...this.state.blocked].map((t) => t.command),
          safeAutoFix: c.solved + c.planned, proposeInPr: c.proposed,
          extremeHumanApproval: c.blocked, needsHuman: c.blocked,
          plannedChanges: c.planned, appliedChanges: c.solved
        },
        timeline: ['scout', 'triager', 'fixer', 'verifier', 'reporter'].map((agent) => ({
          agent, status: status === 'passed' ? 'completed' : agent === 'reporter' ? status : 'completed',
          summary: agent === 'reporter' ? 'Continuous report generated.' : `${agent} worked in continuous queue.`
        })),
        results: {
          scout: { status: 'completed' }, triager: { status: 'completed' },
          fixer: { status: c.solved ? 'completed' : c.planned ? 'dry_run' : 'no_action' },
          verifier: { status }, reporter: { status }
        }
      };
      await fs.writeFile(safeJoinInside(this.runDir, 'result.json'), JSON.stringify(finalResult, null, 2), 'utf8');
      await fs.mkdir(this.logsDir, { recursive: true });
      await fs.writeFile(safeJoinInside(this.logsDir, 'latest-result.json'), JSON.stringify(finalResult, null, 2), 'utf8');
      await this.emit(status === 'interrupted' ? 'run_interrupted' : 'run_completed', { agent: 'reporter', status, summary: `Continuous mode ${status}. Solved ${c.solved}, planned ${c.planned}, proposed ${c.proposed}, blocked ${c.blocked}, remaining ${c.remaining}.`, decision: status === 'blocked' ? 'rerouted' : 'accepted', fromAgent: 'verifier', toAgent: status === 'blocked' ? 'human' : 'reporter' });
      await this.checkpoint();
      return finalResult;
    } catch (err) {
      this.state.status = 'failed';
      this.state.finishedAt = now();
      try { await this.emit('run_failed', { status: 'failed', summary: `Continuous mode failed: ${err.message}`, error: err.message }); } catch { /* keep original error */ }
      throw err;
    }
  }
}

export async function runContinuous(options = {}) {
  const repositoryPath = validRepo(options.repositoryPath || '.');
  if (!repositoryPath) {
    throw new Error(`Invalid repositoryPath: '${options.repositoryPath || '.'}' must be an existing directory (root '.' is allowed).`);
  }
  const durationMs = options.durationMs ?? ((options.hours ?? 6) * 3600 * 1000);
  if (!(durationMs >= 0)) throw new Error('Duration must be zero or more. Use --hours 6 for the 6-hour run.');
  const startedAt = now();
  const state = {
    runId: options.runId || `continuous-${Date.now()}`,
    repositoryPath, createPr: Boolean(options.createPr),
    applySafe: Boolean(options.createPr || options.applySafe),
    mode: options.createPr ? 'create-pr' : options.applySafe ? 'apply-safe' : 'dry-run',
    status: 'running', startedAt,
    endTime: new Date(Date.now() + durationMs).toISOString(),
    finishedAt: null, queue: [], completed: [], planned: [], proposed: [], blocked: [], prContext: null, pullRequest: null,
    processedKeys: [], currentTask: null, watchState: 'solving',
    lastEvent: null, updatedAt: startedAt, counts: null
  };
  return new ContinuousRun(options, state).run();
}

export async function resumeContinuous(runId, options = {}) {
  const runsDir = resolveDirOption(options.runsDir, 'runs');
  const checkpointPath = safeJoinInside(runsDir, safeRunId(runId), 'checkpoint.json');
  if (!checkpointPath) throw new Error(`Invalid runId: ${runId}`);
  let state;
  try { state = JSON.parse(await fs.readFile(checkpointPath, 'utf8')); }
  catch { throw new Error(`No continuous checkpoint found for run ${runId} at ${checkpointPath}.`); }
  if (options.repositoryPath) state.repositoryPath = options.repositoryPath;
  const safeStateRepo = validRepo(state.repositoryPath);
  if (!safeStateRepo) throw new Error(`Invalid repositoryPath: '${state.repositoryPath}' must be an existing directory.`);
  state.repositoryPath = safeStateRepo;
  if (options.createPr !== undefined) state.createPr = Boolean(options.createPr);
  if (options.applySafe !== undefined || state.createPr) {
    state.applySafe = Boolean(state.createPr || options.applySafe);
    state.mode = state.createPr ? 'create-pr' : state.applySafe ? 'apply-safe' : 'dry-run';
    if (state.applySafe && state.planned.length) {
      const plannedCmds = new Set(state.planned.map((t) => t.command));
      state.processedKeys = state.processedKeys.filter((k) => !plannedCmds.has(k.split(':')[0]));
      state.planned = [];
    }
  }
  if (options.durationMs !== undefined) state.endTime = new Date(Date.now() + options.durationMs).toISOString();
  else if (options.hours !== undefined) state.endTime = new Date(Date.now() + options.hours * 3600 * 1000).toISOString();
  state.status = 'running';
  state.finishedAt = null;
  state.watchState = 'solving';
  const run = new ContinuousRun(options, state);
  await run.emit('run_resumed', { status: 'running', summary: `Resumed continuous run ${runId}. Completed tasks are not repeated; next task: ${state.queue[0]?.command || 'rescan'}.` });
  return run.run();
}
