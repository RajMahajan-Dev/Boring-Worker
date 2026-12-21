import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAiBrain, parseAiJson, applyAiSafety } from './ai-brain.js';
import { runPipeline } from './pipeline.js';
import { runContinuous } from './continuous.js';

const jsonResponse = (content) => ({
  ok: true, status: 200,
  json: async () => ({ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } })
});

async function tempRepo(readme, scripts) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-test-'));
  await fs.writeFile(path.join(dir, 'README.md'), readme);
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts }));
  return dir;
}

function stubBrain(decisions = {}) {
  const calls = [];
  return {
    enabled: true, available: true, model: 'stub-model', host: 'stub://ollama', calls,
    async ensure() { return true; },
    async think({ agent, previousThoughts }) {
      calls.push({ agent, previous: previousThoughts.map((t) => t.agent) });
      const d = decisions[agent] || {};
      return {
        ok: true, agent, model: 'stub-model',
        thought: `${agent} thought building on ${previousThoughts.length} previous`,
        decision: d.decision ?? 'accepted', confidence: 0.9,
        summary: agent === 'reporter' ? 'Marigold finished. AI agents solved the queue and verified the result.' : null,
        tasks: (d.tasks || []).map((t) => ({ targetScript: t.decision === 'safe_auto_fix' ? t.command.replace(/s$/, '') : null, reason: 'stub', ...t }))
      };
    }
  };
}

