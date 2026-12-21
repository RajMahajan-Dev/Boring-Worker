import fs from 'node:fs/promises';
import { resolveRepositoryPath, safeJoinInside } from './safe-path.js';
import { runProjectChecks } from './project-checks.js';

/**
 * Scout extras: SonarQube open issues + README broken-link check.
 * Both are read-only and never fail the pipeline. Findings are always
 * propose_in_pr (maintainer reviews in the PR) — Marigold never invents
 * a code fix for a Sonar issue and never edits a link it cannot verify.
 */

export const DEFAULT_SONAR_PROJECT_KEY = 'RajMahajan-Dev_Boring-Worker';
export const PR_URL_PLACEHOLDER = '{{PR_URL}}';

/** Local/private URLs are never broken-link findings: a dashboard URL in
 * the README (127.0.0.1:4173) 404s when the server is off, that is normal. */
export function isLocalUrl(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return false; }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1' || host === '0.0.0.0') return true;
  if (/^(127|10)\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  const m = host.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (/^(fc|fd|fe8|fe9|fea|feb)/.test(host) && host.includes(':')) return true;
  return false;
}

export function linkLineLocations(content) {
  const locations = {};
  String(content || '').split(/\r?\n/).forEach((line, i) => {
    for (const url of extractLinks(line, 50)) (locations[url] ||= []).push(i + 1);
  });
  return locations;
}

function withTimeout(fetchFn, url, init, timeoutMs) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  return Promise.resolve()
    .then(() => fetchFn(url, { ...init, signal: controller?.signal }))
    .finally(() => { if (timer) clearTimeout(timer); });
}

