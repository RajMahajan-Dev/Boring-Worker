import fs from 'node:fs';
import path from 'node:path';

/** Fixed absolute executable resolution: never PATH lookup (Sonar S4036). */
export const GIT_CANDIDATES = [
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  '/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'
];
export const GH_CANDIDATES = [
  'C:\\Program Files\\GitHub CLI\\gh.exe',
  'C:\\Program Files (x86)\\GitHub CLI\\gh.exe',
  '/usr/bin/gh', '/usr/local/bin/gh', '/opt/homebrew/bin/gh'
];
export function resolveFixedExecutable(candidates, exists = (f) => fs.existsSync(f)) {
  for (const candidate of candidates) if (exists(candidate)) return candidate;
  return null;
}
export const resolveGitExecutable = (exists) => resolveFixedExecutable(GIT_CANDIDATES, exists);
export const resolveGhExecutable = (exists) => resolveFixedExecutable(GH_CANDIDATES, exists);
/** npm ships beside Node; run its CLI through process.execPath, no shell/PATH. */
export function resolveNpmCli(exists = (f) => fs.existsSync(f), execPath = process.execPath, env = process.env) {
  if (env.npm_execpath && path.isAbsolute(env.npm_execpath) && env.npm_execpath.endsWith('npm-cli.js') && exists(env.npm_execpath)) return env.npm_execpath;
  const dir = path.dirname(execPath);
  const candidates = [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    '/usr/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/local/lib/node_modules/npm/bin/npm-cli.js'
  ];
  return resolveFixedExecutable(candidates, exists);
}
export function fixedPathEnv(env = process.env) {
  const fixed = process.platform === 'win32'
    ? 'C:\\Windows\\system32;C:\\Windows;C:\\Program Files\\Git\\cmd;C:\\Program Files\\GitHub CLI'
    : '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin';
  return { ...env, PATH: fixed, Path: fixed };
}