test('ai-brain: think parses plain JSON from Ollama chat', async () => {
  const brain = createAiBrain({ fetchImpl: async (url, init) => {
    assert.ok(url.endsWith('/api/chat'));
    const body = JSON.parse(init.body);
    assert.strictEqual(body.model, 'qwen2.5:3b');
    assert.strictEqual(body.stream, false);
    assert.strictEqual(body.options.temperature, 0);
    assert.strictEqual(typeof body.format, 'object');
    return jsonResponse({ thought: 'tests looks like a typo of test', decision: 'safe_auto_fix', confidence: 0.8 });
  } });
  const r = await brain.think({ agent: 'triager', task: 'classify tests', context: {}, previousThoughts: [] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.decision, 'safe_auto_fix');
  assert.ok(r.thought.includes('typo'));
});

test('ai-brain: fenced JSON and prose-wrapped JSON parse', async () => {
  assert.deepStrictEqual(parseAiJson('```json\n{"thought":"x"}\n```'), { thought: 'x' });
  const brain = createAiBrain({ fetchImpl: async () => jsonResponse('Here is my answer: {"thought":"fenced ok","decision":"propose_in_pr","confidence":0.5} hope that helps') });
  const r = await brain.think({ agent: 'scout', task: 't', context: {}, previousThoughts: [] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.decision, 'propose_in_pr');
});

test('ai-brain: error, invalid JSON, and timeout all fall back, never throw', async () => {
  const errBrain = createAiBrain({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.strictEqual((await errBrain.think({ agent: 'scout', task: 't' })).fallback, true);

  const badBrain = createAiBrain({ fetchImpl: async () => jsonResponse('not json at all') });
  assert.strictEqual((await badBrain.think({ agent: 'scout', task: 't' })).fallback, true);

  const slowBrain = createAiBrain({ aiTimeoutMs: 30, fetchImpl: (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }) });
  const slow = await slowBrain.think({ agent: 'scout', task: 't' });
  assert.strictEqual(slow.fallback, true);
  assert.ok(slow.reason.includes('timed out'));
});

test('ai-brain: health check reports unavailable and missing model', async () => {
  const down = createAiBrain({ aiHealthTimeoutMs: 100, fetchImpl: async () => { throw new Error('refused'); } });
  assert.strictEqual(await down.ensure(), false);
  assert.ok(down.unavailableReason.includes('ollama serve'));

  const noModel = createAiBrain({ fetchImpl: async () => ({ ok: true, json: async () => ({ models: [{ name: 'llama3:latest' }] }) }) });
  assert.strictEqual(await noModel.ensure(), false);
  assert.ok(noModel.unavailableReason.includes('ollama pull qwen2.5:3b'));

  const ready = createAiBrain({ fetchImpl: async () => ({ ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) }) });
  assert.strictEqual(await ready.ensure(), true);
});

test('safety: AI can never override risky or upgrade unknown; safer wins on safe', () => {
  assert.strictEqual(applyAiSafety('deploy', 'extreme_human_approval', 'safe_auto_fix'), 'extreme_human_approval');
  assert.strictEqual(applyAiSafety('demo', 'propose_in_pr', 'safe_auto_fix'), 'propose_in_pr');
  assert.strictEqual(applyAiSafety('tests', 'safe_auto_fix', 'propose_in_pr'), 'propose_in_pr');
  assert.strictEqual(applyAiSafety('tests', 'safe_auto_fix', 'safe_auto_fix'), 'safe_auto_fix');
});

test('pipeline: AI handoff chain scout->triager->fixer->verifier->reporter with previous thoughts', async () => {
  const dir = await tempRepo('Run npm run tests.', { test: 'x' });
  const brain = stubBrain({ triager: { tasks: [{ command: 'tests', decision: 'safe_auto_fix' }] } });
  const events = [];
  const result = await runPipeline(dir, { applySafe: true, aiBrain: brain, logDir: path.join(dir, '_logs'), onEvent: (e) => events.push(e) });
  assert.strictEqual(result.status, 'passed');
  assert.deepStrictEqual(result.aiThoughts.map((t) => t.agent), ['scout', 'triager', 'fixer', 'verifier', 'reporter']);
  assert.deepStrictEqual(brain.calls.map((c) => c.previous.length), [0, 1, 2, 3, 4]);
  assert.ok(events.some((e) => e.event === 'ai_thought' && e.agent === 'triager'));
  assert.ok(result.markdown.includes('AI agent thoughts'));
  assert.ok(result.spokenSummary.includes('AI agents solved'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('pipeline: AI downgrade safe->propose is enforced, nothing applied', async () => {
  const dir = await tempRepo('Run npm run tests.', { test: 'x' });
  const brain = stubBrain({ triager: { tasks: [{ command: 'tests', decision: 'propose_in_pr' }] } });
  const result = await runPipeline(dir, { applySafe: true, aiBrain: brain, logDir: path.join(dir, '_logs') });
  assert.strictEqual(result.status, 'pr_ready');
  assert.strictEqual(result.summary.appliedChanges, 0);
  assert.ok((await fs.readFile(path.join(dir, 'README.md'), 'utf8')).includes('npm run tests'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('pipeline: AI saying safe for deploy still blocked extreme', async () => {
  const dir = await tempRepo('Run npm run deploy.', { test: 'x' });
  const brain = stubBrain({ triager: { tasks: [{ command: 'deploy', decision: 'safe_auto_fix' }] } });
  const result = await runPipeline(dir, { applySafe: true, aiBrain: brain, logDir: path.join(dir, '_logs') });
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.summary.extremeHumanApproval, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

test('pipeline: Ollama unreachable falls back deterministic, still solves', async () => {
  const dir = await tempRepo('Run npm run tests.', { test: 'x' });
  const result = await runPipeline(dir, {
    applySafe: true, logDir: path.join(dir, '_logs'),
    aiFetch: async () => { throw new Error('refused'); }
  });
  assert.strictEqual(result.status, 'passed');
  assert.strictEqual(result.aiThoughts.length, 0);
  assert.strictEqual(result.aiStatus.available, false);
  assert.ok(result.markdown.includes('ai_status: **failed**'));
  assert.strictEqual(result.aiStatus.ai_status, 'failed');
  assert.ok(result.aiStatus.lastError);
  await fs.rm(dir, { recursive: true, force: true });
});

test('continuous: AI chain per task, heartbeat never calls AI', async () => {
  const dir = await tempRepo('Run npm run tests.', { test: 'x' });
  const brain = stubBrain({ triager: { tasks: [{ command: 'tests', decision: 'safe_auto_fix' }] } });
  const result = await runContinuous({
    repositoryPath: dir, applySafe: true, durationMs: 900, quiet: true, heartbeatMs: 150, debounceMs: 50,
    runsDir: path.join(dir, '_runs'), logsDir: path.join(dir, '_logs'), aiBrain: brain, sync: false
  });
  assert.strictEqual(result.status, 'passed');
  assert.deepStrictEqual(result.aiThoughts.map((t) => t.agent), ['scout', 'triager', 'fixer', 'verifier', 'reporter']);
  assert.strictEqual(brain.calls.length, 5, 'heartbeat rescans must not call AI');
  assert.ok(result.markdown.includes('AI agent thoughts'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('ai-brain required: warmup keep_alive, slow Ollama retries with ai_waiting then succeeds', async () => {
  let chats = 0; const waiting = []; let warmBody = null;
  const brain = createAiBrain({ ai: 'ollama', aiRetryDelayMs: 1, aiMaxWaitMs: 5000, fetchImpl: async (url, init) => {
    if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
    if (url.endsWith('/api/generate')) { warmBody = JSON.parse(init.body); return { ok: true, json: async () => ({}) }; }
    chats++;
    if (chats < 3) throw new Error('slow cold start');
    const body = JSON.parse(init.body);
    assert.strictEqual(body.keep_alive, '30m');
    return jsonResponse({ thought: 'finally thought', decision: 'safe_auto_fix', confidence: 0.9 });
  } });
  assert.strictEqual(brain.required, true);
  assert.strictEqual(await brain.ensure(), true);
  assert.strictEqual(warmBody.keep_alive, '30m');
  const thoughts = [];
  const { collectThought } = await import('./ai-brain.js');
  const entry = await collectThought(brain, thoughts, { agent: 'scout', task: 't', context: {} }, async (e) => waiting.push(e));
  assert.strictEqual(entry.thought, 'finally thought');
  assert.strictEqual(chats, 3);
  assert.ok(waiting.filter((e) => e.type === 'ai_waiting').length >= 2);
  assert.ok(waiting.some((e) => e.type === 'ai_thought' && e.agent === 'scout'));
});

test('ai-brain required: truly unavailable blocks task, README never edited by fallback', async () => {
  const dir = await tempRepo('Run npm run tests.', { test: 'x' });
  const brain = createAiBrain({ ai: 'ollama', aiRetryDelayMs: 1, aiMaxWaitMs: 20, aiHealthTimeoutMs: 10,
    fetchImpl: async () => { throw new Error('refused'); } });
  const events = [];
  const result = await runPipeline(dir, { applySafe: true, aiBrain: brain, logDir: path.join(dir, '_logs'), onEvent: (e) => events.push(e) });
  assert.strictEqual(result.status, 'failed');
  assert.ok(events.some((e) => e.event === 'ai_failed' && e.ai_status === 'failed'));
  assert.strictEqual(result.aiStatus.ai_status, 'failed');
  assert.ok(result.markdown.includes('AI FAILED - task blocked'));
  assert.strictEqual(await fs.readFile(path.join(dir, 'README.md'), 'utf8'), 'Run npm run tests.');
  await fs.rm(dir, { recursive: true, force: true });
});

test('ai status: success counts per agent, AI decision drives execution', async () => {
  const dir = await tempRepo('Run npm run tests.', { test: 'x' });
  // AI chooses propose even though typo is safe-eligible: AI decision wins.
  const brain = stubBrain({ triager: { tasks: [{ command: 'tests', decision: 'propose_in_pr' }] } });
  brain.required = true;
  const result = await runPipeline(dir, { applySafe: true, aiBrain: brain, logDir: path.join(dir, '_logs') });
  assert.strictEqual(result.aiStatus.ai_status, 'working');
  assert.strictEqual(result.aiStatus.perAgent.triager.success, 1);
  assert.strictEqual(result.results.triager.tasks[0].decisionSource, 'ollama');
  assert.strictEqual(result.summary.appliedChanges, 0);
  assert.ok(result.markdown.includes('exact Ollama response summaries'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('ai status: required AI with no per-task decision = AI FAILED, nothing solved', async () => {
  const dir = await tempRepo('Run npm run tests.', { test: 'x' });
  const brain = stubBrain({ triager: { tasks: [] } }); brain.required = true;
  const result = await runPipeline(dir, { applySafe: true, aiBrain: brain, logDir: path.join(dir, '_logs') });
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.aiStatus.ai_status, 'failed');
  assert.ok(result.markdown.includes('AI FAILED - task blocked'));
  assert.strictEqual(await fs.readFile(path.join(dir, 'README.md'), 'utf8'), 'Run npm run tests.');
  await fs.rm(dir, { recursive: true, force: true });
});

test('continuous: Ollama failure writes morning report AI FAILED blocked', async () => {
  const dir = await tempRepo('Run npm run tests.', { test: 'x' });
  const brain = createAiBrain({ ai: 'ollama', aiRetryDelayMs: 1, aiMaxWaitMs: 20, aiHealthTimeoutMs: 10,
    fetchImpl: async () => { throw new Error('refused'); } });
  const result = await runContinuous({ repositoryPath: dir, applySafe: true, durationMs: 100, quiet: true,
    runsDir: path.join(dir, '_runs'), logsDir: path.join(dir, '_logs'), aiBrain: brain, sync: false });
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.aiStatus.ai_status, 'failed');
  assert.ok(result.markdown.includes('AI FAILED - task blocked'));
  assert.strictEqual(result.counts.solved, 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('triager per-command: Raj case invalid JSON, thought-only, missing reports, then all solved', async () => {
  const dir = await tempRepo(
    'Run npm run tests. Run npm run reports. Run npm run dashboards.',
    { test: 'x', report: 'x', dashboard: 'x' });
  const chatBodies = [];
  const replies = [
    { thought: 'scout sees three plural typos', decision: 'accepted' },
    'not json at all',
    { thought: 'they look like typos but I forgot the decision' },
    '```json\n{"Command":"tests","Decision":"Safe Auto Fix","target_script":"test","reason":"plural typo","thought":"tests is plural of test"}\n```',
    // Batch-style reply with no decision for reports: must re-ask reports only.
    { thought: 'tests already decided', tasks: [{ command: 'tests', decision: 'safe_auto_fix', targetScript: 'test' }] },
    { command: 'reports', action: 'safe-fix', target: 'report', why: 'plural typo', reasoning: 'reports is plural of report' },
    [{ cmd: 'dashboards', classification: 'SAFE_AUTO_FIX', replacement: 'dashboard', reason: 'plural typo', thought: 'dashboards is plural of dashboard' }],
    { thought: 'fixer applies the three README typo fixes', decision: 'accepted' },
    { thought: 'verifier confirms all commands exist now', decision: 'reviewed' },
    { thought: 'reporter summary', decision: 'reviewed', summary: 'Marigold fixed tests, reports and dashboards in the README. All verified.' }
  ];
  const brain = createAiBrain({ ai: 'ollama', aiRetryDelayMs: 1, fetchImpl: async (url, init) => {
    if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
    if (url.endsWith('/api/generate')) return { ok: true, json: async () => ({}) };
    chatBodies.push(JSON.parse(init.body));
    return jsonResponse(replies.shift());
  } });
  const events = [];
  const result = await runPipeline(dir, { applySafe: true, aiBrain: brain, logDir: path.join(dir, '_logs'), onEvent: (e) => events.push(e) });
  assert.strictEqual(result.status, 'passed', result.markdown);
  assert.strictEqual(result.summary.appliedChanges, 3);
  const readme = await fs.readFile(path.join(dir, 'README.md'), 'utf8');
  assert.ok(readme.includes('npm run test.') && readme.includes('npm run report.') && readme.includes('npm run dashboard.'));
  assert.deepStrictEqual(
    result.results.triager.tasks.map((t) => [t.command, t.decision, t.aiTargetScript]),
    [['tests', 'safe_auto_fix', 'test'], ['reports', 'safe_auto_fix', 'report'], ['dashboards', 'safe_auto_fix', 'dashboard']]);
  // Truthful waiting, naming the exact missing field; no fallback solving.
  const waiting = events.filter((e) => e.event === 'ai_waiting');
  assert.ok(waiting.length >= 3, `expected >=3 ai_waiting, got ${waiting.length}`);
  assert.ok(waiting.some((e) => e.summary.includes("no decision for 'reports'")));
  assert.strictEqual(result.aiStatus.ai_status, 'working');
  // Structured calls: temperature 0, JSON schema, one command per triager call.
  const triageBodies = chatBodies.filter((b) => b.messages[1].content.includes('Classify ONLY'));
  assert.ok(triageBodies.length >= 6);
  for (const b of triageBodies) {
    assert.strictEqual(b.options.temperature, 0);
    assert.deepStrictEqual(b.format.required, ['command', 'decision', 'targetScript', 'reason', 'thought']);
    assert.ok(b.messages[1].content.includes('"command":"demo","decision":"propose_in_pr"'));
  }
  assert.ok(triageBodies.some((b) => b.messages[1].content.includes('CORRECTION') && b.messages[1].content.includes('decision')));
  await fs.rm(dir, { recursive: true, force: true });
});

test('triager per-command: invalid targetScript re-asks that command, guard blocks risky', async () => {
  const { collectTriagerThoughts, applyTriagerThought } = await import('./ai-brain.js');
  const replies = [
    { command: 'tests', decision: 'safe_auto_fix', targetScript: 'nope', reason: 'typo', thought: 'tests typo' },
    { command: 'tests', decision: 'safe_auto_fix', targetScript: 'test', reason: 'typo of test', thought: 'tests is plural of test' },
    { command: 'deploy', decision: 'safe_auto_fix', targetScript: 'test', reason: 'model error', thought: 'deploy looks fixable' }
  ];
  const prompts = [];
  const brain = createAiBrain({ ai: 'ollama', aiRetryDelayMs: 1, fetchImpl: async (url, init) => {
    prompts.push(JSON.parse(init.body).messages[1].content);
    return jsonResponse(replies.shift());
  } });
  brain.available = true;
  const thoughts = []; const waiting = [];
  const tasks = [
    { command: 'tests', decision: 'safe_auto_fix', reason: 'det' },
    { command: 'deploy', decision: 'extreme_human_approval', reason: 'det' }
  ];
  const agg = await collectTriagerThoughts(brain, thoughts, { tasks, scriptKeys: ['test'] }, async (e) => waiting.push(e));
  assert.ok(prompts[1].includes('CORRECTION') && prompts[1].includes('targetScript'));
  assert.ok(waiting.some((e) => e.type === 'ai_waiting' && e.reason.includes('targetScript')));
  applyTriagerThought(tasks, agg, { required: true, brain, scriptKeys: ['test'] });
  assert.strictEqual(tasks[0].decision, 'safe_auto_fix');
  assert.strictEqual(tasks[0].aiTargetScript, 'test');
  assert.strictEqual(tasks[1].decision, 'extreme_human_approval', 'safety guard overrides AI safe for deploy');
  assert.strictEqual(tasks[1].safetyBlocked, true);
});

test('parseAiJson: markdown, prose, array and trailing commas', () => {
  assert.deepStrictEqual(parseAiJson('```json\n[{"command":"tests",}]\n```'), [{ command: 'tests' }]);
  assert.deepStrictEqual(parseAiJson('Answer: {"thought":"x","decision":"propose_in_pr"} done'),
    { thought: 'x', decision: 'propose_in_pr' });
});

test('continuous AI counts match thoughts exactly, reporter thought present, simple report file:line', async () => {
  const dir = await tempRepo('Run npm run tests and npm run reports and npm run dashboards.', { test: 'x', report: 'x', dashboard: 'x' });
  try {
    const brain = stubBrain({ triager: { tasks: [
      { command: 'tests', decision: 'safe_auto_fix' },
      { command: 'reports', decision: 'safe_auto_fix' },
      { command: 'dashboards', decision: 'safe_auto_fix' }
    ] } });
    brain.required = true;
    const result = await runContinuous({ repositoryPath: dir, applySafe: true, durationMs: 0, quiet: true,
      runsDir: path.join(dir, '_runs'), logsDir: path.join(dir, '_logs'), aiBrain: brain, sync: false, env: {} });
    assert.strictEqual(result.status, 'passed');
    assert.strictEqual(result.counts.solved, 3);
    for (const agent of ['scout', 'triager', 'fixer', 'verifier', 'reporter']) {
      const thoughts = result.aiThoughts.filter((t) => t.agent === agent).length;
      assert.strictEqual(result.aiStatus.perAgent[agent].success, thoughts, `${agent} count`);
      assert.ok(thoughts >= 1, `${agent} thought present`);
    }
    assert.ok(result.markdown.includes('### What was fixed'));
    assert.ok(result.markdown.includes('README.md:1'));
    assert.ok(result.markdown.includes('<details>'));
    assert.ok(!result.markdown.includes('{{PR_URL}}'));
    assert.ok(result.markdown.includes('Finished:'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
