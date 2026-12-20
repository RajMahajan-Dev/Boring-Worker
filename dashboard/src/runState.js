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
