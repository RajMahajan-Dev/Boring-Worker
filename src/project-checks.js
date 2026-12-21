import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { resolveRepositoryPath, safeJoinInside } from './safe-path.js';
import { resolveGitExecutable, fixedPathEnv, hiddenSpawnOptions } from './executables.js';

/**
 * Project basics Scout: dependencies, requirements, env, secrets, repo
 * files. Read-only, propose_in_pr only. Never invents versions/secrets,
 * never edits package.json / requirements / .env. Secret values are
 * never printed: file:line only, redacted.
 */

const MAX_FINDINGS = 30;
const SKIP_DIRS = new Set(['node_modules', '.git', 'logs', 'runs', 'dist', 'reports', '.omega', '__pycache__']);

async function readSafe(root, rel) {
  const p = safeJoinInside(root, rel);
  if (!p) return null;
  try { return await fs.readFile(p, 'utf8'); } catch { return null; }
}
async function exists(root, rel) {
  const p = safeJoinInside(root, rel);
  if (!p) return false;
  try { await fs.stat(p); return true; } catch { return false; }
}
function lineOf(content, needle) {
  if (!content || !needle) return null;
  const lines = content.split(/\r?\n/);
  const i = lines.findIndex((l) => l.includes(needle));
  return i === -1 ? null : i + 1;
}
function finding(list, { title, detail, suggestion, file, line = null, severity = 'simple' }) {
  list.push({
    kind: 'project', decision: 'propose_in_pr', title, detail, suggestion,
    file, line, lines: line ? [line] : [],
    location: line ? `${file}:${line}` : `${file} (line not found)`,
    severity
  });
}

