import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runProjectChecks } from './project-checks.js';
import { buildPrBody } from './pull-request.js';

async function fixture(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-checks-'));
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content);
  }
  return dir;
}
const titles = (r) => r.findings.map((f) => f.title);

test('project checks: deps duplicate/wildcard/missing lockfile with file:line', async () => {
  const dir = await fixture({
    'README.md': '# x\n',
    'package.json': JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { a: '*', b: '^1.0.0' }, devDependencies: { b: '^1.0.0' } }, null, 2)
  });
  try {
    const r = await runProjectChecks(dir);
    assert.ok(titles(r).some((t) => t.includes('Duplicate dependency "b"')));
    assert.ok(titles(r).some((t) => t.includes('Unpinned dependency "a"')));
    assert.ok(titles(r).some((t) => t.includes('Missing package-lock.json')));
    assert.ok(r.findings.every((f) => f.location && f.decision === 'propose_in_pr'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('project checks: lockfile out of sync', async () => {
  const dir = await fixture({
    'README.md': '# x\n',
    'package.json': JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { a: '^2.0.0' } }),
    'package-lock.json': JSON.stringify({ name: 'x', version: '1.0.0', packages: { '': { dependencies: { a: '^1.0.0' } } } })
  });
  try {
    const r = await runProjectChecks(dir);
    assert.ok(titles(r).some((t) => t.includes('out of sync')));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('project checks: requirements unpinned/duplicate/invalid with lines', async () => {
  const dir = await fixture({
    'README.md': 'Install from requirements.txt\n',
    'package.json': JSON.stringify({ scripts: {} }),
    'requirements.txt': 'flask\nrequests==2.0\nrequests==2.1\n!!!bad line!!!\n'
  });
  try {
    const r = await runProjectChecks(dir);
    const unpinned = r.findings.find((f) => f.title.includes('Unpinned package "flask"'));
    assert.strictEqual(unpinned.location, 'requirements.txt:1');
    assert.ok(r.findings.some((f) => f.title.includes('Duplicate package "requests"') && f.line === 3));
    assert.ok(r.findings.some((f) => f.title.includes('Invalid requirements.txt') && f.line === 4));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('project checks: env missing/unused, secret redacted extreme, workflow basics', async () => {
  const dir = await fixture({
    'README.md': '# x\nRun docker build -f Dockerfile .\n',
    'package.json': JSON.stringify({ scripts: {} }),
    '.env.example': 'USED_VAR=\nUNUSED_VAR=\n',
    'src/app.js': "const a = process.env.USED_VAR;\nconst b = process.env.MISSING_VAR;\nconst api_key = 'sk-live-1234567890abcdef';\n",
    '.github/workflows/ci.yml': 'jobs:\n\tbuild:\n    steps: []\n'
  });
  try {
    const r = await runProjectChecks(dir);
    assert.ok(r.findings.some((f) => f.title.includes('MISSING_VAR missing') && f.location === 'src/app.js:2'));
    assert.ok(r.findings.some((f) => f.title.includes('UNUSED_VAR') && f.location === '.env.example:2'));
    const secret = r.findings.find((f) => f.title.includes('Secret-looking'));
    assert.strictEqual(secret.severity, 'extreme');
    assert.ok(!JSON.stringify(r).includes('sk-live'));
    assert.ok(r.findings.some((f) => f.title.includes('Dockerfile mentioned')));
    assert.ok(r.findings.some((f) => f.title.includes('tab characters')));
    assert.ok(r.findings.some((f) => f.title.includes('no runs-on')));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('project checks: committed .env is extreme, values never shown', async () => {
  const dir = await fixture({
    'README.md': '# x\n', 'package.json': JSON.stringify({ scripts: {} }),
    '.env': 'TOKEN=supersecretvalue123\n', 'LICENSE': 'MIT', '.gitignore': 'node_modules/\nlogs/\n'
  });
  const git = (args) => new Promise((res, rej) => execFile('git', args, { cwd: dir }, (e, o, se) => e ? rej(new Error(se)) : res(o)));
  try {
    await git(['init', '-b', 'main']);
    await git(['config', 'user.email', 't@example.com']);
    await git(['config', 'user.name', 'T']);
    await git(['add', '.env', 'README.md', 'package.json', 'LICENSE', '.gitignore']);
    await git(['commit', '-m', 'init']);
    const r = await runProjectChecks(dir);
    const f = r.findings.find((x) => x.title.includes('.env is committed'));
    assert.ok(f && f.severity === 'extreme');
    assert.ok(!JSON.stringify(r).includes('supersecretvalue'));
    assert.ok(r.findings.some((x) => x.title.includes('.gitignore does not ignore .env')));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('PR body: simple headings, file:line, no garbled npm run for link/sonar/project', () => {
  const body = buildPrBody({
    runId: 'r1', status: 'pr_ready', summary: { appliedChanges: 1 },
    markdown: 'details here', aiStatus: { ai_status: 'working', model: 'qwen2.5:3b' },
    prText: 'https://github.com/example/repo/pull/1',
    fixed: [{ from: 'npm run tests', to: 'npm run test', file: 'README.md', line: 3, applied: true }],
    tasks: [
      { command: 'demo', decision: 'propose_in_pr', file: 'README.md', line: 5 },
      { kind: 'broken_link', title: 'Broken README link (HTTP 404)', detail: 'https://example.com/gone', suggestion: 'update', decision: 'propose_in_pr', file: 'README.md', line: 7 },
      { kind: 'sonar', title: 'SonarQube MAJOR rule1', detail: 'Fix me', suggestion: 'fix', decision: 'propose_in_pr', location: 'src/a.js:9' },
      { kind: 'project', title: 'Unpinned package "flask" in requirements.txt', detail: 'no version', suggestion: 'Pin it.', severity: 'simple', decision: 'propose_in_pr', location: 'requirements.txt:1' },
      { command: 'deploy', decision: 'extreme_human_approval', file: 'README.md', line: 11 }
    ]
  });
  assert.ok(body.includes('### What was fixed'));
  assert.ok(body.includes('`npm run tests` -> `npm run test` at README.md:3'));
  assert.ok(body.includes('### What maintainer must decide'));
  assert.ok(body.includes('`npm run demo` at README.md:5'));
  assert.ok(body.includes('Broken link at README.md:7'));
  assert.ok(body.includes('SonarQube issue at src/a.js:9'));
  assert.ok(body.includes('requirements.txt:1'));
  assert.ok(body.includes('### Blocked (extreme, human approval only)'));
  assert.ok(body.includes('`npm run deploy` at README.md:11'));
  assert.ok(body.includes('- AI status: working (qwen2.5:3b)'));
  assert.ok(body.includes('- Pull request: https://github.com/example/repo/pull/1'));
  assert.ok(!body.includes('npm run Broken README link'));
  assert.ok(!body.includes('{{PR_URL}}'));
  assert.ok(body.includes('<details>'));
});
