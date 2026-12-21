import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveRepositoryPath, safeJoinInside } from './safe-path.js';
import { resolveGitExecutable, resolveGhExecutable, fixedPathEnv } from './executables.js';

/**
 * Pull-request mode. Agents never push to main and never merge.
 * Safe fixes land on a nightshift/<runId> branch; the maintainer
 * reviews the PR before merging, so human approval is only needed
 * for extreme risky commands (handled by Triager, not here).
 */

function run(command, args, cwd) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => { if (!settled) { settled = true; resolve(result); } };
    // A .js mock/tool runs through Node itself: works on Windows and Linux,
    // unlike a .sh script (spawn EFTYPE on Windows) or a .cmd shim.
    const isNodeScript = /\.(?:js|mjs|cjs)$/i.test(String(command));
    const exe = isNodeScript ? process.execPath : command === 'git' ? resolveGitExecutable() : command === 'gh' ? resolveGhExecutable() : null;
    const exeArgs = isNodeScript ? [command, ...args] : args;
    if (!exe) return done({ ok: false, code: 'spawn_error', stdout: '', stderr: `${command} executable not found in fixed install locations; PATH lookup is not used.` });
    try {
      const child = execFile(exe, exeArgs, { cwd, timeout: 120000, env: fixedPathEnv() }, (error, stdout, stderr) => {
        done({
          ok: !error,
          code: error?.code ?? 0,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || error?.message || '').trim()
        });
      });
      // Spawn failures (ENOENT: gh not installed, EFTYPE: wrong file type
      // on Windows, EACCES) must resolve as a failure, never throw, so
      // finalizePullRequest can fall back to branch/commit + exact command.
      child.on('error', (error) => {
        done({ ok: false, code: error?.code ?? 'spawn_error', stdout: '', stderr: String(error?.message || error) });
      });
    } catch (error) {
      done({ ok: false, code: error?.code ?? 'spawn_error', stdout: '', stderr: String(error?.message || error) });
    }
  });
}

export function prBranchName(runId) {
  const safe = String(runId || Date.now()).replace(/[^a-zA-Z0-9._-]/g, '-');
  return `nightshift/${safe}`;
}

async function gitRoot(repositoryPath) {
  const safeRepositoryPath = resolveRepositoryPath(repositoryPath);
  if (!safeRepositoryPath) return null;
  const res = await run('git', ['rev-parse', '--show-toplevel'], safeRepositoryPath);
  if (!res.ok || !res.stdout) return null;
  return resolveRepositoryPath(res.stdout.trim());
}

/** Create/checkout the nightshift branch. Returns context or a prepared-failure. */
export async function preparePrBranch(repositoryPath, runId) {
  const root = await gitRoot(repositoryPath);
  if (!root) return { ok: false, status: 'not_a_git_repo', error: `'${repositoryPath}' is not inside a git repository; PR branch not created.` };
  const branch = prBranchName(runId);
  if (branch === 'main' || branch === 'master') return { ok: false, status: 'refused_main', error: 'Refusing to work on main.' };
  const current = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], root);
  const originalBranch = current.ok ? current.stdout : null;
  if (originalBranch === branch) return { ok: true, root, branch, originalBranch, reused: true };
  const exists = await run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], root);
  const checkout = exists.ok
    ? await run('git', ['checkout', branch], root)
    : await run('git', ['checkout', '-b', branch], root);
  if (!checkout.ok) return { ok: false, status: 'branch_failed', root, branch, originalBranch, error: checkout.stderr };
  return { ok: true, root, branch, originalBranch, reused: exists.ok };
}

export function buildPrBody({ runId, status, summary = {}, markdown = '', tasks = [] }) {
  const proposed = tasks.filter((t) => t.decision === 'propose_in_pr');
  const extreme = tasks.filter((t) => t.decision === 'extreme_human_approval');
  const lines = [
    '## Night Shift proposal',
    '',
    `Run: \`${runId}\` · Status: \`${status}\``,
    '',
    'Agents never push to main. This PR is the review gate: maintainer, please check before merging.',
    ''
  ];
  if (proposed.length) {
    lines.push('### Proposed for maintainer (no script invented)', '');
    for (const t of proposed) lines.push(`- \`npm run ${t.command}\` is in the README but missing from package.json. ${t.suggestion || 'Add the real script, point README to an existing script, or remove the line before merging.'}`);
    lines.push('');
  }
  if (extreme.length) {
    lines.push('### Extreme case — human approval required', '');
    for (const t of extreme) lines.push(`- \`npm run ${t.command}\` is risky/destructive. Nothing was auto-fixed or run. A human must approve any change.`);
    lines.push('');
  }
  lines.push(
    `Safe fixes planned: ${summary.plannedChanges ?? summary.planned ?? 0} · applied on this branch: ${summary.appliedChanges ?? summary.solved ?? 0}`,
    '',
    '### Report',
    '',
    markdown || '_No report body._',
    ''
  );
  return lines.join('\n');
}