/** Extract unique http(s) links from markdown, trailing punctuation stripped. */
export function extractLinks(content, maxLinks = 20) {
  if (!content) return [];
  const found = new Set();
  for (const token of String(content).split(/[\s<>"'`]+/)) {
    if (found.size >= maxLinks) break;
    const start = token.indexOf('http');
    if (start === -1) continue;
    let url = token.slice(start);
    if (!url.startsWith('http://') && !url.startsWith('https://')) continue;
    while (url && '.,;:!?)]}'.includes(url[url.length - 1])) url = url.slice(0, -1);
    try { new URL(url); found.add(url); } catch { /* not a real URL */ }
  }
  return [...found];
}

/**
 * Check README links. Broken = HTTP 404/410 only. Network errors,
 * timeouts and other statuses (403 bot walls etc.) are 'unknown',
 * never reported as broken.
 */
export async function checkBrokenLinks(repositoryPath, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxLinks = options.maxLinks ?? 20;
  const root = resolveRepositoryPath(repositoryPath);
  if (!root) return { status: 'unavailable', reason: 'Invalid repositoryPath.', checked: 0, links: [], broken: [], unknown: [], skippedLocal: [] };
  let readme = '';
  try { readme = await fs.readFile(safeJoinInside(root, 'README.md'), 'utf8'); }
  catch { return { status: 'unavailable', reason: 'Missing README.md.', checked: 0, links: [], broken: [], unknown: [], skippedLocal: [] }; }
  const urls = extractLinks(readme, maxLinks);
  const lineMap = linkLineLocations(readme);
  const links = await Promise.all(urls.map(async (url) => {
    const lines = lineMap[url] || [];
    if (isLocalUrl(url)) return { url, status: null, state: 'skipped-local', file: 'README.md', line: lines[0] ?? null, lines, reason: 'local/private URL, not checked' };
    let entry = { url, status: null, state: 'unknown' };
    try {
      let res = await withTimeout(fetchFn, url, { method: 'HEAD', redirect: 'follow' }, timeoutMs);
      if (res.status === 405 || res.status === 501) {
        res = await withTimeout(fetchFn, url, { method: 'GET', redirect: 'follow' }, timeoutMs);
      }
      entry = { url, file: 'README.md', line: lines[0] ?? null, lines, status: res.status, state: (res.status === 404 || res.status === 410) ? 'broken' : res.status < 400 ? 'ok' : 'unknown' };
    } catch (err) {
      entry = { url, file: 'README.md', line: lines[0] ?? null, lines, status: null, state: 'unknown', error: err?.name === 'AbortError' ? 'timeout' : 'network error' };
    }
    return entry;
  }));
  const skippedLocal = links.filter((l) => l.state === 'skipped-local');
  return {
    status: 'completed',
    checked: links.length - skippedLocal.length,
    links,
    broken: links.filter((l) => l.state === 'broken'),
    unknown: links.filter((l) => l.state === 'unknown'),
    skippedLocal
  };
}

/**
 * SonarQube Cloud open issues. Optional: without SONAR_TOKEN it is
 * skipped (logged sonar_skipped by callers) and never fails the run.
 * SONAR_PROJECT_KEY defaults to this repo's project.
 */
export async function fetchSonarIssues(options = {}) {
  if (!options.env && typeof process.loadEnvFile === 'function') {
    try { process.loadEnvFile(options.envFile || '.env'); } catch { /* no .env: sonar_skipped, run continues */ }
  }
  const env = options.env || process.env;
  const token = options.sonarToken || env.SONAR_TOKEN || '';
  const projectKey = options.sonarProjectKey || env.SONAR_PROJECT_KEY || DEFAULT_SONAR_PROJECT_KEY;
  if (!token) {
    return { status: 'skipped', reason: 'SONAR_TOKEN not set; SonarQube Scout skipped.', projectKey, issues: [] };
  }
  const fetchFn = options.fetchFn || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10000;
  let host = String(options.sonarHost || env.SONAR_HOST_URL || 'https://sonarcloud.io');
  while (host.endsWith('/')) host = host.slice(0, -1);
  const url = `${host}/api/issues/search?componentKeys=${encodeURIComponent(projectKey)}&resolved=false&ps=20`;
  try {
    const auth = Buffer.from(`${token}:`).toString('base64');
    const res = await withTimeout(fetchFn, url, { headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' } }, timeoutMs);
    if (!res.ok) return { status: 'unavailable', reason: `SonarQube API returned HTTP ${res.status}.`, projectKey, issues: [] };
    const data = await res.json();
    const issues = (Array.isArray(data?.issues) ? data.issues : []).map((i) => ({
      key: i.key || null,
      rule: i.rule || 'unknown rule',
      severity: i.severity || 'UNKNOWN',
      type: i.type || null,
      message: String(i.message || '').slice(0, 300),
      component: i.component || projectKey,
      line: i.line ?? null
    }));
    return { status: 'completed', projectKey, total: data?.total ?? issues.length, issues };
  } catch (err) {
    return { status: 'unavailable', reason: `SonarQube API unreachable: ${err?.name === 'AbortError' ? 'timeout' : err.message}`, projectKey, issues: [] };
  }
}

/** Findings as propose_in_pr tasks. No auto-fix is invented for either kind. */
export function extrasFindings(extras) {
  const findings = [];
  for (const issue of extras?.sonar?.issues || []) {
    findings.push({
      kind: 'sonar', decision: 'propose_in_pr',
      title: `SonarQube ${issue.severity} ${issue.rule}`,
      detail: `${issue.message}${issue.line ? ` (${issue.component}:${issue.line})` : ` (${issue.component})`}`,
      file: issue.component, line: issue.line ?? null, lines: issue.line ? [issue.line] : [],
      location: issue.line ? `${issue.component}:${issue.line}` : `${issue.component} (line not found)`,
      suggestion: 'Maintainer: review this SonarQube issue and fix it in code, or mark it accepted in SonarQube. Marigold does not invent code fixes.'
    });
  }
  for (const f of extras?.project?.findings || []) findings.push(f);
  for (const link of extras?.links?.broken || []) {
    findings.push({
      kind: 'broken_link', decision: 'propose_in_pr',
      title: `Broken README link (HTTP ${link.status})`,
      detail: link.url,
      file: 'README.md', line: link.line ?? null, lines: link.lines || [],
      suggestion: 'Maintainer: update or remove this README link. Marigold does not guess the replacement URL.'
    });
  }
  return findings;
}

/**
 * Run both checks. options.scoutExtras === false or
 * MARIGOLD_SCOUT_EXTRAS=off disables; a precomputed object/function in
 * options.scoutExtras is used as-is (tests, dashboard).
 */
export async function runScoutExtras(repositoryPath, options = {}) {
  const env = options.env || process.env;
  if (options.scoutExtras === false || env.MARIGOLD_SCOUT_EXTRAS === 'off') {
    return { status: 'disabled', sonar: { status: 'skipped', reason: 'Scout extras disabled.', issues: [] },
      links: { status: 'skipped', checked: 0, links: [], broken: [], unknown: [], skippedLocal: [] }, project: { status: 'skipped', findings: [] }, findings: [], counts: { sonarIssues: 0, brokenLinks: 0, linksChecked: 0, linksSkippedLocal: 0, projectIssues: 0 } };
  }
  if (options.scoutExtras && typeof options.scoutExtras === 'object') {
    const extras = options.scoutExtras;
    extras.findings ||= extrasFindings(extras);
    extras.counts ||= { sonarIssues: extras.sonar?.issues?.length || 0, brokenLinks: extras.links?.broken?.length || 0, linksChecked: extras.links?.checked || 0, linksSkippedLocal: extras.links?.skippedLocal?.length || 0, projectIssues: extras.project?.findings?.length || 0 };
    return extras;
  }
  const [sonar, links, project] = await Promise.all([
    fetchSonarIssues(options).catch((err) => ({ status: 'unavailable', reason: err.message, issues: [] })),
    checkBrokenLinks(repositoryPath, options).catch((err) => ({ status: 'unavailable', reason: err.message, checked: 0, links: [], broken: [], unknown: [], skippedLocal: [] })),
    (options.projectChecks === false ? Promise.resolve({ status: 'skipped', findings: [] }) : runProjectChecks(repositoryPath, options))
      .catch((err) => ({ status: 'unavailable', reason: err.message, findings: [] }))
  ]);
  const extras = { status: 'completed', sonar, links, project };
  extras.findings = extrasFindings(extras);
  extras.counts = { sonarIssues: sonar.issues.length, brokenLinks: links.broken.length, linksChecked: links.checked, linksSkippedLocal: links.skippedLocal?.length || 0, projectIssues: project.findings.length };
  return extras;
}

/** Markdown sections for the morning report. */
export function formatScoutExtras(extras) {
  if (!extras) return '';
  const lines = ['## SonarQube findings'];
  if (extras.sonar?.status === 'skipped') lines.push(`- Skipped: ${extras.sonar.reason} Set SONAR_TOKEN to enable.`);
  else if (extras.sonar?.status === 'unavailable') lines.push(`- Unavailable: ${extras.sonar.reason}`);
  else if (extras.sonar?.issues?.length) {
    for (const i of extras.sonar.issues) lines.push(`- **${i.severity} ${i.rule}**: ${i.message}${i.line ? ` (${i.component}:${i.line})` : ''} — proposed in PR, no fix invented.`);
  } else lines.push('- No open SonarQube issues found.');
  lines.push('', '## README link check');
  if (extras.links?.status === 'skipped') lines.push('- Skipped.');
  else {
    lines.push(`- Checked ${extras.links?.checked || 0} public link(s); broken: ${extras.links?.broken?.length || 0}; unknown (network/bot wall, not counted broken): ${extras.links?.unknown?.length || 0}; skipped-local (localhost/private, not checked): ${extras.links?.skippedLocal?.length || 0}.`);
    for (const l of extras.links?.broken || []) lines.push(`- Broken (HTTP ${l.status}) at README.md:${l.line ?? 'line not found'}: ${l.url} — update or remove this link.`);
    for (const l of extras.links?.skippedLocal || []) lines.push(`- Skipped-local at README.md:${l.line ?? 'line not found'}: ${l.url} (local/private URL, not a broken link).`);
  }
  lines.push('', '## Project checks (dependencies, env, repo files)');
  if (extras.project?.status === 'skipped') lines.push('- Skipped.');
  else if (extras.project?.status === 'unavailable') lines.push(`- Unavailable: ${extras.project.reason}`);
  else if (extras.project?.findings?.length) {
    for (const f of extras.project.findings) lines.push(`- **${f.title}** at ${f.location} (severity: ${f.severity}): ${f.detail} What to change: ${f.suggestion}`);
  } else lines.push('- No project issues found (dependencies, requirements, env, repo files).');
  lines.push('');
  return lines.join('\n');
}
