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
      const needsHuman = event.result.summary?.needsHuman > 0;
      return {
        ...state,
        status: finalStatus,
        activeAgentIndex: 4,
        signalOrbState: 'idle',
        thoughtLineWorking: false,
        thoughtLineLabel: finalStatus === 'passed' ? 'Repository is clean' : 'Pipeline complete',
        decisionPanel: needsHuman ? { command: event.result.summary.missingCommands[0] || 'demo', runId: event.result.runId } : null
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