/**
 * Commit branch changes (README safe fix and/or report file), push the
 * branch, and create the PR with gh when available. If gh or the push
 * is unavailable, the branch/commit stay local and exact commands are
 * returned. Never pushes main, never merges.
 */
export async function finalizePullRequest(context, options = {}) {
  const { root, branch, originalBranch } = context;
  const title = options.title || 'Night Shift: README maintenance proposal';
  const body = options.body || '';
  const safeRoot = resolveRepositoryPath(root) || root;
  const bodyDir = safeJoinInside(safeRoot, 'runs', String(options.runId || 'pr').replace(/[^a-zA-Z0-9._-]/g, '-'));
  if (!bodyDir) return { status: 'failed', branch, error: 'PR body path escapes repository.' };
  await fs.mkdir(bodyDir, { recursive: true }).catch(() => {});
  const bodyPath = safeJoinInside(bodyDir, 'pr-body.md');
  await fs.writeFile(bodyPath, body, 'utf8').catch(() => {});

  const restore = async () => {
    if (originalBranch && originalBranch !== branch) await run('git', ['checkout', originalBranch], root);
  };

  const statusRes = await run('git', ['status', '--porcelain'], root);
  const changed = statusRes.stdout ? statusRes.stdout.split('\n').filter(Boolean) : [];
  let commit = null;
  if (changed.length) {
    const files = (options.files && options.files.length)
      ? options.files.filter((f) => typeof f === 'string' && !path.isAbsolute(f) && safeJoinInside(safeRoot, f))
      : changed.map((line) => line.slice(3).trim()).filter((f) => !f.startsWith('runs/') && !f.startsWith('logs/') && safeJoinInside(safeRoot, f));
    if (files.length) {
      await run('git', ['add', '--', ...files], root);
      const staged = await run('git', ['diff', '--cached', '--quiet'], root);
      const commitRes = staged.ok
        ? { ok: true, stdout: 'nothing to commit', stderr: '' }
        : await run('git', ['commit', '-m', title], root);
      if (!commitRes.ok && !/nothing to commit/i.test(commitRes.stdout + commitRes.stderr)) {
        await restore();
        return { status: 'commit_failed', branch, bodyPath, title, error: commitRes.stderr || commitRes.stdout };
      }
      const head = await run('git', ['rev-parse', '--short', 'HEAD'], root);
      commit = head.ok ? head.stdout : null;
    }
  }

  const ahead = await run('git', ['rev-list', '--count', `${originalBranch || 'HEAD'}..${branch}`], root).catch(() => null);
  const hasCommits = commit || (ahead?.ok && Number(ahead.stdout) > 0);
  if (!hasCommits) {
    await restore();
    return { status: 'no_changes', branch, commit: null, bodyPath, title, message: 'Nothing to propose: no safe fix and no report file. No PR created.' };
  }

  const ghCommand = options.ghCommand || process.env.NIGHTSHIFT_GH_COMMAND || 'gh';
  const push = await run('git', ['push', '-u', 'origin', branch], root);
  if (!push.ok) {
    await restore();
    return {
      status: 'branch_prepared', branch, commit, bodyPath, title,
      error: `Branch push failed: ${push.stderr}`,
      command: `git push -u origin ${branch} && ${ghCommand} pr create --head ${branch} --title "${title}" --body-file ${bodyPath}`
    };
  }
  // Auto-sync publishes repeatedly: if a PR already exists for this branch,
  // the push above already updated it. Never create a duplicate.
  const existing = await run(ghCommand, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url', '--limit', '1'], root);
  if (existing.ok) {
    try {
      const list = JSON.parse(existing.stdout || '[]');
      if (Array.isArray(list) && list[0]?.url) {
        await restore();
        return { status: 'pr_updated', branch, commit, bodyPath, title, prUrl: list[0].url, message: 'Existing pull request updated with the new commits.' };
      }
    } catch { /* fall through to create */ }
  }
  const pr = await run(ghCommand, ['pr', 'create', '--head', branch, '--title', title, '--body-file', bodyPath], root);
  await restore();
  if (!pr.ok && /already exists/i.test(pr.stderr + pr.stdout)) {
    const url = ((pr.stderr + pr.stdout).match(/https?:\/\/\S+/) || [null])[0];
    return { status: 'pr_updated', branch, commit, bodyPath, title, prUrl: url, message: 'Existing pull request updated with the new commits.' };
  }
  if (!pr.ok) {
    return {
      status: 'branch_pushed_pr_pending', branch, commit, bodyPath, title,
      error: `gh pr create failed: ${pr.stderr}`,
      command: `${ghCommand} pr create --head ${branch} --title "${title}" --body-file ${bodyPath}`
    };
  }
  const prUrl = (pr.stdout.match(/https?:\/\/\S+/) || [pr.stdout])[0];
  return { status: 'pr_created', branch, commit, bodyPath, title, prUrl };
}
