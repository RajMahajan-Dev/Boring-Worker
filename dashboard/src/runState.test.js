import test from 'node:test';
import assert from 'node:assert';
import { initialRunState, reduceRunState, filterLogs, deriveRepoStatus, deriveFlowState, deriveInsights } from './runState.js';

test('initialState: no decision labels, orb idle, ThoughtLine ready', () => {
  const state = initialRunState();
  assert.strictEqual(state.status, 'idle');
  assert.strictEqual(state.signalOrbState, 'idle');
  assert.strictEqual(state.thoughtLineWorking, false);
  assert.strictEqual(state.thoughtLineLabel, 'Ready to run');
  assert.strictEqual(state.audioPlaying, false);
  assert.strictEqual(state.decisionLabels['scout-triager'], null);
  assert.strictEqual(state.decisionLabels['triager-fixer'], null);
  assert.strictEqual(state.decisionLabels['triager-human'], null);
});

test('AGENT_STARTED: sets active agent index and orb thinking', () => {
  let state = initialRunState();
  state = reduceRunState(state, { type: 'START_RUN' });
  assert.strictEqual(state.status, 'running');
  assert.strictEqual(state.signalOrbState, 'thinking');

  state = reduceRunState(state, { type: 'AGENT_STARTED', agent: 'triager' });
  assert.strictEqual(state.activeAgentIndex, 1);
});

test('DECISION: accepted labels only correct connector', () => {
  let state = initialRunState();
  state = reduceRunState(state, { type: 'DECISION', from: 'triager', to: 'fixer', decision: 'accepted' });
  assert.strictEqual(state.decisionLabels['triager-fixer'], 'accepted');
  assert.strictEqual(state.decisionLabels['triager-human'], null);
});

test('DECISION: rerouted labels Triager -> Human Gate Rerouted', () => {
  let state = initialRunState();
  state = reduceRunState(state, { type: 'DECISION', from: 'triager', to: 'human', decision: 'rerouted' });
  assert.strictEqual(state.decisionLabels['triager-human'], 'rerouted');
});

test('DECISION: rejected labels connector Rejected', () => {
  let state = initialRunState();
  state = reduceRunState(state, { type: 'DECISION', from: 'fixer', to: 'verifier', decision: 'rejected' });
  assert.strictEqual(state.decisionLabels['fixer-verifier'], 'rejected');
});

test('PIPELINE_RESULT: extreme blocked shows decisionPanel; pr_ready does not', () => {
  let state = initialRunState();
  const mockResult = {
    status: 'blocked',
    runId: 'test-run-123',
    summary: { extremeHumanApproval: 1, proposeInPr: 1, missingCommands: ['deploy', 'demo'] }, results: { triager: { tasks: [{ command: 'deploy', decision: 'extreme_human_approval' }] } }
  };
  state = reduceRunState(state, { type: 'PIPELINE_RESULT', result: mockResult });
  assert.strictEqual(state.status, 'blocked');
  assert.strictEqual(state.signalOrbState, 'idle');
  assert.notStrictEqual(state.decisionPanel, null);
  assert.strictEqual(state.decisionPanel.command, 'deploy');
  const prState = reduceRunState(initialRunState(), { type: 'PIPELINE_RESULT', result: { status: 'pr_ready', runId: 'r2', summary: { proposeInPr: 1, extremeHumanApproval: 0, missingCommands: ['demo'] } } });
  assert.strictEqual(prState.status, 'pr_ready');
  assert.strictEqual(prState.decisionPanel, null);
});

test('PIPELINE_RESULT: fix_pending status', () => {
  let state = initialRunState();
  const mockResult = {
    status: 'fix_pending',
    runId: 'test-run-456',
    summary: { needsHuman: 0, missingCommands: ['tests'], plannedChanges: 1, appliedChanges: 0 }
  };
  state = reduceRunState(state, { type: 'PIPELINE_RESULT', result: mockResult });
  assert.strictEqual(state.status, 'fix_pending');
  assert.strictEqual(state.decisionPanel, null);
});

test('AUDIO state transitions', () => {
  let state = initialRunState();
  state = reduceRunState(state, { type: 'AUDIO_START' });
  assert.strictEqual(state.audioPlaying, true);
  assert.strictEqual(state.signalOrbState, 'speaking');

  state = reduceRunState(state, { type: 'AUDIO_END' });
  assert.strictEqual(state.audioPlaying, false);
  assert.strictEqual(state.signalOrbState, 'idle');
});