async function walkCode(root, dir = '', depth = 0, out = []) {
  if (depth > 4 || out.length >= 200) return out;
  let entries;
  try { entries = await fs.readdir(safeJoinInside(root, dir || '.'), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (out.length >= 200) break;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walkCode(root, rel, depth + 1, out); }
    else if (/\.(js|mjs|cjs|ts|tsx|jsx|py)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(rel);
  }
  return out;
}

function checkPackage(root, pkgText, lockText, list) {
  let pkg;
  try { pkg = JSON.parse(pkgText); } catch {
    finding(list, { title: 'package.json is not valid JSON', detail: 'package.json cannot be parsed.', suggestion: 'Fix the JSON syntax in package.json.', file: 'package.json', severity: 'complex' });
    return;
  }
  const deps = pkg.dependencies || {};
  const dev = pkg.devDependencies || {};
  const all = { ...deps, ...dev };
  for (const name of Object.keys(deps).filter((n) => n in dev)) {
    finding(list, { title: `Duplicate dependency "${name}"`, detail: `"${name}" is in both dependencies and devDependencies.`, suggestion: `Keep "${name}" in only one of dependencies/devDependencies.`, file: 'package.json', line: lineOf(pkgText, `"${name}"`) });
  }
  for (const [name, version] of Object.entries(all)) {
    if (version === '*' || version === 'latest' || version === 'x') {
      finding(list, { title: `Unpinned dependency "${name}"`, detail: `"${name}": "${version}" can change at any install.`, suggestion: `Pin "${name}" to a tested version range. Marigold does not invent a version.`, file: 'package.json', line: lineOf(pkgText, `"${name}"`) });
    }
  }
  if (Object.keys(all).length && !lockText) {
    finding(list, { title: 'Missing package-lock.json', detail: 'package.json has dependencies but no lockfile, so installs are not reproducible.', suggestion: 'Run npm install and commit package-lock.json.', file: 'package.json', line: 1, severity: 'complex' });
    return;
  }
  if (lockText) {
    let lock;
    try { lock = JSON.parse(lockText); } catch {
      finding(list, { title: 'package-lock.json is not valid JSON', detail: 'The lockfile cannot be parsed.', suggestion: 'Regenerate it with npm install.', file: 'package-lock.json', severity: 'complex' });
      return;
    }
    const lockRoot = lock.packages?.[''] || {};
    const lockDeps = { ...(lockRoot.dependencies || {}), ...(lockRoot.devDependencies || {}) };
    const outOfSync = [];
    if (lock.name && pkg.name && lock.name !== pkg.name) outOfSync.push(`name ${lock.name} != ${pkg.name}`);
    if (lock.version && pkg.version && lock.version !== pkg.version) outOfSync.push(`version ${lock.version} != ${pkg.version}`);
    for (const [n, v] of Object.entries(all)) if (lockDeps[n] !== v) outOfSync.push(`${n}: package.json ${v} vs lock ${lockDeps[n] || 'missing'}`);
    for (const n of Object.keys(lockDeps)) if (!(n in all)) outOfSync.push(`${n} in lock but not package.json`);
    if (outOfSync.length) {
      finding(list, { title: 'package-lock.json out of sync', detail: outOfSync.slice(0, 5).join('; '), suggestion: 'Run npm install so package-lock.json matches package.json, then commit both.', file: 'package-lock.json', line: 1, severity: 'complex' });
    }
  }
}

// Manual linear scans (no backtracking regex) for line parsing.
const isNameChar = (c) => /[A-Za-z0-9_.-]/.test(c);
const isSpace = (c) => c === ' ' || c === '\t';
function parseRequirement(line) {
  let i = 0;
  while (i < line.length && isNameChar(line[i])) i++;
  if (i === 0) return null;
  const name = line.slice(0, i);
  if (line[i] === '[') { const close = line.indexOf(']', i); if (close === -1) return null; i = close + 1; }
  while (isSpace(line[i])) i++;
  let op = null;
  for (const candidate of ['==', '>=', '<=', '~=', '!=', '>', '<']) {
    if (line.startsWith(candidate, i)) { op = candidate; i += candidate.length; break; }
  }
  while (isSpace(line[i])) i++;
  const versionStart = i;
  while (i < line.length && line[i] !== ';' && !isSpace(line[i])) i++;
  if (op && i === versionStart) return null;
  while (isSpace(line[i])) i++;
  if (i < line.length && line[i] !== ';') return null;
  return { name, op };
}
function parseQuotedDep(raw) {
  const open = raw.indexOf('"');
  if (open === -1) return null;
  const close = raw.indexOf('"', open + 1);
  if (close === -1) return null;
  const inside = raw.slice(open + 1, close).trim();
  let i = 0;
  while (i < inside.length && isNameChar(inside[i])) i++;
  if (i === 0) return null;
  return { name: inside.slice(0, i), rest: inside.slice(i) };
}
function parseEnvExampleName(raw) {
  let i = 0;
  while (isSpace(raw[i])) i++;
  if (raw[i] === '#') { i++; while (isSpace(raw[i])) i++; }
  const start = i;
  if (!/[A-Z_]/.test(raw[i] || '')) return null;
  i++;
  while (i < raw.length && /[A-Z0-9_]/.test(raw[i])) i++;
  const name = raw.slice(start, i);
  while (isSpace(raw[i])) i++;
  return raw[i] === '=' ? name : null;
}
function hasWorkflowJobs(text) {
  return text.split(/\r?\n/).some((l) => l.trimStart().startsWith('jobs:'));
}
function hasRunsOn(text) {
  return text.split(/\r?\n/).some((l) => l.trimStart().startsWith('runs-on:'));
}

function checkRequirements(file, text, list) {
  const seen = new Map();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('-')) return;
    const parsed = parseRequirement(line);
    const m = parsed ? [line, parsed.name, null, parsed.op] : null;
    if (!m) {
      finding(list, { title: `Invalid ${file} line`, detail: `Line ${i + 1} does not look like a valid package requirement.`, suggestion: 'Fix this line to the form name==version, or remove it.', file, line: i + 1, severity: 'complex' });
      return;
    }
    const name = m[1].toLowerCase();
    if (seen.has(name)) {
      finding(list, { title: `Duplicate package "${m[1]}" in ${file}`, detail: `"${m[1]}" also appears at ${file}:${seen.get(name)}.`, suggestion: 'Keep only one line for this package.', file, line: i + 1 });
    } else seen.set(name, i + 1);
    if (!m[3]) {
      finding(list, { title: `Unpinned package "${m[1]}" in ${file}`, detail: `"${m[1]}" has no version, so installs can break later.`, suggestion: `Pin it like ${m[1]}==<tested version>. Marigold does not invent a version.`, file, line: i + 1 });
    }
  });
}

