/**
 * Simple maintainer report: plain English, short sections, every item
 * with exact file:line location. Detailed AI thoughts/logs go below in
 * a collapsed <details> section so the top stays easy to read.
 */

export function formatLocation(item) {
  if (!item) return 'location: line not found';
  if (typeof item.location === 'string' && item.location) return item.location;
  const file = item.file || 'README.md';
  const lines = item.lines || (item.line ? [item.line] : []);
  if (lines.length) return `${file}:${lines.join(', ')}`;
  return `${file} (line not found)`;
}

function fixedLine(t) {
  const before = t.from || (t.command ? `npm run ${t.command}` : 'old text');
  const after = t.to || (t.targetScript ? `npm run ${t.targetScript}` : 'new text');
  return `- \`${before}\` -> \`${after}\` at ${formatLocation(t)}${t.applied === false ? ' (planned, not applied yet)' : ''}`;
}

function decideLine(t) {
  if (t.kind === 'broken_link') {
    return `- Broken link at ${formatLocation(t)}: ${t.detail}. What to change: update this link to a working page, or remove it. Why: the link returns ${t.title?.match(/HTTP \d+/)?.[0] || 'an error'}, so readers land on a dead page. Marigold did not guess a new link.`;
  }
  if (t.kind === 'sonar') {
    return `- SonarQube issue at ${formatLocation(t)}: ${t.detail}. What to change: fix this code issue, or mark it accepted in SonarQube. Why: SonarQube flagged it in ${t.title || 'code quality'}. Marigold did not invent a code fix.`;
  }
  if (t.kind === 'project') {
    return `- ${t.title} at ${formatLocation(t)}: ${t.detail} What to change: ${t.suggestion} Severity: ${t.severity || 'simple'}.`;
  }
  const cmd = t.command || 'unknown';
  return `- \`npm run ${cmd}\` at ${formatLocation(t)} has no matching script in package.json. What to change: add a real "${cmd}" script to package.json, or change this README line to an existing script, or remove the line. Why: readers who run it get "Missing script". No script was invented.`;
}

function blockedLine(t) {
  const cmd = t.command || t.title || 'unknown';
  return `- \`npm run ${cmd}\` at ${formatLocation(t)} is risky. What to change: a human must decide first. Why: this kind of command can change production or delete data, so Marigold never fixes or runs it.`;
}

/**
 * fixed/decide/blocked: arrays of task/finding objects (with file/line).
 * aiStatus: {ai_status, model} or string. prText: ready-made PR line.
 */
export function formatSimpleReport({ fixed = [], decide = [], blocked = [], aiStatus = null, prText = null, status = null } = {}) {
  const ai = typeof aiStatus === 'string' ? aiStatus
    : aiStatus ? `${aiStatus.ai_status || aiStatus.status || 'waiting'}${aiStatus.model ? ` (${aiStatus.model})` : ''}` : 'waiting';
  const lines = [
    '## Simple summary', '',
    ...(status ? [`Status: **${status}**`, ''] : []),
    '### What was fixed',
    ...(fixed.length ? fixed.map(fixedLine) : ['- Nothing was fixed.']), '',
    '### What maintainer must decide',
    ...(decide.length ? decide.map(decideLine) : ['- Nothing. No decision needed.']), '',
    '### Blocked (extreme, human approval only)',
    ...(blocked.length ? blocked.map(blockedLine) : ['- Nothing blocked.']), '',
    `- AI status: ${ai}`,
    ...(prText ? [`- Pull request: ${prText}`] : []),
    ''
  ];
  return lines.join('\n');
}

export function wrapDetails(title, body) {
  return `<details>\n<summary>${title}</summary>\n\n${body}\n\n</details>\n`;
}
