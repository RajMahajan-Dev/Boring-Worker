export function initialRunState() {
  return {
    status: 'idle',
    activeAgentIndex: -1,
    signalOrbState: 'idle',
    thoughtLineWorking: false,
    thoughtLineLabel: 'Ready to run',
    decisionLabels: {
      'scout-triager': null,
      'triager-fixer': null,
      'triager-human': null,
      'fixer-verifier': null,
      'verifier-reporter': null
    },
    audioPlaying: false,
    decisionPanel: null
  };
}

export function reduceRunState(state, event) {
  switch (event.type) {
    case 'START_RUN':
      return {
        ...state,
        status: 'running',
        activeAgentIndex: 0,
        signalOrbState: 'thinking',
        thoughtLineWorking: true,
        thoughtLineLabel: 'Running pipeline...',
        decisionLabels: {
          'scout-triager': null,
          'triager-fixer': null,
          'triager-human': null,
          'fixer-verifier': null,
          'verifier-reporter': null
        },
        decisionPanel: null
      };

    case 'AGENT_STARTED': {
      const agentMap = { scout: 0, triager: 1, fixer: 2, verifier: 3, reporter: 4 };
      const idx = agentMap[event.agent] ?? state.activeAgentIndex;
      return {
        ...state,
        activeAgentIndex: idx
      };
    }

    case 'DECISION': {
      const { from, to, decision } = event;
      const key = `${from}-${to}`;
      return {
        ...state,
        decisionLabels: {
          ...state.decisionLabels,
          [key]: decision
        }
      };
    }

    case 'PIPELINE_RESULT': {
      const finalStatus = event.result.status;
      const extreme = (event.result.summary?.extremeHumanApproval ?? 0) > 0;
      const extremeCommand = event.result.results?.triager?.tasks?.find((t) => t.decision === 'extreme_human_approval')?.command;
      return {
        ...state,
        status: finalStatus,
        activeAgentIndex: 4,
        signalOrbState: 'idle',
        thoughtLineWorking: false,
        thoughtLineLabel: finalStatus === 'passed' ? 'Repository is clean' : 'Pipeline complete',
        decisionPanel: extreme ? { command: extremeCommand || event.result.summary.missingCommands[0], runId: event.result.runId } : null
      };
    }

    case 'PIPELINE_ERROR':
      return {
        ...state,
        status: 'failed',
        signalOrbState: 'idle',
        thoughtLineWorking: false,
        thoughtLineLabel: 'Pipeline failed'
      };

    case 'AUDIO_START':
      return {
        ...state,
        audioPlaying: true,
        signalOrbState: 'speaking'
      };

    case 'AUDIO_END':
      return {
        ...state,
        audioPlaying: false,
        signalOrbState: 'idle'
      };

    default:
      return state;
  }
}

export function filterLogs(events, filter) {
  if (!filter || filter === 'all') return events;
  return events.filter(e => e.decision === filter);
}

export const DEFAULT_REPOSITORY = '.';

export const AGENT_IDS = ['scout', 'triager', 'fixer', 'verifier', 'reporter'];

/** Truthful agent card states from real events only. No event = Waiting. */
export function deriveAgentStates(events = [], result = null) {
  const states = {};
  for (const id of AGENT_IDS) states[id] = { status: 'pending', label: 'Waiting', action: 'Waiting', summary: '' };
  for (const e of events) {
    if (!e.agent || !states[e.agent]) continue;
    if (e.event === 'agent_started' || e.event === 'task_started') {
      states[e.agent] = { status: 'running', label: 'Running', action: e.summary || 'Working', summary: e.summary || '' };
    } else if (e.event === 'agent_completed' || e.event === 'task_completed') {
      states[e.agent] = { status: 'done', label: 'Completed', action: e.summary || 'Completed', summary: e.summary || '' };
    } else if (e.event === 'task_proposed') {
      states[e.agent] = { status: 'done', label: 'PR ready', action: e.summary || 'Proposed in PR', summary: e.summary || '' };
    } else if (e.event === 'task_blocked') {
      states[e.agent] = { status: 'failed', label: 'Blocked', action: e.summary || 'Blocked', summary: e.summary || '' };
    } else if (e.event === 'agent_failed' || e.event === 'run_failed') {
      states[e.agent] = { status: 'failed', label: 'Failed', action: e.summary || 'Failed', summary: e.summary || '' };
    } else if (e.event === 'heartbeat' || e.event === 'watch_started') {
      states[e.agent] = { status: 'running', label: 'Watching', action: e.summary || 'Watching', summary: e.summary || '' };
    }
  }
  if (result?.timeline) {
    for (const entry of result.timeline) {
      if (!states[entry.agent]) continue;
      const done = ['completed', 'passed', 'no_action', 'dry_run', 'awaiting_human', 'blocked', 'fix_pending', 'pr_ready'].includes(entry.status);
      states[entry.agent] = {
        status: entry.status === 'failed' ? 'failed' : done ? 'done' : states[entry.agent].status,
        label: entry.status === 'failed' ? 'Failed' : done ? 'Completed' : states[entry.agent].label,
        action: entry.summary || states[entry.agent].action,
        summary: entry.summary || ''
      };
    }
  }
  return states;
}

