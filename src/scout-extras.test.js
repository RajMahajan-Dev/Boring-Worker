import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { extractLinks, checkBrokenLinks, fetchSonarIssues, runScoutExtras, extrasFindings } from './scout-extras.js';
import { runPipeline } from './pipeline.js';
import { runContinuous } from './continuous.js';

async function tempRepo(readme) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scout-extras-test-'));
  await fs.writeFile(path.join(dir, 'README.md'), readme);
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  return dir;
}
const noAi = { enabled: false, available: false, model: 'stub', host: 'stub', ensure: async () => false };

test('extractLinks: unique http(s), punctuation stripped, capped', () => {
  const links = extractLinks('See (https://a.example/x). and https://a.example/x, plus http://b.example/y!', 20);
  assert.deepStrictEqual(links, ['https://a.example/x', 'http://b.example/y']);
  assert.strictEqual(extractLinks(Array.from({ length: 30 }, (_, i) => `https://e.example/${i}`).join(' ')).length, 20);
});

test('checkBrokenLinks: 404 broken, 200 ok, 403 unknown, network unknown; localhost skipped-local', async () => {
  const dir = await tempRepo('Links: https://example.com/ok https://example.com/gone https://example.com/wall http://127.0.0.1:4173 https://localhost:3000/x http://192.168.1.5/admin https://myhost.local/page');
  try {
    const fetchFn = async (url) => ({ ok: !url.includes('gone'), status: url.includes('gone') ? 404 : url.includes('wall') ? 403 : 200 });
    const result = await checkBrokenLinks(dir, { fetchFn });
    assert.strictEqual(result.checked, 3);
    assert.deepStrictEqual(result.broken.map((l) => l.url), ['https://example.com/gone']);
    assert.strictEqual(result.broken[0].line, 1);
    assert.deepStrictEqual(result.unknown.map((l) => l.url), ['https://example.com/wall']);
    assert.strictEqual(result.skippedLocal.length, 4);
    assert.ok(result.skippedLocal.every((l) => l.state === 'skipped-local'));
    const net = await checkBrokenLinks(dir, { fetchFn: async () => { throw new Error('down'); } });
    assert.strictEqual(net.broken.length, 0);
    assert.strictEqual(net.unknown.length, 3);
    assert.strictEqual(net.skippedLocal.length, 4);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('fetchSonarIssues: no token skips, token parses issues, API error unavailable', async () => {
  const skipped = await fetchSonarIssues({ env: {} });
  assert.strictEqual(skipped.status, 'skipped');
  assert.strictEqual(skipped.projectKey, 'RajMahajan-Dev_Boring-Worker');

  let seenUrl; let seenAuth;
  const ok = await fetchSonarIssues({
    env: { SONAR_TOKEN: 'secret-token' },
    fetchFn: async (url, init) => {
      seenUrl = url; seenAuth = init.headers.Authorization;
      return { ok: true, status: 200, json: async () => ({ total: 1, issues: [{ key: 'k1', rule: 'javascript:S1481', severity: 'MINOR', type: 'CODE_SMELL', message: 'Unused variable', component: 'proj:src/a.js', line: 3 }] }) };
    }
  });
  assert.strictEqual(ok.status, 'completed');
  assert.strictEqual(ok.issues[0].rule, 'javascript:S1481');
  assert.ok(seenUrl.includes('sonarcloud.io/api/issues/search?componentKeys=RajMahajan-Dev_Boring-Worker&resolved=false&ps=20'));
  assert.strictEqual(seenAuth, `Basic ${Buffer.from('secret-token:').toString('base64')}`);

  const down = await fetchSonarIssues({ env: { SONAR_TOKEN: 'x' }, fetchFn: async () => ({ ok: false, status: 401 }) });
  assert.strictEqual(down.status, 'unavailable');
  assert.deepStrictEqual(down.issues, []);
});

test('findings are propose_in_pr only, no invented fix', async () => {
  const dir = await tempRepo('Docs https://example.invalid/gone');
  try {
    const extras = await runScoutExtras(dir, {
      env: { SONAR_TOKEN: 'x' },
      fetchFn: async (url) => url.includes('sonarcloud')
        ? { ok: true, status: 200, json: async () => ({ total: 1, issues: [{ rule: 'r1', severity: 'MAJOR', message: 'Fix me', component: 'c' }] }) }
        : { ok: false, status: 404 }
    });
    assert.strictEqual(extras.counts.sonarIssues, 1);
    assert.strictEqual(extras.counts.brokenLinks, 1);
    assert.ok(extras.findings.every((f) => f.decision === 'propose_in_pr'));
    assert.ok(extrasFindings(extras).length === 2);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('pipeline morning report: sonar + broken link sections, counts, spoken summary', async () => {
  const dir = await tempRepo('Run npm run test. Docs https://example.invalid/gone');
  try {
    const result = await runPipeline(dir, {
      aiBrain: noAi,
      env: { SONAR_TOKEN: 'x' },
      fetchFn: async (url) => url.includes('sonarcloud')
        ? { ok: true, status: 200, json: async () => ({ total: 1, issues: [{ rule: 'javascript:S1481', severity: 'MINOR', message: 'Unused variable', component: 'c', line: 1 }] }) }
        : { ok: false, status: 410 }
    });
    assert.strictEqual(result.summary.sonarIssues, 1);
    assert.strictEqual(result.summary.brokenLinks, 1);
    assert.strictEqual(result.summary.proposeInPr, 2);
    assert.ok(result.markdown.includes('## Morning report'));
    assert.ok(result.markdown.includes('Pull request: not created yet'));
    assert.ok(!result.markdown.includes('{{PR_URL}}'));
    assert.ok(result.markdown.includes('### What maintainer must decide'));
    assert.ok(result.markdown.includes('README.md:1'));
    assert.ok(result.markdown.includes('## SonarQube findings'));
    assert.ok(result.markdown.includes('Unused variable'));
    assert.ok(result.markdown.includes('## README link check'));
    assert.ok(result.markdown.includes('Broken (HTTP 410)'));
    assert.ok(result.spokenSummary.length > 0);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('pipeline without SONAR_TOKEN logs sonar_skipped and still passes clean repo', async () => {
  const dir = await tempRepo('Run npm run test.');
  const events = [];
  try {
    const result = await runPipeline(dir, { aiBrain: noAi, env: {}, onEvent: (e) => events.push(e) });
    assert.strictEqual(result.status, 'passed');
    assert.ok(events.some((e) => e.event === 'sonar_skipped'));
    assert.ok(events.some((e) => e.event === 'link_check'));
    assert.ok(result.markdown.includes('Skipped: SONAR_TOKEN not set'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('continuous: broken link proposed in PR, morning report in markdown', async () => {
  const dir = await tempRepo('Run npm run test. Docs https://example.invalid/gone');
  const events = [];
  try {
    const result = await runContinuous({
      repositoryPath: dir, runsDir: path.join(dir, '_runs'), logsDir: path.join(dir, '_logs'),
      durationMs: 0, quiet: true, aiBrain: noAi, env: {},
      fetchFn: async () => ({ ok: false, status: 404 }),
      onEvent: (e) => events.push(e)
    });
    assert.strictEqual(result.status, 'pr_ready');
    assert.strictEqual(result.counts.proposed, 1);
    assert.strictEqual(result.summary.brokenLinks, 1);
    assert.ok(result.markdown.includes('## Morning report'));
    assert.ok(result.markdown.includes('Broken README link'));
    assert.ok(events.some((e) => e.event === 'sonar_skipped'));
    assert.ok(events.some((e) => e.event === 'link_check'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('fetchSonarIssues loads SONAR_TOKEN from local .env file', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sonar-env-'));
  const envFile = path.join(dir, '.env');
  await fs.writeFile(envFile, 'SONAR_TOKEN=from-env-file\nSONAR_PROJECT_KEY=RajMahajan-Dev_Boring-Worker\n');
  const saved = process.env.SONAR_TOKEN;
  delete process.env.SONAR_TOKEN;
  try {
    let auth = '';
    const res = await fetchSonarIssues({ envFile, fetchFn: async (url, init) => { auth = init.headers.Authorization; return { ok: true, json: async () => ({ issues: [] }) }; } });
    assert.strictEqual(res.status, 'completed');
    assert.ok(Buffer.from(auth.replace('Basic ', ''), 'base64').toString().startsWith('from-env-file:'));
  } finally {
    if (saved === undefined) delete process.env.SONAR_TOKEN; else process.env.SONAR_TOKEN = saved;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
