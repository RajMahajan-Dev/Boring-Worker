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
import { createAiBrain, collectThought, collectTriagerThoughts, applyTriagerThought, recountTriage, formatAiThoughts, validSpokenSummary, aiStatusSnapshot } from './ai-brain.js';
import { syncWithRemote, currentBranch, gitRootOf } from './git-sync.js';
import { runScoutExtras, formatScoutExtras } from './scout-extras.js';
import { queueCloudEvent, queueCloudResult, getCloudDb } from './cloud-db.js';
import { formatSimpleReport, formatLocation, wrapDetails } from './simple-report.js';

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
  if (status === 'pr_ready') return `Marigold continuous mode solved ${c.solved} safe tasks and proposed ${(state.proposed || []).map((t) => t.title || t.command).join(', ')} in a pull request for maintainer review. No approval gate, no script invented.`;
  if (status === 'fix_pending') return `Marigold continuous mode planned ${c.planned} safe correction${c.planned === 1 ? '' : 's'} in dry-run and edited nothing. Review, then run with apply-safe.`;
  if (status === 'stopped') return `Marigold continuous mode stopped from the dashboard after ${c.totalProcessed} tasks. Checkpoint saved; resume continues without repeating completed tasks.`;
  if (status === 'interrupted') return `Marigold continuous mode stopped after ${c.totalProcessed} tasks. Checkpoint saved. Resume continues from the next unfinished task.`;
  if (status === 'running') return `Marigold is running. Solved ${c.solved}, proposed ${c.proposed}, blocked ${c.blocked}, queue ${c.remaining}. AI ${state.aiStatus?.ai_status || state.aiStatus?.status || 'waiting'}. Report updates after each task.`;
  return 'Marigold continuous mode failed. Check the log and run again.';
}

export function reportSuccessRate(counts) {
  const total = counts?.totalProcessed ?? ((counts?.solved||0)+(counts?.planned||0)+(counts?.proposed||0)+(counts?.blocked||0));
  return total > 0 ? ((counts.solved||0)+(counts.planned||0)) / total : null;
}
export function reportStatusLabel(status, finishedAt) {
  if (status === 'running') return 'Running';
  if (['passed','pr_ready','fix_pending'].includes(status)) return finishedAt ? 'Completed' : 'Running';
  return String(status || 'waiting').replaceAll('_',' ').replace(/\b\w/g, (c) => c.toUpperCase());
}
async function writeAtomic(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, file);
}

function prText(state) {
  return state.pullRequest?.prUrl || `not created yet (branch nightshift/${state.runId})`;
}