export function decisionLabelsFromEvents(events = []) {
  const labels = { 'scout-triager': null, 'triager-fixer': null, 'triager-human': null, 'fixer-verifier': null, 'verifier-reporter': null, 'verifier-human': null };
  for (const e of events) {
    if (e.decision && e.fromAgent && e.toAgent) labels[`${e.fromAgent}-${e.toAgent}`] = e.decision;
  }
  return labels;
}

export function latestRunSummary(events = [], runs = [], latestResult = null, continuousState = null) {
  const last = events.length ? events[events.length - 1] : null;
  const counts = continuousState?.counts || (latestResult?.counts) || {
    solved: latestResult?.summary?.appliedChanges ?? 0,
    planned: latestResult?.summary?.plannedChanges ?? 0,
    proposed: latestResult?.summary?.proposeInPr ?? 0,
    blocked: latestResult?.summary?.extremeHumanApproval ?? 0,
    remaining: continuousState?.queue?.length ?? 0
  };
  return {
    status: continuousState?.status === 'running' ? 'running' : (latestResult?.status || runs[0]?.finalStatus || 'idle'),
    runId: continuousState?.runId || latestResult?.runId || runs[0]?.runId || null,
    repositoryPath: continuousState?.repositoryPath || latestResult?.repositoryPath || runs[0]?.repositoryPath || null,
    currentTask: continuousState?.currentTask || null,
    queue: continuousState?.queue?.map((t) => t.command || t) || [],
    counts,
    watchState: continuousState?.watchState || null,
    lastEvent: last ? { event: last.event, timestamp: last.timestamp, summary: last.summary || '' } : null
  };
}

/** Repo status card state, driven only by real events/state. */
export function deriveRepoStatus(events = [], continuousState = null, result = null) {
  const lastRemote = [...events].reverse().find((e) => e.event === 'remote_update');
  const counts = continuousState?.counts || result?.counts || {};
  const blocked = counts.blocked ?? result?.summary?.extremeHumanApproval ?? 0;
  const pr = continuousState?.pullRequest || result?.pullRequest || null;
  const running = continuousState?.status === 'running';
  const queue = continuousState?.queue || [];
  if (blocked > 0) return { kind: 'extreme', label: 'Extreme approval needed', detail: 'A risky command is blocked. Nothing runs without you.' };
  if (running && (continuousState.currentTask || queue.length)) {
    return { kind: 'solving', label: 'New commit detected — solving…',
      detail: lastRemote?.summary || `Solving ${continuousState.currentTask || queue[0]?.command || 'queued task'} one by one.` };
  }
  if (running && lastRemote && continuousState.watchState === 'solving') {
    return { kind: 'solving', label: 'New commit detected — solving…', detail: lastRemote.summary };
  }
  if (pr && ['pr_created', 'pr_updated'].includes(pr.status)) {
    return { kind: 'pr', label: 'PR ready', detail: pr.prUrl ? `Pull request: ${pr.prUrl}` : `Branch ${pr.branch} pushed for review.` };
  }
  if (result?.status === 'pr_ready' || (counts.proposed || 0) > 0) {
    return { kind: 'pr', label: 'PR ready', detail: 'Unknown commands proposed in a pull request for maintainer review.' };
  }
  if (running || result?.status === 'passed' || continuousState?.status === 'passed') {
    return { kind: 'clean', label: 'Up to date & corrected', detail: running ? 'Watching origin and README. Heartbeat checks for new commits every minute.' : 'All README commands match package.json.' };
  }
  if (result?.status === 'fix_pending') return { kind: 'pr', label: 'Fix ready to review', detail: 'A safe README correction is planned. Run with PR mode to propose it.' };
  return { kind: 'idle', label: 'Waiting for first run', detail: 'Start Continuous Mode or Run Night Shift; real status will appear here.' };
}