test('filterLogs returns matching decision rows', () => {
  const events = [
    { id: 1, decision: 'accepted' },
    { id: 2, decision: 'rerouted' },
    { id: 3, decision: 'rejected' },
    { id: 4, decision: 'accepted' }
  ];
  assert.strictEqual(filterLogs(events, 'all').length, 4);
  assert.strictEqual(filterLogs(events, 'accepted').length, 2);
  assert.strictEqual(filterLogs(events, 'rerouted').length, 1);
  assert.strictEqual(filterLogs(events, 'rejected').length, 1);
});

import { DEFAULT_REPOSITORY, deriveAgentStates, decisionLabelsFromEvents, latestRunSummary } from './runState.js';

test('dashboard: production default repository is root, no demo selector', () => {
  assert.strictEqual(DEFAULT_REPOSITORY, '.');
});

test('dashboard: no events means Waiting cards and no fake decision labels', () => {
  const states = deriveAgentStates([], null);
  for (const id of ['scout', 'triager', 'fixer', 'verifier', 'reporter']) assert.strictEqual(states[id].label, 'Waiting');
  const labels = decisionLabelsFromEvents([]);
  assert.ok(Object.values(labels).every((v) => v === null));
  assert.strictEqual(latestRunSummary([], [], null, null).status, 'idle');
});

test('dashboard: latest continuous state drives status, queue and counts', () => {
  const summary = latestRunSummary(
    [{ event: 'task_started', timestamp: '2026-12-20T00:00:00Z', summary: 'Task builds' }],
    [], null,
    { runId: 'c1', status: 'running', repositoryPath: '.', currentTask: 'builds', queue: [{ command: 'devs' }], counts: { solved: 1, planned: 0, blocked: 1, remaining: 1 }, watchState: 'solving' }
  );
  assert.strictEqual(summary.status, 'running');
  assert.strictEqual(summary.currentTask, 'builds');
  assert.deepStrictEqual(summary.queue, ['devs']);
  assert.strictEqual(summary.counts.solved, 1);
});


test('repo status: clean, solving, PR, extreme from real state', () => {
  assert.strictEqual(deriveRepoStatus([], { status: 'running', watchState: 'watching', queue: [], counts: {} }, null).label, 'Up to date & corrected');
  const solving = deriveRepoStatus(
    [{ event: 'remote_update', summary: 'Remote update abc..def on origin/main: README.md' }],
    { status: 'running', currentTask: 'tests', queue: [{ command: 'tests' }], counts: {} }, null);
  assert.ok(solving.label.includes('solving'));
  assert.ok(solving.detail.includes('Remote update'));
  assert.strictEqual(deriveRepoStatus([], { status: 'passed', pullRequest: { status: 'pr_created', prUrl: 'https://x/pr/1' }, counts: {} }, null).label, 'PR ready');
  assert.strictEqual(deriveRepoStatus([], { status: 'blocked', counts: { blocked: 1 } }, null).label, 'Extreme approval needed');
});

test('flow + insights derive from real events only', () => {
  const events = [
    { event: 'run_started', timestamp: '2026-12-20T00:00:00Z', counts: { solved: 0 }, queue: [] },
    { event: 'heartbeat', timestamp: '2026-12-20T00:01:00Z', agent: 'scout', counts: { solved: 0 }, queue: [] },
    { event: 'remote_update', timestamp: '2026-12-20T00:02:00Z', agent: 'scout', counts: { solved: 0 }, queue: ['tests'] },
    { event: 'ai_thought', timestamp: '2026-12-20T00:02:10Z', agent: 'triager', counts: { solved: 0 }, queue: ['tests'] },
    { event: 'task_completed', timestamp: '2026-12-20T00:03:00Z', agent: 'fixer', counts: { solved: 1 }, queue: [] }
  ];
  const flow = deriveFlowState(events.slice(0, 4), { currentTask: 'tests' });
  assert.strictEqual(flow.active, 'triager');
  assert.strictEqual(flow.dispatching, true);
  const ins = deriveInsights(events, { startedAt: '2026-12-20T00:00:00Z', counts: { solved: 1 }, aiThoughts: [{}] }, null, new Date('2026-12-20T01:00:00Z').getTime());
  assert.strictEqual(ins.commitsPulled, 1);
  assert.strictEqual(ins.tasksSolved, 1);
  assert.strictEqual(ins.aiThoughts, 1);
  assert.strictEqual(ins.uptimeMs, 3600000);
  assert.ok(ins.points.length >= 3);
});
