import { logEvent } from './agent.js';

const RISKY_COMMANDS = ['deploy', 'publish', 'release', 'migrate', 'seed', 'reset', 'delete', 'clean'];

function normalizeInput(input) {
  if (!input || typeof input !== 'object') return { missing: null };
  const missing = input.missing ?? input.missingCommands;
  const scriptKeys = input.scriptKeys ?? input.packageScripts ?? [];
  return { missing, scriptKeys };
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

function createTask(command, decision, priority, reason, proposedAction, requiresHumanApproval) {
  return {
    id: `missing-script-${command}`,
    type: 'missing_npm_script',
    command,
    decision,
    priority,
    reason,
    proposedAction,
    requiresHumanApproval
  };
}

export function triageScoutResult(scoutResult) {
  const normalized = normalizeInput(scoutResult);
  const { missing, scriptKeys } = normalized;
  
  if (!Array.isArray(missing)) {
    return {
      agent: 'triager',
      status: 'failed',
      tasks: [],
      summary: { total: 0, safeAutoFix: 0, needsHuman: 0, ignore: 0 },
      error: 'Invalid Scout result: missing must be an array.'
    };
  }
  
  if (missing.length === 0) {
    return {
      agent: 'triager',
      status: 'no_action',
      tasks: [],
      summary: { total: 0, safeAutoFix: 0, needsHuman: 0, ignore: 0 }
    };
  }
  
  const uniqueMissing = [...new Set(missing)];
  
  if (uniqueMissing.length === 0) {
    return {
      agent: 'triager',
      status: 'no_action',
      tasks: [],
      summary: { total: 0, safeAutoFix: 0, needsHuman: 0, ignore: 0 }
    };
  }
  
  const tasks = [];
  let safeAutoFix = 0;
  let needsHuman = 0;
  let ignore = 0;
  
  for (const cmd of uniqueMissing) {
    if (RISKY_COMMANDS.includes(cmd)) {
      tasks.push(createTask(
        cmd,
        'needs_human',
        'high',
        `Command '${cmd}' is a risky operation. It is never safe to invent or automatically run this command.`,
        'Ask a human to review and decide whether this command should be added, removed from README, or handled manually.',
        true
      ));
      needsHuman++;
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
        false
      ));
      safeAutoFix++;
      continue;
    }
    
    tasks.push(createTask(
      cmd,
      'needs_human',
      'medium',
      `README mentions 'npm run ${cmd}', but package.json has no '${cmd}' script and the intended behaviour is unknown.`,
      'Ask a human whether to add a new script, point to an existing script, or update the README.',
      true
    ));
    needsHuman++;
  }
  
  return {
    agent: 'triager',
    status: 'completed',
    tasks,
    summary: { total: tasks.length, safeAutoFix, needsHuman, ignore }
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