/** Which flow node is active, from the latest real event. */
export function deriveFlowState(events = [], continuousState = null) {
  const last = events.length ? events[events.length - 1] : null;
  const nodeFor = (e) => {
    if (!e) return 'heartbeat';
    if (e.event === 'heartbeat' || e.event === 'watch_started') return 'router';
    if (e.event === 'remote_update' || e.event === 'file_changed' || e.event === 'sync_blocked') return 'router';
    if (e.event === 'pull_request') return 'pr';
    if (e.event === 'task_completed' || e.event === 'task_proposed') return 'verifier';
    if (e.event === 'task_started') return 'fixer';
    if (e.agent && AGENT_IDS.includes(e.agent)) return e.agent;
    return 'router';
  };
  const active = nodeFor(last);
  const dispatching = Boolean(last && ['remote_update', 'file_changed', 'task_started', 'ai_thought', 'queue_created'].includes(last.event))
    || Boolean(continuousState?.currentTask);
  return {
    active,
    dispatching,
    lastEvent: last ? { event: last.event, timestamp: last.timestamp, summary: last.summary || '' } : null,
    lastHeartbeat: [...events].reverse().find((e) => e.event === 'heartbeat')?.timestamp || null
  };
}

/** Real insight series + stats from logs/state. No invented numbers. */
export function deriveInsights(events = [], continuousState = null, result = null, now = Date.now()) {
  let solved = 0; let heartbeats = 0;
  const points = [];
  // Severity graph data: X = number of tasks, Y = severity
  // (1 simple/safe, 2 complex/propose, 3 extreme). Real task events only.
  const severityPoints = [];
  const severityCounts = { simple: 0, complex: 0, extreme: 0 };
  let taskCount = 0;
  for (const e of events) {
    const sev = e.event === 'task_completed' ? [1, 'simple'] : e.event === 'task_proposed' ? [2, 'complex'] : e.event === 'task_blocked' ? [3, 'extreme'] : null;
    if (sev) { taskCount++; severityCounts[sev[1]]++; severityPoints.push({ x: taskCount, y: sev[0], severity: sev[1], command: e.command || null, t: new Date(e.timestamp).getTime() }); }
  }
  for (const e of events) {
    if (e.event === 'task_completed') solved++;
    if (e.event === 'heartbeat') heartbeats++;
    if (['task_completed', 'heartbeat', 'queue_created', 'remote_update', 'run_started', 'run_completed'].includes(e.event)) {
      points.push({ t: new Date(e.timestamp).getTime(), solved: e.counts?.solved ?? solved, heartbeats, queue: Array.isArray(e.queue) ? e.queue.length : (e.counts?.remaining ?? 0) });
    }
  }
  const lastSyncEvent = [...events].reverse().find((e) => ['heartbeat', 'remote_update', 'sync_blocked', 'sync_unavailable'].includes(e.event));
  const startedAt = continuousState?.startedAt || result?.startedAt || events[0]?.timestamp || null;
  const finishedAt = continuousState?.finishedAt || result?.finishedAt || null;
  const uptimeMs = startedAt ? Math.max(0, (finishedAt ? new Date(finishedAt).getTime() : now) - new Date(startedAt).getTime()) : null;
  return {
    points: points.slice(-60),
    severityPoints, severityCounts, heartbeats,
    lastSync: lastSyncEvent?.timestamp || null,
    commitsPulled: events.filter((e) => e.event === 'remote_update').length,
    tasksSolved: continuousState?.counts?.solved ?? result?.counts?.solved ?? solved,
    aiThoughts: continuousState?.aiThoughts?.length ?? result?.aiThoughts?.length ?? events.filter((e) => e.event === 'ai_thought').length,
    aiStatus: continuousState?.aiStatus || result?.aiStatus || [...events].reverse().find((e) => e.aiStatus)?.aiStatus || null,
    prStatus: continuousState?.pullRequest?.status || result?.pullRequest?.status || (result?.status === 'pr_ready' ? 'ready to propose' : '—'),
    sonarIssues: continuousState?.scoutExtras?.counts?.sonarIssues ?? result?.scoutExtras?.counts?.sonarIssues ?? result?.summary?.sonarIssues ?? null,
    brokenLinks: continuousState?.scoutExtras?.counts?.brokenLinks ?? result?.scoutExtras?.counts?.brokenLinks ?? result?.summary?.brokenLinks ?? null,
    uptimeMs
  };
}