function checkPyproject(text, list) {
  const lines = text.split(/\r?\n/);
  let inDeps = false;
  lines.forEach((raw, i) => {
    if (/dependencies\s*=\s*\[/.test(raw)) inDeps = true;
    if (inDeps) {
      const dep = parseQuotedDep(raw);
      const m = dep ? [raw, dep.name, dep.rest] : null;
      if (m && !/(==|>=|<=|~=)/.test(m[2])) {
        finding(list, { title: `Unpinned package "${m[1]}" in pyproject.toml`, detail: `"${m[1]}" has no version pin.`, suggestion: `Pin "${m[1]}" to a tested version. Marigold does not invent a version.`, file: 'pyproject.toml', line: i + 1 });
      }
      if (raw.includes(']')) inDeps = false;
    }
  });
}

const ENV_USE_RE = /(?:process\.env|os\.environ(?:\.get)?|os\.getenv|(?<![\w.])env)\s*(?:\.\s*([A-Z_][A-Z0-9_]*)|\(\s*['\"]([A-Z_][A-Z0-9_]*)['\"]|\[\s*['\"]([A-Z_][A-Z0-9_]*)['\"]\])/g;
const SECRET_RE = /(api[_-]?key|secret|token|password|passwd|private[_-]?key)\s*[:=]\s*['"]([^'"]{12,})['"]/i;

async function gitTracked(root, rel) {
  const git = resolveGitExecutable();
  if (!git) return false;
  return new Promise((resolve) => {
    execFile(git, ['ls-files', '--error-unmatch', '--', rel], hiddenSpawnOptions({ cwd: root, timeout: 10000, env: fixedPathEnv() }),
      (err, stdout) => resolve(!err && String(stdout).trim() === rel));
  });
}

export async function runProjectChecks(repositoryPath, options = {}) {
  const root = resolveRepositoryPath(repositoryPath);
  if (!root) return { status: 'unavailable', reason: 'Invalid repositoryPath.', findings: [] };
  const list = [];
  const [pkgText, lockText, readme, gitignore, envExample] = await Promise.all([
    readSafe(root, 'package.json'), readSafe(root, 'package-lock.json'),
    readSafe(root, 'README.md'), readSafe(root, '.gitignore'), readSafe(root, '.env.example')
  ]);
  if (pkgText) checkPackage(root, pkgText, lockText, list);

  for (const file of ['requirements.txt', 'requirements-dev.txt', 'dev-requirements.txt']) {
    const text = await readSafe(root, file);
    if (text) checkRequirements(file, text, list);
    else if (readme && new RegExp(`pip\\s+install[^\\n]*${file.replace('.', '\\.')}`).test(readme)) {
      finding(list, { title: `${file} mentioned in README but missing`, detail: `README.md:${lineOf(readme, file) ?? 'line not found'} mentions ${file}, but the file does not exist.`, suggestion: `Add ${file}, or remove the mention from README.`, file: 'README.md', line: lineOf(readme, file), severity: 'complex' });
    }
  }
  const pyproject = await readSafe(root, 'pyproject.toml');
  if (pyproject) checkPyproject(pyproject, list);
  const pipfile = await readSafe(root, 'Pipfile');
  if (pipfile) {
    pipfile.split(/\r?\n/).forEach((raw, i) => {
      const m = raw.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*"\*"/);
      if (m) finding(list, { title: `Unpinned package "${m[1]}" in Pipfile`, detail: `"${m[1]}" = "*" can change at any install.`, suggestion: `Pin "${m[1]}" to a tested version.`, file: 'Pipfile', line: i + 1 });
    });
  }

  // Env vars: code vs .env.example, committed .env, secret-looking values.
  const codeFiles = await walkCode(root);
  const usedVars = new Map(); // name -> {file,line}
  for (const rel of codeFiles) {
    const text = await readSafe(root, rel);
    if (!text) continue;
    text.split(/\r?\n/).forEach((raw, i) => {
      for (const m of raw.matchAll(ENV_USE_RE)) {
        const name = m[1] || m[2] || m[3];
        if (name && !usedVars.has(name)) usedVars.set(name, { file: rel, line: i + 1 });
      }
      const secret = raw.match(SECRET_RE);
      if (secret && !/example|placeholder|your[-_]|xxx|test|stub|redacted/i.test(secret[2])) {
        finding(list, { title: 'Secret-looking value in code (redacted)', detail: `A ${secret[1]} value is written directly in code. Value not shown.`, suggestion: 'Move it to .env, rotate the secret, and read it from the environment.', file: rel, line: i + 1, severity: 'extreme' });
      }
    });
  }
  if (readme) {
    readme.split(/\r?\n/).forEach((raw, i) => {
      const secret = raw.match(SECRET_RE);
      if (secret && !/example|placeholder|your[-_]|xxx|redacted/i.test(secret[2])) {
        finding(list, { title: 'Secret-looking value in README (redacted)', detail: `A ${secret[1]} value is written in README. Value not shown.`, suggestion: 'Remove it from README and rotate the secret.', file: 'README.md', line: i + 1, severity: 'extreme' });
      }
    });
  }
  const exampleVars = new Map();
  if (envExample) {
    envExample.split(/\r?\n/).forEach((raw, i) => {
      const envName = parseEnvExampleName(raw);
      if (envName) exampleVars.set(envName, i + 1);
    });
    for (const [name, loc] of usedVars) {
      if (!exampleVars.has(name)) {
        finding(list, { title: `Env var ${name} missing from .env.example`, detail: `Code uses ${name} at ${loc.file}:${loc.line}, but .env.example does not list it.`, suggestion: `Add ${name}= to .env.example (name only, no real value).`, file: loc.file, line: loc.line });
      }
    }
    for (const [name, line] of exampleVars) {
      if (!usedVars.has(name)) {
        finding(list, { title: `Env var ${name} in .env.example is never used`, detail: `.env.example lists ${name}, but no code reads it.`, suggestion: `Remove ${name} from .env.example, or use it in code.`, file: '.env.example', line });
      }
    }
  } else if (usedVars.size) {
    const [name, loc] = [...usedVars.entries()][0];
    finding(list, { title: 'Missing .env.example', detail: `Code uses env vars (for example ${name} at ${loc.file}:${loc.line}) but there is no .env.example.`, suggestion: 'Add .env.example listing variable names only, no real values.', file: loc.file, line: loc.line, severity: 'complex' });
  }
  if (await exists(root, '.env') && await gitTracked(root, '.env')) {
    finding(list, { title: '.env is committed in git (critical)', detail: '.env is tracked by git. Values not shown.', suggestion: 'Remove .env from git history, add .env to .gitignore, and rotate every secret in it.', file: '.env', line: 1, severity: 'extreme' });
  }

  // Repo basics.
  const isGit = await exists(root, '.git');
  if (isGit && !(await exists(root, 'LICENSE')) && !(await exists(root, 'LICENSE.md')) && !(await exists(root, 'LICENCE'))) {
    finding(list, { title: 'Missing LICENSE file', detail: 'This git repository has no LICENSE file, so reuse rights are unclear.', suggestion: 'Add a LICENSE file with the license you choose.', file: 'LICENSE', severity: 'complex' });
  }
  if (!readme) {
    finding(list, { title: 'Missing README.md', detail: 'There is no README.md to explain the project.', suggestion: 'Add README.md with setup and run commands.', file: 'README.md', severity: 'complex' });
  }
  if (isGit) {
    const ignoreLines = (gitignore || '').split(/\r?\n/).map((l) => l.trim());
    for (const entry of ['.env', 'node_modules', 'logs']) {
      if (!ignoreLines.some((l) => l === entry || l === `${entry}/` || l === `/${entry}` || l === `/${entry}/`)) {
        finding(list, { title: `.gitignore does not ignore ${entry}`, detail: `${entry} can be committed by mistake.`, suggestion: `Add "${entry === 'node_modules' || entry === 'logs' ? entry + '/' : entry}" to .gitignore.`, file: '.gitignore', line: gitignore ? ignoreLines.length : null });
      }
    }
  }
  for (const file of ['Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml']) {
    const referenced = readme && (new RegExp(`docker\\s+(build|compose)[^\\n]*${file.replace('.', '\\.')}`).test(readme)
      || new RegExp(`-f\\s+${file.replace('.', '\\.')}`).test(readme));
    if (referenced && !(await exists(root, file))) {
      finding(list, { title: `${file} mentioned in README but missing`, detail: `README.md:${lineOf(readme, file) ?? 'line not found'} mentions ${file}, but it does not exist.`, suggestion: `Add ${file}, or remove the mention from README.`, file: 'README.md', line: lineOf(readme, file), severity: 'complex' });
    }
  }
  // GitHub workflows: basic checks only.
  let workflowFiles = [];
  try {
    const dir = safeJoinInside(root, '.github/workflows');
    if (dir) workflowFiles = (await fs.readdir(dir)).filter((f) => /\.ya?ml$/.test(f));
  } catch { /* none */ }
  for (const name of workflowFiles) {
    const rel = `.github/workflows/${name}`;
    const text = await readSafe(root, rel);
    if (!text) continue;
    const tabLine = text.split(/\r?\n/).findIndex((l) => l.includes('\t'));
    if (tabLine !== -1) {
      finding(list, { title: `Workflow ${name} uses tab characters`, detail: 'YAML does not allow tabs for indentation; the workflow can fail to load.', suggestion: 'Replace tabs with spaces in this file.', file: rel, line: tabLine + 1, severity: 'complex' });
    }
    if (hasWorkflowJobs(text) && !hasRunsOn(text)) {
      finding(list, { title: `Workflow ${name} has jobs but no runs-on`, detail: 'A job without runs-on cannot start.', suggestion: 'Add runs-on (for example ubuntu-latest) to each job.', file: rel, line: lineOf(text, 'jobs:'), severity: 'complex' });
    }
  }

  const seen = new Set();
  const findings = list.filter((f) => {
    const key = `${f.title}|${f.location}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_FINDINGS);
  return { status: 'completed', findings, total: list.length, truncated: list.length > findings.length };
}
