import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { safeJoinInside } from './safe-path.js';
import { resolveGitExecutable, fixedPathEnv, hiddenSpawnOptions } from './executables.js';

/**
 * Add a GitHub repository by link. Strict validation: github.com only,
 * owner/repo only, no credentials, no shell. Clone URL is built
 * server-side from validated parts; git runs via fixed absolute path.
 * Private repos use Raj's existing git/gh auth on his machine; no token
 * is ever stored here.
 */

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

export function parseGitHubRepo(input) {
  if (!input || typeof input !== 'string' || input.length > 300) return null;
  const text = input.trim();
  if (!text || /[\s;|&$`"'<>\\]/.test(text)) return null;
  let owner = null; let repo = null;
  const short = text.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/);
  if (short) { owner = short[1]; repo = short[2]; }
  else {
    let url;
    try { url = new URL(text); } catch { return null; }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') return null;
    if (url.username || url.password || url.search || url.hash) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length !== 2) return null;
    owner = parts[0]; repo = parts[1].replace(/\.git$/, '');
  }
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === '.' || repo === '..' || repo.startsWith('-')) return null;
  return {
    owner, repo,
    slug: `${owner}/${repo}`,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    dirName: `${owner}-${repo}`,
    repositoryPath: `repos/${owner}-${repo}`
  };
}

function defaultRunner(args, cwd) {
  return new Promise((resolve) => {
    const git = resolveGitExecutable();
    if (!git) return resolve({ ok: false, code: 'spawn_error', stdout: '', stderr: 'git executable not found in fixed install locations; PATH lookup is not used.' });
    try {
      const child = execFile(git, args, hiddenSpawnOptions({ cwd, timeout: 180000, env: fixedPathEnv() }), (error, stdout, stderr) => {
        resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout || '').trim(), stderr: String(stderr || error?.message || '').trim() });
      });
      child.on('error', (error) => resolve({ ok: false, code: error?.code ?? 'spawn_error', stdout: '', stderr: String(error?.message || error) }));
    } catch (error) {
      resolve({ ok: false, code: error?.code ?? 'spawn_error', stdout: '', stderr: String(error?.message || error) });
    }
  });
}

/**
 * Clone into repos/<owner>-<repo>, or fetch/pull --ff-only when it
 * already exists and is clean. Dirty existing clone = blocked, truthful.
 */
export async function addRepository(input, { projectRoot, runner = defaultRunner } = {}) {
  const parsed = parseGitHubRepo(input);
  if (!parsed) return { ok: false, status: 'invalid', error: 'Enter a GitHub repo link like https://github.com/owner/repo or owner/repo.' };
  const reposDir = safeJoinInside(projectRoot, 'repos');
  const dest = safeJoinInside(projectRoot, parsed.repositoryPath);
  if (!reposDir || !dest) return { ok: false, status: 'invalid', error: 'Repository path escapes the project.' };
  await fs.mkdir(reposDir, { recursive: true });
  let exists = false;
  try { exists = (await fs.stat(dest)).isDirectory(); } catch { exists = false; }
  if (!exists) {
    const clone = await runner(['clone', parsed.cloneUrl, dest], projectRoot);
    if (!clone.ok) {
      return { ok: false, status: 'clone_failed', ...parsed,
        error: `Clone failed. Public repos clone directly; private repos need your existing git/gh login on this machine. Git said: ${(clone.stderr || 'unknown error').slice(0, 300)}` };
    }
    return { ok: true, status: 'cloned', ...parsed, message: `Cloned ${parsed.slug}. Ready to run.` };
  }
  const origin = await runner(['remote', 'get-url', 'origin'], dest);
  const originSlug = origin.ok ? parseGitHubRepo(origin.stdout)?.slug : null;
  if (originSlug !== parsed.slug) {
    return { ok: false, status: 'blocked', ...parsed, error: `${parsed.repositoryPath} already exists but its origin is not ${parsed.slug}. Not touching it.` };
  }
  const status = await runner(['status', '--porcelain'], dest);
  if (!status.ok) return { ok: false, status: 'blocked', ...parsed, error: `Cannot check ${parsed.repositoryPath}: ${status.stderr.slice(0, 200)}` };
  if (status.stdout) {
    return { ok: false, status: 'blocked', ...parsed, error: `${parsed.repositoryPath} has uncommitted changes. Commit or stash them first; Marigold will not overwrite.` };
  }
  const fetch = await runner(['fetch', 'origin'], dest);
  if (!fetch.ok) return { ok: false, status: 'update_failed', ...parsed, error: `Fetch failed: ${fetch.stderr.slice(0, 300)}` };
  const pull = await runner(['pull', '--ff-only'], dest);
  if (!pull.ok) return { ok: false, status: 'blocked', ...parsed, error: `Pull is not fast-forward, so nothing was changed: ${pull.stderr.slice(0, 300)}` };
  return { ok: true, status: 'updated', ...parsed, message: `${parsed.slug} updated. Ready to run.` };
}

export async function listRepositories(projectRoot, discover) {
  const found = discover(projectRoot);
  return [...found.entries()].map(([repositoryPath, abs]) => ({
    repositoryPath,
    name: repositoryPath === '.' ? 'Boring-Worker (this repo)' : path.basename(abs),
    label: repositoryPath === '.' ? 'Boring-Worker (this repo)' : repositoryPath
  })).sort((a, b) => (a.repositoryPath === '.' ? -1 : b.repositoryPath === '.' ? 1 : a.repositoryPath.localeCompare(b.repositoryPath)));
}
