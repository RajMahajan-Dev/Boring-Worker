import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseGitHubRepo, addRepository } from './repo-link.js';
import { discoverRepositories, validateRepositoryPath } from './dashboard-server.js';

test('parseGitHubRepo: URL, .git, owner/repo accepted; injection/credentials/other hosts rejected', () => {
  assert.strictEqual(parseGitHubRepo('https://github.com/RajMahajan-Dev/Boring-Worker').slug, 'RajMahajan-Dev/Boring-Worker');
  assert.strictEqual(parseGitHubRepo('https://github.com/owner/repo.git').repositoryPath, 'repos/owner-repo');
  assert.strictEqual(parseGitHubRepo('owner/repo').cloneUrl, 'https://github.com/owner/repo.git');
  for (const bad of [
    'https://github.com/owner/repo; rm -rf /', 'owner/repo --upload-pack=touch',
    'https://user:pass@github.com/owner/repo', 'https://gitlab.com/owner/repo',
    'git@github.com:owner/repo.git', 'https://github.com/owner/repo/tree/main',
    '../owner/repo', 'owner/../repo', 'https://github.com/-owner/repo', '', null
  ]) assert.strictEqual(parseGitHubRepo(bad), null, String(bad));
});

test('addRepository: clone args are fixed array, no shell; existing dirty clone blocked', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-link-'));
  try {
    const calls = [];
    const runner = async (args, cwd) => { calls.push({ args, cwd }); return { ok: true, stdout: '', stderr: '' }; };
    const r = await addRepository('https://github.com/owner/repo', { projectRoot: root, runner });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 'cloned');
    assert.deepStrictEqual(calls[0].args, ['clone', 'https://github.com/owner/repo.git', path.join(root, 'repos', 'owner-repo')]);

    await fs.mkdir(path.join(root, 'repos', 'owner-repo'), { recursive: true });
    const dirtyRunner = async (args) => {
      if (args[0] === 'remote') return { ok: true, stdout: 'https://github.com/owner/repo.git', stderr: '' };
      if (args[0] === 'status') return { ok: true, stdout: ' M README.md', stderr: '' };
      return { ok: true, stdout: '', stderr: '' };
    };
    const blocked = await addRepository('owner/repo', { projectRoot: root, runner: dirtyRunner });
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.status, 'blocked');
    assert.ok(blocked.error.includes('uncommitted changes'));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('allowlist discovers repos/<owner>-<repo> with README+package.json', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-allow-'));
  try {
    await fs.writeFile(path.join(root, 'README.md'), '# root');
    await fs.writeFile(path.join(root, 'package.json'), '{}');
    const dest = path.join(root, 'repos', 'owner-repo');
    await fs.mkdir(dest, { recursive: true });
    await fs.writeFile(path.join(dest, 'README.md'), '# repo');
    await fs.writeFile(path.join(dest, 'package.json'), '{}');
    const found = discoverRepositories(root);
    assert.strictEqual(found.get('repos/owner-repo'), dest);
    assert.strictEqual(validateRepositoryPath('repos/owner-repo', root), dest);
    assert.strictEqual(validateRepositoryPath('repos/owner-repo; rm -rf /', root), null);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