function markdown(state, status, summaryText) {
  const c = continuousCounts(state);
  const finished = Boolean(state.finishedAt);
  const fixed = [...state.completed.map((t) => ({ ...t, applied: true })),
    ...state.planned.map((t) => ({ ...t, applied: false }))];
  const details = [
    `Repository: ${state.repositoryPath}`,
    `Mode: ${state.mode}`,
    `Run ID: ${state.runId}`,
    `Started: ${state.startedAt}`,
    finished ? `Finished: ${state.finishedAt}` : `Initial queue finished / PR report generated at: ${now()}`,
    ...(finished ? [] : [`Watching until: ${state.endTime} (run is still watching for new changes; this is not the final finish)`]),
    `Solved: ${c.solved}`,
    `Planned (dry-run): ${c.planned}`,
    `Proposed in PR: ${c.proposed}`,
    `Blocked (extreme approval only): ${c.blocked}`,
    `Remaining in queue: ${c.remaining}`,
    `Status: ${reportStatusLabel(status, state.finishedAt)}${state.finishedAt ? ` (finished ${state.finishedAt})` : ` (updated ${state.reportUpdatedAt || now()}, watching until ${state.endTime})`}`,
    `Runtime: ${Math.max(0, (state.finishedAt ? new Date(state.finishedAt).getTime() : Date.now()) - new Date(state.startedAt).getTime())}ms`,
    `Success rate: ${reportSuccessRate(c) == null ? 'no tasks processed yet' : `${Math.round(reportSuccessRate(c)*100)}% (${c.solved + c.planned}/${c.totalProcessed} solved or planned)`}`,
    `Severity: simple ${c.solved + c.planned}, complex ${c.proposed}, extreme ${c.blocked}`,
    `Cloud sync: ${state.cloudStatus?.state || 'unknown'} (pending ${state.cloudStatus?.pending ?? 0}${state.cloudStatus?.lastSyncAt ? `, last sync ${state.cloudStatus.lastSyncAt}` : ''})`, '',
    '## Morning report',
    `- Pull request: ${prText(state)}`,
    `- Solved: ${state.completed.length ? state.completed.map((t) => `${t.from} -> ${t.to} at ${formatLocation(t)}`).join(', ') : 'none applied yet'}`,
    `- AI status: ${state.aiStatus?.ai_status || state.aiStatus?.status || 'waiting'} (model ${state.aiStatus?.model || 'unknown'}${state.aiStatus?.lastError ? `, last error: ${state.aiStatus.lastError}` : ''})`,
    `- SonarQube open issues: ${state.scoutExtras?.counts?.sonarIssues ?? 0}; broken README links: ${state.scoutExtras?.counts?.brokenLinks ?? 0}; skipped-local links: ${state.scoutExtras?.counts?.linksSkippedLocal ?? 0}`, '',
    '## Solved one by one',
    ...(state.completed.length ? state.completed.map((t, i) => `${i + 1}. ${t.from} -> ${t.to} at ${formatLocation(t)} (applied, verified)`) : ['- none']), '',
    '## Planned, not applied',
    ...(state.planned.length ? state.planned.map((t) => `- ${t.from} -> ${t.to} at ${formatLocation(t)}`) : ['- none']), '',
    ...(state.scoutExtras ? [formatScoutExtras(state.scoutExtras)] : []),
    '## Spoken summary', summaryText, '',
    formatAiThoughts(state.aiThoughts || [], state.aiStatus),
    '## Safety',
    '- Safe tasks were solved sequentially, never on a fixed interval.',
    '- Only README.md typo corrections to one clear existing script were applied in apply-safe mode.',
    '- package.json was never edited and no script was invented.',
    '- Unknown commands are proposed in a pull request; no script is invented. Human approval is only for extreme risky commands.',
    state.createPr ? '- Safe fixes were committed on a nightshift branch for a pull request. Agents never push to main and never merge.' : '- No branch, commit, push, or pull request was made (dry-run/apply-safe local mode).', ''
  ].join('\n');
  return [
    '# Marigold Continuous Report', '',
    formatSimpleReport({ fixed, decide: state.proposed || [], blocked: state.blocked,
      aiStatus: state.aiStatus, prText: prText(state), status }),
    wrapDetails('Details: AI thoughts, logs and safety', details)
  ].join('\n');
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
    this.brain = options.aiBrain || createAiBrain(options);
    this.syncMs = options.syncMs ?? ((options.syncMinutes ?? 1) * 60000);
    // Auto-sync pulls only in apply-safe / create-pr mode; dry-run never mutates.
    this.syncEnabled = options.sync !== false && Boolean(state.createPr || state.applySafe);
    this.syncUnavailableLogged = false;
    state.aiThoughts ||= [];
    state.sync ||= {};
    state.scoutExtras ||= null;
    state.findingsKeys ||= [];
    this.controlFile = options.controlFile
      ? (safeJoinInside(process.cwd(), options.controlFile) || options.controlFile)
      : safeJoinInside(this.logsDir, 'control.json');
    this.controlPollMs = options.controlPollMs ?? 500;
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
      aiThought: fields.aiThought ?? null, model: fields.model ?? this.brain?.model ?? null,
      ai_status: this.aiStatus().ai_status, aiStatus: this.aiStatus(), aiLastError: this.aiStatus().lastError,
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
    queueCloudEvent(entry);
    if (['run_started','run_completed','run_failed','run_stopped','run_interrupted','pull_request'].includes(event)) queueCloudResult({ ...this.state, counts: continuousCounts(this.state) });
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

  aiStatus() { return aiStatusSnapshot(this.brain, this.state.aiThoughts || []); }

  async ensureAi() {
    if (this.brain.enabled === false) {
      this.brain.available = false;
      this.state.aiStatus = this.aiStatus();
      await this.emit('ai_unavailable', { status: 'disabled', summary: 'AI disabled (--no-ai). Deterministic pipeline only.' });
      return;
    }
    if (typeof this.brain.ensure === 'function') {
      const available = await this.brain.ensure(async (evt) => {
        await this.emit('ai_waiting', { status: 'waiting', summary: `AI waiting for Ollama warmup (attempt ${evt.attempt}): ${evt.reason}` });
      });
      this.state.aiStatus = this.aiStatus();
      await this.emit(available ? 'ai_available' : this.brain.required ? 'ai_failed' : 'ai_unavailable', { status: available ? 'working' : 'failed',
        summary: available ? `Ollama AI brain ready: ${this.brain.model} at ${this.brain.host}. Agents hand thoughts to each other.` : this.brain.required ? `AI FAILED - task blocked, not solved: ${this.brain.unavailableReason}. No deterministic fallback.` : `AI FAILED (not required this run), deterministic fallback: ${this.brain.unavailableReason}` });
    }
  }

  async think(agent, task, context) {
    const entry = await collectThought(this.brain, this.state.aiThoughts, { agent, task, context }, async (evt) => {
      if (evt.type === 'ai_thought') {
        await this.emit('ai_thought', { agent, status: evt.decision || 'thought', aiThought: evt.thought, model: evt.model, decision: evt.decision,
          summary: `${agent} AI thought (${evt.model}): ${evt.thought}` });
      } else if (evt.type === 'ai_waiting') {
        await this.emit('ai_waiting', { agent, status: 'waiting', summary: `AI waiting for Ollama (${agent}, attempt ${evt.attempt || 'final'}): ${evt.reason}. No deterministic fallback.` });
      } else if (evt.type === 'ai_failed') {
        await this.emit('ai_failed', { agent, status: 'failed', error: evt.reason, summary: `AI FAILED - task blocked, not solved (${agent}): ${evt.reason}` });
      } else {
        await this.emit('ai_unavailable', { agent, status: 'fallback', summary: `AI unavailable, deterministic fallback: ${evt.reason}` });
      }
    });
    this.state.aiStatus = this.aiStatus();
    return entry;
  }

  async thinkTriager(tasks, scriptKeys) {
    const entry = await collectTriagerThoughts(this.brain, this.state.aiThoughts, { tasks, scriptKeys }, async (evt) => {
      if (evt.type === 'ai_thought') {
        await this.emit('ai_thought', { agent: 'triager', status: evt.decision || 'thought', aiThought: evt.thought, model: evt.model, decision: evt.decision,
          summary: `triager AI thought (${evt.model}): ${evt.thought}` });
      } else if (evt.type === 'ai_waiting') {
        await this.emit('ai_waiting', { agent: 'triager', status: 'waiting', summary: `AI waiting for Ollama (triager, attempt ${evt.attempt || 'final'}): ${evt.reason}. No deterministic fallback.` });
      } else if (evt.type === 'ai_failed') {
        await this.emit('ai_failed', { agent: 'triager', status: 'failed', error: evt.reason, summary: `AI FAILED - task blocked, not solved (triager): ${evt.reason}` });
      } else {
        await this.emit('ai_unavailable', { agent: 'triager', status: 'fallback', summary: `AI unavailable, deterministic fallback: ${evt.reason}` });
      }
    });
    this.state.aiStatus = this.aiStatus();
    return entry;
  }

  async ensurePrBranch() {
    if (!this.state.createPr) return;
    const root = await gitRootOf(this.state.repositoryPath);
    if (!root) return;
    const branch = await currentBranch(root);
    if (this.state.prContext?.ok && branch === this.state.prContext.branch) return;
    const ctx = await preparePrBranch(this.state.repositoryPath, this.state.runId);
    if (ctx.ok) {
      this.state.prContext = ctx;
      await this.emit('pr_branch', { agent: 'fixer', status: 'prepared', summary: `PR branch ${ctx.branch} checked out. Agents never push to main.` });
    }
  }

  /** Fetch origin; fast-forward/merge new base commits safely. Never force. */
  async syncCheck() {
    if (!this.syncEnabled) return null;
    let result;
    try {
      result = await syncWithRemote({
        repositoryPath: this.state.repositoryPath,
        baseBranch: this.options.baseBranch || this.state.baseBranch || null,
        prBranch: this.state.createPr ? (this.state.prContext?.branch || `nightshift/${safeRunId(this.state.runId)}`) : null,
        marigoldFiles: this.state.marigoldDirty ? ['README.md', 'nightshift-report.md'] : ['nightshift-report.md'],
        state: this.state.sync
      });
    } catch (err) {
      result = { status: 'unavailable', reason: err.message };
    }
    if (result.baseBranch) this.state.baseBranch = result.baseBranch;
    if (result.status === 'updated') {
      this.state.marigoldDirty = false;
      await this.emit('remote_update', { agent: 'scout', status: 'updated',
        summary: `Remote update ${result.range} on origin/${result.baseBranch}: ${(result.files || []).join(', ') || 'no file list'}. Local base updated safely; rescanning and solving now.` });
    } else if (result.status === 'blocked' && !result.alreadyLogged) {
      await this.emit('sync_blocked', { agent: 'scout', status: 'blocked',
        summary: `Auto-sync blocked for ${result.range || 'remote update'}: ${result.reason} Keeping watch and solving local work.` });
    } else if (result.status === 'unavailable' && !this.syncUnavailableLogged) {
      this.syncUnavailableLogged = true;
      await this.emit('sync_unavailable', { agent: 'scout', status: 'unavailable', summary: `Auto-sync unavailable: ${result.reason}` });
    }
    return result;
  }


  /** One report bundle per run, regenerated after each completed task,
   *  PR creation, heartbeat and final end. All dashboard cards read this
   *  same bundle, so spoken/PR/status can never mix across runs. */
  async publishReport(status = 'running', opts = {}) {
    const c = continuousCounts(this.state);
    const finished = Boolean(this.state.finishedAt) && status !== 'running';
    const outcomeStatus = status === 'running'
      ? (c.blocked > 0 ? 'blocked' : c.proposed > 0 ? 'pr_ready' : c.planned > 0 ? 'fix_pending' : 'passed')
      : status;
    this.state.aiStatus = this.aiStatus();
    try { this.state.cloudStatus = await getCloudDb().statusWithQueueFile(); } catch { this.state.cloudStatus = { state: 'unknown', pending: 0 }; }
    const spokenSummary = opts.spokenSummary || spoken(this.state, status);
    this.state.spokenSummary = spokenSummary;
    this.state.reportUpdatedAt = now();
    let report = markdown(this.state, finished ? status : 'running', spokenSummary);
    const pullRequest = this.state.pullRequest || null;
    if (pullRequest) report += `\n## Pull request\n- Branch: ${pullRequest.branch}\n- Status: ${pullRequest.status}\n${pullRequest.prUrl ? `- PR: ${pullRequest.prUrl}\n` : `- PR: not created yet (branch ${pullRequest.branch})\n`}${pullRequest.command ? `- Finish with: \`${pullRequest.command}\`\n` : ''}`;
    const startedMs = new Date(this.state.startedAt).getTime();
    const elapsedMs = Math.max(0, (finished ? new Date(this.state.finishedAt).getTime() : Date.now()) - startedMs);
    const bundle = {
      agent: 'nightshift-continuous', runId: this.state.runId,
      status, outcomeStatus, statusLabel: reportStatusLabel(status, this.state.finishedAt),
      phase: finished ? 'completed' : 'running',
      repositoryPath: this.state.repositoryPath, mode: this.state.mode,
      startedAt: this.state.startedAt, finishedAt: finished ? this.state.finishedAt : null,
      updatedAt: this.state.reportUpdatedAt, endTime: this.state.endTime,
      elapsedMs, durationMs: elapsedMs, runtimeMs: elapsedMs,
      successRate: reportSuccessRate(c),
      severityCounts: { simple: c.solved + c.planned, complex: c.proposed, extreme: c.blocked },
      counts: c,
      completed: this.state.completed, planned: this.state.planned,
      proposed: this.state.proposed || [], blocked: this.state.blocked, pullRequest,
      queue: this.state.queue, spokenSummary, markdown: report,
      scoutExtras: this.state.scoutExtras || null,
      aiThoughts: this.state.aiThoughts || [], aiStatus: this.aiStatus(),
      cloudStatus: this.state.cloudStatus,
      baseBranch: this.state.baseBranch || null, lastRemoteHead: this.state.sync?.lastRemoteHead || null,
      logPath: safeJoinInside(this.runDir, 'events.jsonl'),
      checkpointPath: safeJoinInside(this.runDir, 'checkpoint.json'),
      reportPath: safeJoinInside(this.runDir, 'report.md'),
      summary: {
        missingCommands: [...(this.state.proposed || []), ...this.state.blocked].map((t) => t.command),
        safeAutoFix: c.solved + c.planned, proposeInPr: c.proposed,
        extremeHumanApproval: c.blocked, needsHuman: c.blocked,
        plannedChanges: c.planned, appliedChanges: c.solved,
        sonarIssues: this.state.scoutExtras?.counts?.sonarIssues || 0,
        brokenLinks: this.state.scoutExtras?.counts?.brokenLinks || 0,
        projectIssues: this.state.scoutExtras?.counts?.projectIssues || 0,
        linksChecked: this.state.scoutExtras?.counts?.linksChecked || 0
      },
      timeline: ['scout', 'triager', 'fixer', 'verifier', 'reporter'].map((agent) => ({
        agent, status: finished ? (status === 'passed' ? 'completed' : agent === 'reporter' ? status : 'completed') : 'running',
        summary: agent === 'reporter' ? (finished ? 'Continuous report generated.' : 'Report updates after each completed task.') : `${agent} worked in continuous queue.`
      })),
      results: {
        scout: { status: 'completed' }, triager: { status: 'completed' },
        fixer: { status: c.solved ? 'completed' : c.planned ? 'dry_run' : 'no_action' },
        verifier: { status: outcomeStatus }, reporter: { status }
      },
      ...(opts.error ? { error: opts.error } : {})
    };
    await writeAtomic(safeJoinInside(this.runDir, 'report.md'), report);
    await writeAtomic(safeJoinInside(this.runDir, 'result.json'), JSON.stringify(bundle, null, 2));
    await writeAtomic(safeJoinInside(this.logsDir, 'latest-result.json'), JSON.stringify(bundle, null, 2));
    queueCloudResult(bundle);
    await this.checkpoint();
    return bundle;
  }

  /** Commit + push PR branch and create/update the PR by itself. */
  async publishPr(force = false, opts = {}) {
    if (!this.state.createPr || !this.state.prContext?.ok) return this.state.pullRequest || null;
    let c = continuousCounts(this.state);
    if (c.solved + c.proposed + c.blocked + c.planned === 0) return this.state.pullRequest || null;
    const status = c.blocked > 0 ? 'blocked' : c.proposed > 0 ? 'pr_ready' : c.planned > 0 ? 'fix_pending' : 'passed';
    const keyBefore = `${c.solved}/${c.proposed}/${c.blocked}/${c.planned}/${this.state.pullRequest?.prUrl || ''}`;
    if (!force && keyBefore === this.state.lastPublishedKey && this.state.pullRequest) return this.state.pullRequest;
    // Reporter AI thought before the PR report is written, so the PR
    // morning report carries a real Reporter thought (not success 0).
    let summaryText = spoken(this.state, status);
    if (!opts.skipReporter && this.brain.enabled !== false) {
      const reporterThought = await this.think('reporter',
        'Write the morning summary from all previous agent thoughts. summary = spoken summary, at most 45 words, truthful about solved/proposed/blocked.',
        { status, counts: c, completed: this.state.completed, proposed: this.state.proposed || [], blocked: this.state.blocked,
          sonarIssues: this.state.scoutExtras?.counts?.sonarIssues || 0, brokenLinks: this.state.scoutExtras?.counts?.brokenLinks || 0 });
      summaryText = validSpokenSummary(reporterThought?.summary) || summaryText;
    }
    this.state.aiStatus = this.aiStatus();
    c = continuousCounts(this.state);
    const previousPrUrl = this.state.pullRequest?.prUrl || null;
    let report = markdown(this.state, status, summaryText);
    let reportFile = null;
    if (c.proposed > 0 || c.blocked > 0) {
      reportFile = 'nightshift-report.md';
      await fs.writeFile(safeJoinInside(this.state.prContext.root, reportFile), report, 'utf8');
    }
    const relReadme = path.relative(this.state.prContext.root, safeJoinInside(this.state.repositoryPath, 'README.md'));
    const tasks = [...(this.state.proposed || []), ...this.state.blocked];
    const fixed = [...this.state.completed.map((t) => ({ ...t, applied: true })), ...this.state.planned.map((t) => ({ ...t, applied: false }))];
    const doFinalize = (bodyReport) => finalizePullRequest(this.state.prContext, {
      runId: this.state.runId, ghCommand: this.options.ghCommand,
      title: `Night Shift: README maintenance (${status})`,
      body: buildPrBody({ runId: this.state.runId, status, summary: { plannedChanges: c.planned, appliedChanges: c.solved },
        markdown: bodyReport, tasks, fixed, aiStatus: this.state.aiStatus, prText: prText(this.state) }),
      files: [...new Set([relReadme, reportFile].filter(Boolean))]
    });
    let pullRequest = await doFinalize(report);
    this.state.pullRequest = pullRequest;
    if (pullRequest.prUrl && pullRequest.prUrl !== previousPrUrl) {
      // PR URL now known: regenerate report + PR body with the real link
      // (never a placeholder) and update the same PR with a second commit.
      report = markdown(this.state, status, summaryText);
      await this.ensurePrBranch();
      if (reportFile) await fs.writeFile(safeJoinInside(this.state.prContext.root, reportFile), report, 'utf8');
      const updated = await doFinalize(report);
      if (updated.prUrl || updated.status === 'pr_updated') pullRequest = { ...updated, prUrl: updated.prUrl || pullRequest.prUrl };
      this.state.pullRequest = pullRequest;
    }
    this.state.lastPublishedKey = keyBefore;
    this.state.marigoldDirty = false;
    await this.emit('pull_request', { agent: 'reporter', status: pullRequest.status,
      summary: pullRequest.status === 'pr_updated' ? `Pull request updated: ${pullRequest.prUrl || pullRequest.branch}`
        : pullRequest.prUrl ? `Pull request created: ${pullRequest.prUrl}`
        : `PR branch ${pullRequest.branch}: ${pullRequest.status}. ${pullRequest.command || pullRequest.message || ''}` });
    await this.publishReport(this.state.finishedAt ? status : 'running', this.state.finishedAt ? { spokenSummary: summaryText } : {});
    return pullRequest;
  }

  /** Dashboard control file: pause/resume/stop/sync_now/scan_now/create_pr. */
  async pollControl() {
    if (!this.controlFile) return null;
    let control;
    try { control = JSON.parse(await fs.readFile(this.controlFile, 'utf8')); } catch { return null; }
    if (!control?.id || control.id === this.state.lastControlId) return null;
    this.state.lastControlId = control.id;
    const action = control.action;
    if (action === 'pause' && !this.state.paused) {
      this.state.paused = true;
      await this.emit('paused', { status: 'paused', summary: 'Paused from dashboard. Heartbeat continues; solving and sync held.' });
      return 'pause';
    }
    if (action === 'resume' && this.state.paused) {
      this.state.paused = false;
      await this.emit('resumed', { status: 'running', summary: 'Resumed from dashboard. Solving and sync continue.' });
      return 'resume';
    }
    if (['stop', 'sync_now', 'scan_now', 'create_pr'].includes(action)) {
      await this.emit('control_received', { status: action, summary: `Dashboard control received: ${action}.` });
      return action;
    }
    return null;
  }

  /** Hold while paused (heartbeat keeps reporting). Returns 'stop' if stopped. */
  async waitWhilePaused() {
    while (this.state.paused) {
      const action = await this.pollControl();
      if (action === 'stop') return 'stop';
      if (!this.state.paused) break;
      await sleep(this.controlPollMs);
    }
    return null;
  }

  /** SonarQube + broken-link Scout extras. Read-only, never fails the run. */
  async refreshExtras() {
    let extras;
    try { extras = await runScoutExtras(this.state.repositoryPath, this.options); }
    catch (err) { await this.emit('link_check', { agent: 'scout', status: 'unavailable', summary: `Scout extras unavailable: ${err.message}` }); return null; }
    this.state.scoutExtras = extras;
    if (extras.sonar.status === 'skipped') {
      await this.emit('sonar_skipped', { agent: 'scout', status: 'skipped', summary: extras.sonar.reason });
    } else {
      await this.emit('sonar_issues', { agent: 'scout', status: extras.sonar.status,
        summary: extras.sonar.status === 'completed' ? `SonarQube Scout found ${extras.counts.sonarIssues} open issue(s); proposed in PR, no fix invented.` : `SonarQube Scout unavailable: ${extras.sonar.reason}` });
    }
    await this.emit('link_check', { agent: 'scout', status: extras.links.status,
      summary: `README link check: ${extras.counts.linksChecked} public checked, ${extras.counts.brokenLinks} broken (404/410), ${extras.links.unknown?.length || 0} unknown, ${extras.counts.linksSkippedLocal || 0} skipped-local. Broken links proposed in PR.` });
    const seen = new Set(this.state.findingsKeys);
    const fresh = extras.findings.filter((f) => !seen.has(`${f.kind}:${f.detail}`));
    for (const f of fresh) {
      this.state.findingsKeys.push(`${f.kind}:${f.detail}`);
      (this.state.proposed ||= []).push({ ...f, command: f.title, finishedAt: now() });
    }
    if (fresh.length) {
      await this.think('scout', `New SonarQube/broken-link/project findings (${fresh.length}) are propose_in_pr only. Explain them simply with file:line for Triager/Reporter; never invent a fix, version, or secret.`,
        { findings: fresh });
      await this.emit('task_proposed', { agent: 'reporter', status: 'pr_ready', summary: `${fresh.length} SonarQube/link/project finding(s) proposed in PR for maintainer review.`, decision: 'accepted', fromAgent: 'scout', toAgent: 'reporter' });
      await this.publishReport('running');
    }
    return extras;
  }

  async solvePhase() {
    await this.ensurePrBranch();
    while (true) {
      await this.emit('agent_started', { agent: 'scout', status: 'started', summary: 'Scout scanning README commands.' });
      const scout = await scoutRepository(this.state.repositoryPath);
      await this.emit('agent_completed', { agent: 'scout', status: 'completed', summary: scout.missing.length ? `Found ${scout.missing.length} missing command(s): ${scout.missing.join(', ')}.` : 'No missing README commands found.', decision: 'accepted', fromAgent: 'scout', toAgent: 'triager' });
      const triage = triageScoutResult(scout);
      if (triage.status === 'failed') throw new Error(triage.error);

      const processed = new Set(this.state.processedKeys);
      // Resume: a queued task from checkpoint goes first, then fresh scan tasks.
      const fresh = triage.tasks.filter((t) => !processed.has(this.processedKey(t)));
      if (fresh.length) {
        // AI handoff chain for new work only (never on heartbeat/rescan).
        await this.think('scout', `Interpret these missing README commands and hand your reasoning to Triager: ${fresh.map((t) => t.command).join(', ')}`,
          { missing: scout.missing, scriptKeys: scout.scriptKeys });
        const triagerThought = await this.thinkTriager(fresh, scout.scriptKeys);
        this.decisionOverrides = { ...(this.decisionOverrides || {}), ...applyTriagerThought(fresh, triagerThought, { required: this.brain.required === true, brain: this.brain, scriptKeys: scout.scriptKeys }) };
        triage.summary = recountTriage(triage.tasks);
      }
      await this.emit('agent_completed', { agent: 'triager', status: 'completed', summary: `${triage.summary.safeAutoFix} safe auto-fix, ${triage.summary.proposeInPr || 0} propose in PR, ${triage.summary.extremeHumanApproval || 0} extreme approval.` });
      const queuedKeys = new Set(this.state.queue.map((t) => this.processedKey(t)));
      this.state.queue = [...this.state.queue, ...fresh.filter((t) => !queuedKeys.has(this.processedKey(t)))];
      await this.emit('queue_created', { agent: 'triager', status: this.state.queue.length ? 'queued' : 'empty', summary: this.state.queue.length ? `Queue: ${this.state.queue.map((t) => t.command).join(' -> ')}` : 'Queue empty. No safe or blocked task remains.' });

      if (this.state.queue.length === 0) return;

      while (this.state.queue.length > 0) {
        const controlAction = await this.pollControl();
        if (controlAction === 'stop' || await this.waitWhilePaused() === 'stop') return 'stopped';
        const task = this.state.queue[0];
        this.state.currentTask = task.command;
        const started = Date.now();
        await this.emit('task_started', { agent: task.decision === 'safe_auto_fix' ? 'fixer' : 'triager', status: 'started', command: task.command, task, summary: `Task ${task.command}: ${task.decision}.`, decision: task.decision === 'extreme_human_approval' ? 'rerouted' : 'accepted', fromAgent: 'triager', toAgent: task.decision === 'safe_auto_fix' ? 'fixer' : task.decision === 'propose_in_pr' ? 'reporter' : 'human' });

        await this.think('fixer', `Propose the exact plan for task 'npm run ${task.command}' (${task.decision}), building on Scout and Triager thoughts. Only a README typo fix to an existing script may be applied.`,
          { task: { command: task.command, decision: task.decision, reason: task.reason, proposedAction: task.proposedAction }, mode: this.state.mode });
        if (task.decision === 'propose_in_pr') {
          await this.think('verifier', `Review the PR-proposal decision for 'npm run ${task.command}'. No script may be invented.`,
            { task: { command: task.command, decision: task.decision } });
          this.state.queue.shift();
          (this.state.proposed ||= []).push({ command: task.command, decision: task.decision, reason: task.reason, suggestion: task.suggestion, file: task.file || 'README.md', line: task.line ?? null, lines: task.lines || [], finishedAt: now() });
          this.state.processedKeys.push(this.processedKey(task));
          this.state.currentTask = null;
          this.tasksThisSession++;
          await this.emit('task_proposed', { agent: 'reporter', status: 'pr_ready', command: task.command, task, durationMs: Date.now() - started, summary: `${task.command} proposed in PR for maintainer review. No approval gate. Continuing.`, decision: 'accepted', fromAgent: 'triager', toAgent: 'reporter' });
        } else if (task.decision !== 'safe_auto_fix') {
          await this.think('verifier', `Review the extreme-approval block for risky 'npm run ${task.command}'. It must never be auto-fixed or run.`,
            { task: { command: task.command, decision: task.decision } });
          this.state.queue.shift();
          this.state.blocked.push({ command: task.command, decision: task.decision, reason: task.reason, file: task.file || 'README.md', line: task.line ?? null, lines: task.lines || [], finishedAt: now() });
          this.state.processedKeys.push(this.processedKey(task));
          this.state.currentTask = null;
          this.tasksThisSession++;
          await this.emit('task_blocked', { agent: 'triager', status: 'blocked', command: task.command, task, durationMs: Date.now() - started, summary: `${task.command} extreme case: human approval required. Continuing with next task.`, decision: 'rerouted', fromAgent: 'triager', toAgent: 'human' });
        } else {
          const fix = await fixSingleTask(this.state.repositoryPath, task, scout.scriptKeys, this.state.applySafe);
          if (fix.status === 'applied') this.state.marigoldDirty = true;
          const verifier = await verifyRepository(this.state.repositoryPath, false, { decisionOverrides: this.decisionOverrides || {} });
          await this.think('verifier', `Review the deterministic verification after fixing 'npm run ${task.command}'. You cannot change the verified status.`,
            { task: { command: task.command, decision: task.decision }, fixStatus: fix.status, verifierStatus: verifier.status, missingCommands: verifier.missingCommands });
          this.state.queue.shift();
          this.state.processedKeys.push(this.processedKey(task));
          this.state.currentTask = null;
          this.tasksThisSession++;
          if (fix.status === 'applied') {
            this.state.completed.push({ command: task.command, from: fix.change.from, to: fix.change.to, applied: true, file: fix.change.file || 'README.md', line: fix.change.line ?? task.line ?? null, lines: fix.change.lines || task.lines || [], verifierStatus: verifier.status, finishedAt: now() });
            await this.emit('task_completed', { agent: 'fixer', status: 'completed', command: task.command, task, durationMs: Date.now() - started, summary: `Solved ${fix.change.from} -> ${fix.change.to}. Verifier: ${verifier.status}.`, decision: 'accepted', fromAgent: 'fixer', toAgent: 'verifier' });
          } else if (fix.status === 'planned') {
            this.state.planned.push({ command: task.command, from: fix.change.from, to: fix.change.to, applied: false, file: fix.change.file || 'README.md', line: fix.change.line ?? task.line ?? null, lines: fix.change.lines || task.lines || [], verifierStatus: verifier.status, finishedAt: now() });
            await this.emit('task_completed', { agent: 'fixer', status: 'planned', command: task.command, task, durationMs: Date.now() - started, summary: `Planned ${fix.change.from} -> ${fix.change.to} (dry-run, nothing edited). Verifier: ${verifier.status}.`, decision: 'accepted', fromAgent: 'fixer', toAgent: 'verifier' });
          } else {
            this.state.blocked.push({ command: task.command, decision: task.decision, reason: fix.reason, file: task.file || 'README.md', line: task.line ?? null, lines: task.lines || [], finishedAt: now() });
            await this.emit('task_blocked', { agent: 'fixer', status: 'blocked', command: task.command, task, durationMs: Date.now() - started, summary: `${task.command} blocked: ${fix.reason}`, decision: 'rejected', fromAgent: 'fixer', toAgent: 'human' });
          }
        }
        await this.publishReport('running');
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
          clearInterval(heartbeat); clearInterval(syncTimer); clearInterval(controlTimer); clearTimeout(timer);
          for (const w of watchers) { try { w.close(); } catch { /* closed */ } }
          resolve(value);
        };
        const timer = setTimeout(() => finish(null), Math.max(0, endTime - Date.now()));
        const heartbeat = setInterval(() => {
          void (async () => {
            const scout = await scoutRepository(this.state.repositoryPath);
            const missing = scout.missingCommands || [];
            await this.emit('heartbeat', { agent: 'scout', status: 'watching', summary: this.state.paused ? 'Paused. Heartbeat alive; solving and sync held until Resume.' : `Scout rescanned README and package.json: ${missing.length} missing command(s)${missing.length ? ' (' + missing.join(', ') + ')' : ', repo clean'}. Watching for changes, solving immediately when found.` });
            await this.publishReport('running');
            const processedCmds = new Set(this.state.processedKeys.map((k) => k.split(':')[0]));
            if (!this.state.paused && missing.some((c) => !processedCmds.has(c))) finish('heartbeat found new task');
          })().catch(() => {});
        }, this.heartbeatMs);
        // Auto-sync: fetch origin every sync interval (default 1 minute).
        // Heartbeat itself never calls AI; sync only wakes solving when
        // origin/<base> actually moved and was safely applied.
        let syncing = false;
        const syncTimer = setInterval(() => {
          if (syncing || done || this.state.paused) return;
          syncing = true;
          void this.syncCheck().then((result) => {
            if (result?.status === 'updated') finish(`remote origin/${result.baseBranch} ${result.range}`);
          }).catch(() => {}).finally(() => { syncing = false; });
        }, Math.max(100, this.syncMs));
        const controlTimer = setInterval(() => {
          if (done) return;
          void this.pollControl().then((action) => {
            if (action && ['stop', 'sync_now', 'scan_now', 'create_pr'].includes(action)) finish(`control:${action}`);
          }).catch(() => {});
        }, this.controlPollMs);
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
      if (changed === 'control:stop') return 'stopped';
      if (changed === 'control:create_pr') {
        await this.ensurePrBranch();
        await this.publishPr(true);
        baseline = await this.fileHashes();
        continue;
      }
      if (await this.waitWhilePaused() === 'stop') return 'stopped';
      this.state.watchState = 'solving';
      await this.emit('file_changed', { agent: 'scout', status: 'changed', summary: `${changed} changed. Solving immediately, no interval wait.` });
      await this.syncCheck();
      await this.refreshExtras();
      const result = await this.solvePhase();
      await this.publishPr();
      baseline = await this.fileHashes();
      if (result === 'interrupted') return 'interrupted';
      if (result === 'stopped') return 'stopped';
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
      await this.ensureAi();
      // Ignore control actions written before this run started.
      try {
        const existing = JSON.parse(await fs.readFile(this.controlFile, 'utf8'));
        if (existing?.id) this.state.lastControlId = existing.id;
      } catch { /* no control file yet */ }
      if (this.state.createPr && !this.state.prContext?.ok) {
        this.state.prContext = await preparePrBranch(this.state.repositoryPath, this.state.runId);
        await this.emit('pr_branch', { agent: 'fixer', status: this.state.prContext.ok ? 'prepared' : 'failed', summary: this.state.prContext.ok ? `PR branch ${this.state.prContext.branch} prepared. Agents never push to main.` : `PR branch failed: ${this.state.prContext.error}` });
        if (!this.state.prContext.ok) throw new Error(this.state.prContext.error);
      }
      await this.syncCheck();
      await this.refreshExtras();
      await this.publishReport('running');
      let result = await this.solvePhase();
      await this.publishPr();
      await this.publishReport('running'); // initial queue complete
      if (result !== 'interrupted') result = await this.watchPhase();
      const c = continuousCounts(this.state);
      const status = result === 'stopped' ? 'stopped'
        : result === 'interrupted' ? 'interrupted'
        : c.blocked > 0 ? 'blocked'
        : c.proposed > 0 ? 'pr_ready'
        : c.planned > 0 ? 'fix_pending' : 'passed';
      this.state.status = status;
      this.state.finishedAt = now();
      this.state.currentTask = null;
      const reporterThought = ['interrupted', 'stopped'].includes(status) ? null : await this.think('reporter',
        'Write the morning summary from all previous agent thoughts. summary = spoken summary, at most 45 words, truthful about solved/proposed/blocked.',
        { status, counts: c, completed: this.state.completed, proposed: this.state.proposed || [], blocked: this.state.blocked, sonarIssues: this.state.scoutExtras?.counts?.sonarIssues || 0, brokenLinks: this.state.scoutExtras?.counts?.brokenLinks || 0 });
      const spokenSummary = validSpokenSummary(reporterThought?.summary) || spoken(this.state, status);
      this.state.aiStatus = this.aiStatus();
      let pullRequest = this.state.pullRequest || null;
      if (this.state.createPr && !['interrupted', 'stopped'].includes(status) && this.state.prContext?.ok) {
        await this.ensurePrBranch();
        pullRequest = await this.publishPr(true, { skipReporter: true }) || pullRequest;
      }
      const finalResult = await this.publishReport(status, { spokenSummary });
      await this.emit(status === 'interrupted' ? 'run_interrupted' : status === 'stopped' ? 'run_stopped' : 'run_completed', { agent: 'reporter', status, summary: `Continuous mode ${status}. Solved ${c.solved}, planned ${c.planned}, proposed ${c.proposed}, blocked ${c.blocked}, remaining ${c.remaining}.`, decision: status === 'blocked' ? 'rerouted' : 'accepted', fromAgent: 'verifier', toAgent: status === 'blocked' ? 'human' : 'reporter' });
      await this.checkpoint();
      return finalResult;
    } catch (err) {
      const aiFailed = err.code === 'AI_FAILED';
      this.state.status = aiFailed ? 'blocked' : 'failed';
      this.state.finishedAt = now();
      this.state.aiStatus = this.aiStatus();
      try {
        const summaryText = aiFailed ? `AI FAILED. Task blocked, not solved. ${this.aiStatus().lastError || err.message}` : spoken(this.state, 'failed');
        const failResult = await this.publishReport(this.state.status, { spokenSummary: summaryText, error: err.message });
        failResult.ai_status = this.aiStatus().ai_status;
        await this.emit('run_failed', { status: this.state.status, summary: aiFailed ? `AI FAILED - task blocked, not solved: ${err.message}` : `Continuous mode failed: ${err.message}`, error: err.message });
        if (aiFailed) { await this.checkpoint(); return failResult; }
      } catch { /* keep original error */ }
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
    processedKeys: [], scoutExtras: null, findingsKeys: [], currentTask: null, watchState: 'solving', aiThoughts: [], aiStatus: null, sync: {}, baseBranch: options.baseBranch || null, marigoldDirty: false, lastPublishedKey: null,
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
