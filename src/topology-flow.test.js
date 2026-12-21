import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyTopologyEvent, summarizeTopology } from './topology-flow.js';

test('topology: router dispatch is outgoing, agent result is incoming', () => {
  assert.equal(classifyTopologyEvent({ event: 'agent_started', agent: 'scout' }).direction, 'out');
  assert.equal(classifyTopologyEvent({ event: 'task_started', agent: 'fixer', command: 'tests' }).agentId, 'fixer');
  assert.equal(classifyTopologyEvent({ event: 'ai_thought', agent: 'triager' }).direction, 'in');
  assert.equal(classifyTopologyEvent({ event: 'agent_completed', agent: 'verifier' }).direction, 'in');
});

test('topology: repo signals enter router, PR and report leave router', () => {
  assert.equal(classifyTopologyEvent({ event: 'heartbeat', agent: 'scout' }).direction, 'in');
  assert.equal(classifyTopologyEvent({ event: 'remote_update' }).direction, 'in');
  assert.equal(classifyTopologyEvent({ event: 'pull_request' }).agentId, 'reporter');
  assert.equal(classifyTopologyEvent({ event: 'pull_request' }).direction, 'out');
  assert.equal(classifyTopologyEvent({ event: 'run_completed', agent: 'reporter' }).direction, 'out');
});

test('topology: blocked and failed are errors, metrics noise ignored', () => {
  assert.equal(classifyTopologyEvent({ event: 'task_blocked', agent: 'triager' }).error, true);
  assert.equal(classifyTopologyEvent({ event: 'ai_failed', agent: 'triager' }).error, true);
  assert.equal(classifyTopologyEvent({ event: 'metrics_snapshot' }), null);
  assert.equal(classifyTopologyEvent(null), null);
});

test('topology: only recent real events animate, old logs stay idle', () => {
  const now = Date.parse('2026-12-21T06:00:00Z');
  const summary = summarizeTopology([
    { event: 'agent_started', agent: 'scout', timestamp: '2026-12-21T05:59:55Z', summary: 'Scout started.' },
    { event: 'agent_completed', agent: 'scout', timestamp: '2026-12-21T05:59:58Z', summary: 'Found 3.' },
    { event: 'agent_completed', agent: 'fixer', timestamp: '2026-12-20T05:00:00Z', summary: 'Old.' }
  ], now);
  assert.equal(summary.incoming.length, 2);
  assert.equal(summary.outgoing.length, 1);
  assert.equal(summary.perAgent.scout.active, true);
  assert.equal(summary.perAgent.fixer.active, false);
  assert.equal(summary.perAgent.reporter, null);
  assert.equal(summary.last.summary, 'Old.');
});

test('topology: empty log is truthful waiting, no fake flows', () => {
  const summary = summarizeTopology([], Date.now());
  assert.deepEqual(summary.incoming, []);
  assert.deepEqual(summary.outgoing, []);
  assert.equal(summary.last, null);
  assert.equal(summary.checked, 0);
});
