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
