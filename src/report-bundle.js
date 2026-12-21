/**
 * Report bundle view for the dashboard Reports page.
 * Every card must come from the SAME runId. If the newest run is still
 * running and latest-result.json belongs to an older run, the bundle is
 * built from the live continuous state only — never mixed with the old
 * run's spoken summary / PR / status.
 */
const TERMINAL = ['passed', 'pr_ready', 'fix_pending', 'blocked', 'failed', 'stopped', 'interrupted'];
export const FRESH_MS = 180000; // heartbeat is 60s; 3 missed = stale

export function countsOf(source) {
  if (source?.counts) return source.counts;
  const solved = source?.completed?.length ?? source?.summary?.appliedChanges ?? 0;
  const planned = source?.planned?.length ?? source?.summary?.plannedChanges ?? 0;
  const proposed = source?.proposed?.length ?? source?.summary?.proposeInPr ?? 0;
  const blocked = source?.blocked?.length ?? source?.summary?.extremeHumanApproval ?? 0;
  const remaining = source?.queue?.length ?? 0;
  return { solved, planned, proposed, blocked, remaining, totalProcessed: solved + planned + proposed + blocked };
}

export function successRateOf(counts) {
  const total = counts?.totalProcessed ?? ((counts?.solved || 0) + (counts?.planned || 0) + (counts?.proposed || 0) + (counts?.blocked || 0));
  return total > 0 ? ((counts.solved || 0) + (counts.planned || 0)) / total : null;
}

