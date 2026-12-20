import test from 'node:test';
import assert from 'node:assert';
import { triageScoutResult, triageRepository } from './triager.js';

test('triageScoutResult: demo missing returns propose_in_pr, no approval gate', () => {
  const scoutResult = {
    readmeCommands: ['dev', 'demo'],
    scriptKeys: ['dev'],
    missing: ['demo']
  };
  const result = triageScoutResult(scoutResult);
  assert.strictEqual(result.agent, 'triager');
  assert.strictEqual(result.status, 'completed');
  assert.strictEqual(result.tasks.length, 1);
  assert.strictEqual(result.tasks[0].command, 'demo');
  assert.strictEqual(result.tasks[0].decision, 'propose_in_pr');
  assert.strictEqual(result.tasks[0].priority, 'medium');
  assert.strictEqual(result.tasks[0].requiresHumanApproval, false);
  assert.strictEqual(result.summary.proposeInPr, 1);
  assert.strictEqual(result.summary.needsHuman, 0);
  assert.strictEqual(result.summary.safeAutoFix, 0);
});

test('triageScoutResult: tests missing while test exists returns safe_auto_fix', () => {
  const scoutResult = {
    readmeCommands: ['test', 'tests'],
    scriptKeys: ['test'],
    missing: ['tests']
  };
  const result = triageScoutResult(scoutResult);
  assert.strictEqual(result.tasks.length, 1);
  assert.strictEqual(result.tasks[0].command, 'tests');
  assert.strictEqual(result.tasks[0].decision, 'safe_auto_fix');
  assert.strictEqual(result.tasks[0].priority, 'medium');
  assert.strictEqual(result.tasks[0].requiresHumanApproval, false);
  assert.strictEqual(result.summary.safeAutoFix, 1);
});

test('triageScoutResult: deploy missing returns extreme_human_approval and high priority', () => {
  const scoutResult = {
    readmeCommands: ['deploy'],
    scriptKeys: [],
    missing: ['deploy']
  };
  const result = triageScoutResult(scoutResult);
  assert.strictEqual(result.tasks.length, 1);
  assert.strictEqual(result.tasks[0].command, 'deploy');
  assert.strictEqual(result.tasks[0].decision, 'extreme_human_approval');
  assert.strictEqual(result.tasks[0].priority, 'high');
  assert.strictEqual(result.tasks[0].requiresHumanApproval, true);
  assert.ok(result.tasks[0].reason.includes('Extreme case'));
});

test('triageScoutResult: empty missing returns no_action with no tasks', () => {
  const scoutResult = {
    readmeCommands: ['test'],
    scriptKeys: ['test'],
    missing: []
  };
  const result = triageScoutResult(scoutResult);
  assert.strictEqual(result.status, 'no_action');
  assert.strictEqual(result.tasks.length, 0);
  assert.strictEqual(result.summary.total, 0);
  assert.strictEqual(result.summary.safeAutoFix, 0);
  assert.strictEqual(result.summary.needsHuman, 0);
  assert.strictEqual(result.summary.ignore, 0);
});

test('triageScoutResult: duplicate missing commands create only one task', () => {
  const scoutResult = {
    readmeCommands: ['demo', 'demo'],
    scriptKeys: [],
    missing: ['demo', 'demo']
  };
  const result = triageScoutResult(scoutResult);
  assert.strictEqual(result.tasks.length, 1);
  assert.strictEqual(result.summary.total, 1);
});

test('triageScoutResult: invalid Scout input returns failed', () => {
  const result = triageScoutResult(null);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.error, 'Invalid Scout result: missing must be an array.');
  
  const result2 = triageScoutResult({ missing: 'not-an-array' });
  assert.strictEqual(result2.status, 'failed');
  
  const result3 = triageScoutResult({ missing: undefined });
  assert.strictEqual(result3.status, 'failed');
});

test('triageScoutResult: summary counts are correct', () => {
  const scoutResult = {
    readmeCommands: ['test', 'tests', 'deploy', 'demo'],
    scriptKeys: ['test'],
    missing: ['tests', 'deploy', 'demo']
  };
  const result = triageScoutResult(scoutResult);
  assert.strictEqual(result.summary.total, 3);
  assert.strictEqual(result.summary.safeAutoFix, 1);
  assert.strictEqual(result.summary.proposeInPr, 1);
  assert.strictEqual(result.summary.extremeHumanApproval, 1);
  assert.strictEqual(result.summary.needsHuman, 1);
  assert.strictEqual(result.summary.ignore, 0);
});

test('triageScoutResult: handles aliases packageScripts and missingCommands', () => {
  const scoutResult = {
    readmeCommands: ['demo'],
    packageScripts: ['dev'],
    missingCommands: ['demo']
  };
  const result = triageScoutResult(scoutResult);
  assert.strictEqual(result.tasks.length, 1);
  assert.strictEqual(result.tasks[0].command, 'demo');
});

test('triageScoutResult: singular form typo (test vs tests)', () => {
  const scoutResult = {
    readmeCommands: ['test'],
    scriptKeys: ['tests'],
    missing: ['test']
  };
  const result = triageScoutResult(scoutResult);
  assert.strictEqual(result.tasks[0].decision, 'safe_auto_fix');
  assert.strictEqual(result.tasks[0].proposedAction.includes('npm run tests'), true);
});
