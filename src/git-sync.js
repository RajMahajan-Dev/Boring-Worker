import { execFile } from 'node:child_process';
import { resolveRepositoryPath } from './safe-path.js';
import { resolveGitExecutable, fixedPathEnv, hiddenSpawnOptions } from './executables.js';

/**
 * Auto-sync with the remote repository (Continuous Mode, PR/apply-safe).
 * Every sync interval: git fetch origin; if origin/<base> moved, update
 * the local base safely and let the caller rescan + solve + publish PR.
 * Never force, never overwrite uncommitted user changes, never push or
 * merge main. Dirty tree or divergence -> sync_blocked, keep watching.
 */

export function runGit(args, cwd, timeout = 60000) {
  return new Promise((resolve) => {
    const gitExe = resolveGitExecutable();
    if (!gitExe) return resolve({ ok: false, code: 'spawn_error', stdout: '', stderr: 'git executable not found in fixed install locations; PATH lookup is not used.' });
    try {
      const child = execFile(gitExe, args, hiddenSpawnOptions({ cwd, timeout, env: fixedPathEnv() }), (error, stdout, stderr) => {
        resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout || '').trim(), stderr: String(stderr || error?.message || '').trim() });
      });
      child.on('error', (error) => resolve({ ok: false, code: error?.code ?? 'spawn_error', stdout: '', stderr: String(error?.message || error) }));
    } catch (error) {
      resolve({ ok: false, code: 'spawn_error', stdout: '', stderr: String(error?.message || error) });
    }
  });
}

/** Porcelain v1 line -> filename. runGit trims stdout, so the first line
 * may lose its leading status space ("M package-lock.json", not
 * " M package-lock.json"); slicing 3 chars ate the 'p' -> ackage-lock. */
export function parsePorcelainLine(line) {
  const rest = line[2] === ' ' ? line.slice(3) : line[1] === ' ' ? line.slice(2) : line;
  return rest.trim().replace(/^"|"$/g, '').split(' -> ').pop();
}

const MARIGOLD_ARTIFACT = /^(runs|logs|\.omega)\//;

/** Porcelain entries that are not Marigold's own artifacts. */
export async function dirtyEntries(root, marigoldFiles = []) {
  const res = await runGit(['status', '--porcelain'], root);
  if (!res.ok) return [{ file: '(git status failed)', marigold: false }];
  const allowed = new Set(marigoldFiles);
  return res.stdout.split('\n').filter(Boolean).map((line) => {
    const file = line.slice(3).trim().replace(/^"|"$/g, '').split(' -> ').pop();
    return { file, marigold: MARIGOLD_ARTIFACT.test(file) || allowed.has(file) };
  }).filter((e) => !MARIGOLD_ARTIFACT.test(e.file));
}

export async function gitRootOf(repositoryPath) {
  const safe = resolveRepositoryPath(repositoryPath);
  if (!safe) return null;
  const res = await runGit(['rev-parse', '--show-toplevel'], safe);
  return res.ok && res.stdout ? resolveRepositoryPath(res.stdout) : null;
}

export async function currentBranch(root) {
  const res = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], root);
  return res.ok ? res.stdout : null;
}

export async function detectBaseBranch(root, preferred) {
  if (preferred) return preferred;
  const head = await runGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], root);
  if (head.ok && head.stdout.startsWith('origin/')) return head.stdout.slice('origin/'.length);
  for (const name of ['main', 'master']) {
    const res = await runGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`], root);
    if (res.ok) return name;
  }
  const cur = await currentBranch(root);
  return cur && !cur.startsWith('nightshift/') ? cur : 'main';
}

/**
 * One sync check. `state` carries lastRemoteHead / blockedRemoteHead so
 * repeated checks do not re-log the same update or block.
 * Returns {status: 'unavailable'|'up_to_date'|'updated'|'blocked', ...}.
 * On 'updated' the local checkout already contains the new base commits
 * (fast-forwarded base, or merged into the nightshift PR branch).
 */
export async function syncWithRemote({ repositoryPath, baseBranch = null, prBranch = null, marigoldFiles = [], state = {} }) {
  const root = await gitRootOf(repositoryPath);
  if (!root) return { status: 'unavailable', reason: 'Not a git repository; auto-sync off.' };
  const remote = await runGit(['remote', 'get-url', 'origin'], root);
  if (!remote.ok) return { status: 'unavailable', reason: 'No git remote named origin; auto-sync off.' };

  const base = baseBranch || await detectBaseBranch(root);
  const fetch = await runGit(['fetch', 'origin', base], root, 120000);
  if (!fetch.ok) return { status: 'unavailable', baseBranch: base, reason: `git fetch origin ${base} failed: ${fetch.stderr}` };

  const remoteHeadRes = await runGit(['rev-parse', `origin/${base}`], root);
  if (!remoteHeadRes.ok) return { status: 'unavailable', baseBranch: base, reason: `origin/${base} not found after fetch.` };
  const remoteHead = remoteHeadRes.stdout;

  if (!state.lastRemoteHead) {
    // First check of the run: record where origin is, and fast-forward a
    // clean local base that is simply behind, so solving starts current.
    state.lastRemoteHead = remoteHead;
    const localBase = await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${base}`], root);
    if (localBase.ok && localBase.stdout !== remoteHead) {
      const behind = await runGit(['merge-base', '--is-ancestor', localBase.stdout, remoteHead], root);
      if (behind.ok) return applyUpdate({ root, base, prBranch, marigoldFiles, state, fromHead: localBase.stdout, remoteHead, initial: true });
    }
    return { status: 'up_to_date', baseBranch: base, remoteHead };
  }

  if (remoteHead === state.lastRemoteHead) return { status: 'up_to_date', baseBranch: base, remoteHead };
  if (remoteHead === state.blockedRemoteHead) return { status: 'blocked', baseBranch: base, remoteHead, alreadyLogged: true, reason: state.blockedReason };

  return applyUpdate({ root, base, prBranch, marigoldFiles, state, fromHead: state.lastRemoteHead, remoteHead });
}

