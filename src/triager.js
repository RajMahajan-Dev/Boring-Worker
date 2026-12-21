import { logEvent } from './agent.js';

export const RISKY_COMMANDS = ['deploy', 'publish', 'release', 'migrate', 'seed', 'reset', 'delete', 'clean', 'drop', 'destroy', 'wipe', 'truncate', 'purge', 'force-push'];
const RISKY_PATTERNS = [/(^|[:_-])(deploy|publish|release|migrate|seed|reset|delete|drop|destroy|wipe|truncate|purge|clean)([:_-]|$)/, /(^|[:_-])prod(uction)?([:_-]|$)/];
export function isRiskyCommand(cmd) {
  const c = String(cmd || '').toLowerCase();
  return RISKY_COMMANDS.includes(c) || RISKY_PATTERNS.some((re) => re.test(c));
}

function normalizeInput(input) {
  if (!input || typeof input !== 'object') return { missing: null };
  const missing = input.missing ?? input.missingCommands;
  const scriptKeys = input.scriptKeys ?? input.packageScripts ?? [];
  return { missing, scriptKeys, commandLocations: input.commandLocations || {} };
}

function isTypoOrVariant(missingCmd, scriptKeys) {
  const singular = missingCmd.replace(/s$/, '');
  const plural = missingCmd + 's';
  
  const exactMatches = scriptKeys.filter(k => k === missingCmd);
  if (exactMatches.length === 1) return exactMatches[0];
  
  const singularMatches = scriptKeys.filter(k => k === singular);
  if (singularMatches.length === 1) return singularMatches[0];
  
  const pluralMatches = scriptKeys.filter(k => k === plural);
  if (pluralMatches.length === 1) return pluralMatches[0];
  
  return null;
}

function createTask(command, decision, priority, reason, proposedAction, requiresHumanApproval, extra = {}) {
  return {
    id: `missing-script-${command}`,
    type: 'missing_npm_script',
    command,
    decision,
    priority,
    reason,
    proposedAction,
    requiresHumanApproval,
    ...extra
  };
}

export function triageScoutResult(scoutResult) {
  const normalized = normalizeInput(scoutResult);
  const { missing, scriptKeys, commandLocations } = normalized;
  
  if (!Array.isArray(missing)) {
    return {
      agent: 'triager',
      status: 'failed',
      tasks: [],
      summary: { total: 0, safeAutoFix: 0, proposeInPr: 0, extremeHumanApproval: 0, needsHuman: 0, ignore: 0 },
      error: 'Invalid Scout result: missing must be an array.'
    };
  }
  
  if (missing.length === 0) {
    return {
      agent: 'triager',
      status: 'no_action',
      tasks: [],
      summary: { total: 0, safeAutoFix: 0, proposeInPr: 0, extremeHumanApproval: 0, needsHuman: 0, ignore: 0 }
    };
  }
  
  const uniqueMissing = [...new Set(missing)];
  
  if (uniqueMissing.length === 0) {
    return {
      agent: 'triager',
      status: 'no_action',
      tasks: [],
      summary: { total: 0, safeAutoFix: 0, proposeInPr: 0, extremeHumanApproval: 0, needsHuman: 0, ignore: 0 }
    };
  }
  
  const tasks = [];
  let safeAutoFix = 0;
  let proposeInPr = 0;
  let extremeHumanApproval = 0;
  let ignore = 0;
  
  for (const cmd of uniqueMissing) {
    const lines = commandLocations[cmd] || [];
    const loc = { file: 'README.md', line: lines[0] ?? null, lines };
    if (isRiskyCommand(cmd)) {
      tasks.push(createTask(
        cmd,
        'extreme_human_approval',
        'high',
        `Command '${cmd}' is risky or destructive. Extreme case: a human must approve before anything is proposed or run.`,
        'Extreme human approval required. Never invent, auto-fix, or run this command.',
        true,
        { extreme: true, ...loc }
      ));
      extremeHumanApproval++;
      continue;
    }
    
    const matchedScript = isTypoOrVariant(cmd, scriptKeys);
    if (matchedScript) {
      tasks.push(createTask(
        cmd,
        'safe_auto_fix',
        'medium',
        `README mentions 'npm run ${cmd}' but package.json has '${matchedScript}' which appears to be the intended command (typo or singular/plural variant).`,
        `Update README command from 'npm run ${cmd}' to 'npm run ${matchedScript}'.`,
        false,
        { ...loc }
      ));
      safeAutoFix++;
      continue;
    }
    
    tasks.push(createTask(
      cmd,
      'propose_in_pr',
      'medium',
      `README mentions 'npm run ${cmd}', but package.json has no '${cmd}' script. No approval gate: propose it in a pull request for the maintainer to review before merging.`,
      `Propose in PR: maintainer adds a real '${cmd}' script, points README to an existing script, or removes the line. No executable script is invented.`,
      false,
      { extreme: false, ...loc, suggestion: `Maintainer: add a real "${cmd}" script, or update the README line before merging.` }
    ));
    proposeInPr++;
  }
  
  return {
    agent: 'triager',
    status: 'completed',
    tasks,
    summary: { total: tasks.length, safeAutoFix, proposeInPr, extremeHumanApproval, needsHuman: extremeHumanApproval, ignore }
  };
}

export async function triageRepository(dirPath = '.') {
  const { scoutRepository } = await import('./agent.js');
  const scoutResult = await scoutRepository(dirPath);
  const triageResult = triageScoutResult(scoutResult);
  
  try {
    await logEvent(triageResult.status === 'failed' ? 'TRIAGER_FAILED' : 'TRIAGER_COMPLETED', {
      dirPath,
      missing: scoutResult.missing,
      tasksCount: triageResult.tasks.length
    });
  } catch (err) {
  }
  
  return triageResult;
}
