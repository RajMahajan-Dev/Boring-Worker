import test from 'node:test';
import assert from 'node:assert';
import { resolveGitExecutable, resolveGhExecutable, resolveNpmCli, fixedPathEnv, GIT_CANDIDATES } from './executables.js';

test('git/gh resolve only from fixed absolute candidates', () => {
  assert.strictEqual(resolveGitExecutable((f) => f === '/usr/bin/git'), '/usr/bin/git');
  assert.strictEqual(resolveGitExecutable(() => false), null);
  assert.strictEqual(resolveGhExecutable((f) => f.includes('GitHub CLI')), 'C:\\Program Files\\GitHub CLI\\gh.exe');
  assert.ok(GIT_CANDIDATES.every((c) => c.startsWith('/') || /^[A-Z]:\\/.test(c)));
});
test('npm cli beside node, fixed PATH env', () => {
  assert.ok(resolveNpmCli((f) => f.endsWith('npm-cli.js'), '/usr/bin/node').endsWith('npm-cli.js'));
  assert.strictEqual(resolveNpmCli(() => false, '/usr/bin/node'), null);
  assert.ok(!fixedPathEnv({ PATH: '/tmp/evil' }).PATH.includes('/tmp'));
});
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hiddenSpawnOptions } from './executables.js';

test('hiddenSpawnOptions hides Windows console, no shell', () => {
  const o = hiddenSpawnOptions({ cwd: '/tmp', detached: true, shell: true, windowsHide: false });
  assert.strictEqual(o.windowsHide, true);
  assert.strictEqual(o.shell, false);
  assert.strictEqual(o.cwd, '/tmp');
  assert.strictEqual(o.detached, true);
});
test('every spawn/execFile in src uses hiddenSpawnOptions (no flashing terminals)', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))) {
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      if (/\b(spawn|execFile)\s*\(/.test(line) && !line.trim().startsWith('*')) {
        assert.ok(line.includes('hiddenSpawnOptions'), `${name}: ${line.trim()}`);
      }
    }
  }
});