async function applyUpdate({ root, base, prBranch, marigoldFiles, state, fromHead, remoteHead, initial = false }) {
  const filesRes = await runGit(['diff', '--name-only', `${fromHead}..${remoteHead}`], root);
  const files = filesRes.ok && filesRes.stdout ? filesRes.stdout.split('\n').filter(Boolean) : [];
  const range = `${fromHead.slice(0, 7)}..${remoteHead.slice(0, 7)}`;
  const blocked = (reason) => {
    state.blockedRemoteHead = remoteHead;
    state.blockedReason = reason;
    return { status: 'blocked', baseBranch: base, remoteHead, range, files, reason };
  };

  const dirty = await dirtyEntries(root, marigoldFiles);
  const userDirty = dirty.filter((e) => !e.marigold);
  if (userDirty.length) {
    return blocked(`Uncommitted user changes in ${userDirty.map((e) => e.file).join(', ')}; refusing to overwrite. Commit or stash them and Marigold will sync on the next check.`);
  }
  const marigoldDirty = dirty.filter((e) => e.marigold).map((e) => e.file);
  const branch = await currentBranch(root);

  // Commit Marigold's own uncommitted fix on its PR branch before merging,
  // so the merge never has to overwrite it.
  if (marigoldDirty.length) {
    if (!prBranch || branch !== prBranch) {
      return blocked(`Uncommitted changes in ${marigoldDirty.join(', ')} outside the Marigold PR branch; refusing to overwrite.`);
    }
    await runGit(['add', '--', ...marigoldDirty], root);
    const commit = await runGit(['commit', '-m', 'Night Shift: README maintenance (auto-sync checkpoint)'], root);
    if (!commit.ok && !/nothing to commit/i.test(commit.stdout + commit.stderr)) {
      return blocked(`Could not commit Marigold branch changes before sync: ${commit.stderr || commit.stdout}`);
    }
  }

  if (prBranch && branch === prBranch) {
    // Bring new base commits into the PR branch; base itself stays put
    // until the maintainer merges. Conflict -> abort, keep solving local.
    const merge = await runGit(['merge', '--no-edit', `origin/${base}`], root);
    if (!merge.ok) {
      await runGit(['merge', '--abort'], root);
      return blocked(`Merging origin/${base} into ${prBranch} conflicted; merge aborted, local work untouched. Resolve manually, then Marigold resumes syncing.`);
    }
  } else {
    // On the base branch (or apply-safe local mode): fast-forward only.
    if (branch !== base) {
      const checkout = await runGit(['checkout', base], root);
      if (!checkout.ok) return blocked(`Could not checkout ${base} to fast-forward: ${checkout.stderr}`);
    }
    const ff = await runGit(['merge', '--ff-only', `origin/${base}`], root);
    if (!ff.ok) {
      return blocked(`Local ${base} has diverged from origin/${base}; fast-forward refused (never force). Reconcile manually.`);
    }
    if (prBranch) {
      // Return to the PR branch and merge the fresh base into it so new
      // fixes are solved on top of the latest code.
      const exists = await runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${prBranch}`], root);
      const checkout = exists.ok ? await runGit(['checkout', prBranch], root) : await runGit(['checkout', '-b', prBranch], root);
      if (!checkout.ok) return blocked(`Base updated, but could not checkout ${prBranch}: ${checkout.stderr}`);
      const merge = await runGit(['merge', '--no-edit', `origin/${base}`], root);
      if (!merge.ok) {
        await runGit(['merge', '--abort'], root);
        return blocked(`Merging origin/${base} into ${prBranch} conflicted; merge aborted. Resolve manually, then Marigold resumes syncing.`);
      }
    }
  }

  state.lastRemoteHead = remoteHead;
  state.blockedRemoteHead = null;
  state.blockedReason = null;
  return { status: 'updated', baseBranch: base, remoteHead, range, files, initial };
}