export function statusLabelOf(status, finishedAt) {
  if (status === 'running') return 'Running';
  if (['passed', 'pr_ready', 'fix_pending'].includes(status)) return finishedAt ? 'Completed' : 'Running';
  if (!status) return 'Waiting';
  return String(status).replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Truthful per-run status: Running only when state/heartbeat is fresh. */
export function deriveRunStatus(run, nowMs = Date.now()) {
  if (run.finalStatus) return run.finalStatus;
  if (run.finishedAt && TERMINAL.includes(run.status)) return run.status;
  const last = run.lastEventAt || run.updatedAt || run.startedAt;
  const fresh = last && (nowMs - new Date(last).getTime()) <= FRESH_MS;
  if ((run.status === 'running' || run.watchState) && fresh) return 'running';
  if (run.status && TERMINAL.includes(run.status)) return run.status;
  return 'stopped';
}

function spokenFor(status, counts, aiStatus) {
  if (status === 'running') {
    return `Marigold is running. Solved ${counts.solved}, proposed ${counts.proposed}, blocked ${counts.blocked}, queue ${counts.remaining}. AI ${aiStatus?.ai_status || aiStatus?.status || 'waiting'}. Report updates after each task.`;
  }
  return null;
}

function markdownFor(bundle) {
  const c = bundle.counts;
  const lines = [
    '# Marigold Report', '',
    `Run ID: ${bundle.runId}`,
    `Status: ${bundle.statusLabel}${bundle.finishedAt ? ` (finished ${bundle.finishedAt})` : ` (updated ${bundle.updatedAt})`}`,
    `Started: ${bundle.startedAt || 'unknown'}`,
    `Runtime: ${bundle.elapsedMs}ms`,
    `Success rate: ${bundle.successRate == null ? 'no tasks processed yet' : `${Math.round(bundle.successRate * 100)}% (${c.solved + c.planned}/${c.totalProcessed} solved or planned)`}`,
    `Solved: ${c.solved} · Proposed in PR: ${c.proposed} · Blocked: ${c.blocked} · Queue: ${c.remaining}`,
    `Severity: simple ${bundle.severityCounts.simple}, complex ${bundle.severityCounts.complex}, extreme ${bundle.severityCounts.extreme}`,
    `AI status: ${bundle.aiStatus?.ai_status || bundle.aiStatus?.status || 'waiting'}`,
    `Pull request: ${bundle.pullRequest?.prUrl || (bundle.pullRequest?.branch ? `not created yet (branch ${bundle.pullRequest.branch})` : 'not created yet')}`,
    '', '## Spoken summary', bundle.spokenSummary || 'No spoken summary yet.', ''
  ];
  const item = (t, verb) => `- ${verb}: ${t.from && t.to ? `${t.from} -> ${t.to}` : t.title || t.command || 'task'} at ${t.file || 'README.md'}:${t.line ?? 'line not found'}`;
  lines.push('## What was fixed', ...(bundle.completed.length ? bundle.completed.map((t) => item(t, 'Fixed')) : ['- none yet']), '');
  lines.push('## What maintainer must decide', ...(bundle.proposed.length ? bundle.proposed.map((t) => item(t, 'Decide')) : ['- none']), '');
  lines.push('## Blocked (extreme)', ...(bundle.blocked.length ? bundle.blocked.map((t) => item(t, 'Blocked')) : ['- none']), '');
  return lines.join('\n');
}

/**
 * Pick/build the single latest report bundle.
 * Newest source wins by run start/update; fields never cross runIds.
 */
export function buildReportBundle({ latestResult = null, continuousState = null, nowMs = Date.now() } = {}) {
  const state = continuousState;
  const latest = latestResult;
  const stateTime = state ? new Date(state.updatedAt || state.reportUpdatedAt || state.startedAt || 0).getTime() : 0;
  const latestTime = latest ? new Date(latest.updatedAt || latest.finishedAt || latest.startedAt || 0).getTime() : 0;
  // Live state is the newest run: use it alone unless latest-result is
  // the same run and at least as fresh (the normal bundle case).
  const useState = state && (!latest || (state.runId !== latest.runId && stateTime >= latestTime));
  const source = useState ? state : latest;
  if (!source) return null;
  const sameRunLatest = latest && source.runId === latest.runId ? latest : null;
  const counts = countsOf(source.counts ? source : (sameRunLatest || source));
  const startedAt = source.startedAt || sameRunLatest?.startedAt || null;
  const rawFinishedAt = source.finishedAt || sameRunLatest?.finishedAt || null;
  let status = source.status || sameRunLatest?.status || 'running';
  if (useState) {
    status = deriveRunStatus({ ...source, lastEventAt: source.updatedAt || source.lastEvent?.timestamp }, nowMs);
    if (status === 'running') { /* live */ }
    else if (!TERMINAL.includes(status)) status = 'stopped';
  }
  const finishedAt = status === 'running' ? null : rawFinishedAt;
  const elapsedMs = startedAt
    ? Math.max(0, (finishedAt ? new Date(finishedAt).getTime() : nowMs) - new Date(startedAt).getTime())
    : (source.elapsedMs ?? source.durationMs ?? 0);
  const aiStatus = source.aiStatus || sameRunLatest?.aiStatus || null;
  const bundle = {
    runId: source.runId || sameRunLatest?.runId || null,
    status,
    outcomeStatus: source.outcomeStatus || sameRunLatest?.outcomeStatus || status,
    statusLabel: statusLabelOf(status, finishedAt),
    phase: status === 'running' ? 'running' : 'completed',
    repositoryPath: source.repositoryPath || sameRunLatest?.repositoryPath || null,
    mode: source.mode || sameRunLatest?.mode || null,
    startedAt, finishedAt,
    updatedAt: source.reportUpdatedAt || source.updatedAt || sameRunLatest?.updatedAt || new Date(nowMs).toISOString(),
    endTime: source.endTime || sameRunLatest?.endTime || null,
    elapsedMs, durationMs: elapsedMs, runtimeMs: elapsedMs,
    successRate: successRateOf(counts),
    severityCounts: { simple: counts.solved + counts.planned, complex: counts.proposed, extreme: counts.blocked },
    counts,
    completed: source.completed || sameRunLatest?.completed || [],
    planned: source.planned || sameRunLatest?.planned || [],
    proposed: source.proposed || sameRunLatest?.proposed || [],
    blocked: source.blocked || sameRunLatest?.blocked || [],
    queue: source.queue || sameRunLatest?.queue || [],
    pullRequest: source.pullRequest || sameRunLatest?.pullRequest || null,
    aiThoughts: source.aiThoughts || sameRunLatest?.aiThoughts || [],
    aiStatus,
    scoutExtras: source.scoutExtras || sameRunLatest?.scoutExtras || null,
    cloudStatus: source.cloudStatus || sameRunLatest?.cloudStatus || null,
    spokenSummary: null,
    markdown: null
  };
  bundle.spokenSummary = (useState ? source.spokenSummary : null)
    || sameRunLatest?.spokenSummary
    || spokenFor(status, counts, aiStatus)
    || 'No spoken summary yet.';
  // A running bundle must never carry an old failure summary from this
  // same state file either: regenerate the live line when counts moved.
  if (status === 'running' && /AI FAILED|no decision/i.test(bundle.spokenSummary) && counts.solved > 0) {
    bundle.spokenSummary = spokenFor(status, counts, aiStatus);
  }
  bundle.markdown = (!useState && latest?.markdown) || markdownFor(bundle);
  return bundle;
}

/** Enrich one recent-run row with truthful status + summary + its own MD. */
export function enrichRun(run, nowMs = Date.now()) {
  const status = deriveRunStatus(run, nowMs);
  const counts = countsOf(run);
  const startedMs = run.startedAt ? new Date(run.startedAt).getTime() : null;
  const endMs = run.finishedAt ? new Date(run.finishedAt).getTime()
    : status === 'running' ? nowMs
    : run.lastEventAt ? new Date(run.lastEventAt).getTime() : null;
  const durationMs = startedMs && endMs ? Math.max(0, endMs - startedMs) : (run.elapsedMs ?? run.durationMs ?? null);
  const bundle = buildReportBundle({ latestResult: run.result || null, continuousState: run.checkpoint || null, nowMs });
  return {
    runId: run.runId,
    startedAt: run.startedAt || bundle?.startedAt || null,
    finishedAt: status === 'running' ? null : (run.finishedAt || bundle?.finishedAt || null),
    updatedAt: run.lastEventAt || run.updatedAt || bundle?.updatedAt || null,
    mode: run.mode || bundle?.mode || null,
    repositoryPath: run.repositoryPath || bundle?.repositoryPath || null,
    status,
    finalStatus: status === 'running' ? null : status,
    statusLabel: statusLabelOf(status, run.finishedAt || bundle?.finishedAt),
    counts: bundle?.counts || counts,
    successRate: successRateOf(bundle?.counts || counts),
    durationMs,
    summaryLine: `Solved ${(bundle?.counts || counts).solved} · Proposed ${(bundle?.counts || counts).proposed} · Blocked ${(bundle?.counts || counts).blocked}`,
    spokenSummary: bundle?.spokenSummary || run.spokenSummary || null,
    pullRequest: bundle?.pullRequest || run.pullRequest || null,
    markdown: run.markdown || bundle?.markdown || null,
    decisions: run.decisions || { accepted: 0, rejected: 0, rerouted: 0 }
  };
}
