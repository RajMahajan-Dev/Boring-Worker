import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CloudDb, cloudConfig, redactDeep, eventRow, backfillCloud } from './cloud-db.js';

async function tempQueue() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'marigold-cloud-'));
  return path.join(dir, 'cloud-queue.jsonl');
}
const okFetch = (calls) => async (url, opts) => { calls.push({ url, opts }); return { ok: true, status: 201, text: async () => '' }; };

test('no key: not_configured, queues offline, never throws', async () => {
  const cloud = new CloudDb({ env: {}, queueFile: await tempQueue() });
  assert.equal(cloud.status().state, 'not_configured');
  await cloud.enqueueEvent({ timestamp: '2026-12-21T00:00:00Z', runId: 'r1', event: 'heartbeat', agent: 'scout' });
  const status = await cloud.flush();
  assert.equal(status.state, 'not_configured');
  assert.equal(status.pending, 1);
  const queued = await fs.readFile(cloud.queueFile, 'utf8');
  assert.match(queued, /marigold_events/);
});

test('redaction removes secrets and home paths before upload', () => {
  const out = redactDeep({ apiKey: 'abc', nested: { note: 'Bearer xyz123456789 at C:\\Users\\rajma\\NightShift' }, ok: 'demo' });
  assert.equal(out.apiKey, '[redacted]');
  assert.doesNotMatch(JSON.stringify(out), /xyz123456789|rajma/);
  assert.equal(out.ok, 'demo');
});

test('configured: batch upsert to Supabase REST with dedupe id', async () => {
  const calls = [];
  const cloud = new CloudDb({
    env: { SUPABASE_URL: 'https://example.supabase.co/', SUPABASE_SERVICE_ROLE_KEY: 'service-test-key' },
    queueFile: await tempQueue(), fetchFn: okFetch(calls), flushDelayMs: 60000
  });
  const event = { timestamp: '2026-12-21T00:00:00Z', runId: 'r1', event: 'task_completed', agent: 'fixer', command: 'tests', decision: 'safe_auto_fix' };
  await cloud.enqueueEvent(event);
  await cloud.enqueueEvent(event); // duplicate id: queued once
  await cloud.enqueueResult({ runId: 'r1', status: 'passed', completed: [{ command: 'tests', decision: 'safe_auto_fix' }], markdown: '# Report', spokenSummary: 'Done.' });
  const status = await cloud.flush();
  assert.equal(status.state, 'connected');
  assert.equal(status.pending, 0);
  assert.ok(calls.some((c) => c.url.includes('/rest/v1/marigold_events?on_conflict=id')));
  assert.ok(calls.some((c) => c.url.includes('/rest/v1/marigold_runs')));
  assert.ok(calls.some((c) => c.url.includes('/rest/v1/marigold_tasks')));
  assert.ok(calls.some((c) => c.url.includes('/rest/v1/marigold_reports')));
  assert.equal(eventRow(event).severity, 'simple');
  cloud.stop();
});

test('failure: retries, keeps offline queue, truthful failed status', async () => {
  let tries = 0;
  const cloud = new CloudDb({
    env: { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_ANON_KEY: 'anon-test-key' },
    queueFile: await tempQueue(), maxAttempts: 2, retryDelayMs: 1, flushDelayMs: 60000,
    fetchFn: async () => { tries++; return { ok: false, status: 500, text: async () => 'boom' }; }
  });
  assert.equal(cloudConfig({ SUPABASE_URL: 'x', SUPABASE_ANON_KEY: 'a' }).keyType, 'anon');
  await cloud.enqueueEvent({ runId: 'r2', event: 'heartbeat' });
  const status = await cloud.flush();
  assert.equal(tries, 2);
  assert.equal(status.state, 'failed');
  assert.equal(status.pending, 1);
  assert.match(await fs.readFile(cloud.queueFile, 'utf8'), /heartbeat/);
  cloud.stop();
});

test('backfill uploads existing logs and runs once, deduped', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'marigold-backfill-'));
  const logsDir = path.join(dir, 'logs'); const runsDir = path.join(dir, 'runs', 'r9');
  await fs.mkdir(logsDir, { recursive: true }); await fs.mkdir(runsDir, { recursive: true });
  const line = JSON.stringify({ timestamp: '2026-12-21T00:00:00Z', runId: 'r9', event: 'heartbeat', agent: 'scout' });
  await fs.writeFile(path.join(logsDir, 'nightshift-2026-12-21.jsonl'), line + '\n');
  await fs.writeFile(path.join(runsDir, 'events.jsonl'), line + '\n');
  await fs.writeFile(path.join(runsDir, 'result.json'), JSON.stringify({ runId: 'r9', status: 'passed', markdown: '# R', spokenSummary: 'Ok' }));
  const calls = [];
  const cloud = new CloudDb({
    env: { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' },
    queueFile: path.join(dir, 'q.jsonl'), fetchFn: okFetch(calls), flushDelayMs: 60000
  });
  const result = await backfillCloud({ logsDir, runsDir: path.join(dir, 'runs'), cloud });
  assert.equal(result.events, 1);
  assert.equal(result.status.pending, 0);
  cloud.stop();
});
