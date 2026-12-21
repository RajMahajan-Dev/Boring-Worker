import { logEvent } from './agent.js';
import { scoutRepository } from './agent.js';
import { triageScoutResult, isRiskyCommand } from './triager.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveRepositoryPath, safeJoinInside } from './safe-path.js';


function findReplacement(missingCmd, scriptKeys) {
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


function createChange(taskId, file, from, to, applied = false, content = null) {
  const lines = content ? content.split(/\r?\n/).map((l, i) => l.includes(from) ? i + 1 : null).filter(Boolean) : [];
  return { taskId, file, from, to, applied, line: lines[0] ?? null, lines };
}

export async function fixRepository(repositoryPath, apply = false, options = {}) {
  const safeRepositoryPath = resolveRepositoryPath(repositoryPath);
  if (!safeRepositoryPath) {
    const result = {
      agent: 'fixer',
      status: 'failed',
      mode: apply ? 'apply' : 'dry_run',
      repositoryPath: repositoryPath || '',
      changes: [],
      skipped: [],
      summary: { planned: 0, applied: 0, skipped: 0 },
      error: 'Invalid repositoryPath: must be a valid subdirectory, not the project root.'
    };
    try { await logEvent('FIXER_FAILED', { repositoryPath, error: result.error }); } catch {}
    return result;
  }
  
  let scoutResult;
  try {
    scoutResult = await scoutRepository(safeRepositoryPath);
  } catch (err) {
    const result = {
      agent: 'fixer',
      status: 'failed',
      mode: apply ? 'apply' : 'dry_run',
      repositoryPath,
      changes: [],
      skipped: [],
      summary: { planned: 0, applied: 0, skipped: 0 },
      error: `Scout failed: ${err.message}`
    };
    try { await logEvent('FIXER_FAILED', { repositoryPath, error: result.error }); } catch {}
    return result;
  }
  
  const triageResult = triageScoutResult(scoutResult);
  // AI Triager may only downgrade safe_auto_fix -> propose_in_pr (safer wins).
  for (const task of triageResult.tasks || []) {
    if (options.decisionOverrides?.[task.command] === 'propose_in_pr' && task.decision === 'safe_auto_fix') task.decision = 'propose_in_pr';
  }
  
  if (triageResult.status === 'failed') {
    const result = {
      agent: 'fixer',
      status: 'failed',
      mode: apply ? 'apply' : 'dry_run',
      repositoryPath,
      changes: [],
      skipped: [],
      summary: { planned: 0, applied: 0, skipped: 0 },
      error: triageResult.error
    };
    try { await logEvent('FIXER_FAILED', { repositoryPath, error: result.error }); } catch {}
    return result;
  }
  
  if (triageResult.status === 'no_action' || triageResult.tasks.length === 0) {
    const result = {
      agent: 'fixer',
      status: 'no_action',
      mode: apply ? 'apply' : 'dry_run',
      repositoryPath,
      changes: [],
      skipped: [],
      summary: { planned: 0, applied: 0, skipped: 0 }
    };
    try { await logEvent('FIXER_COMPLETED', { repositoryPath, ...result.summary }); } catch {}
    return result;
  }
  
  const changes = [];
  const skipped = [];
  let planned = 0;
  let appliedCount = 0;
  
  const readmePath = safeJoinInside(safeRepositoryPath, 'README.md');
  let readmeContent;
  try {
    readmeContent = await fs.readFile(readmePath, 'utf8');
  } catch (err) {
    const result = {
      agent: 'fixer',
      status: 'failed',
      mode: apply ? 'apply' : 'dry_run',
      repositoryPath,
      changes: [],
      skipped: [],
      summary: { planned: 0, applied: 0, skipped: 0 },
      error: 'README.md not found in repository.'
    };
    try { await logEvent('FIXER_FAILED', { repositoryPath, error: result.error }); } catch {}
    return result;
  }
  
  let newReadmeContent = readmeContent;
  
  for (const task of triageResult.tasks) {
    if (task.decision === 'safe_auto_fix' && !task.requiresHumanApproval) {
      if (isRiskyCommand(task.command)) {
        skipped.push({
          taskId: task.id,
          command: task.command,
          decision: task.decision,
          reason: `Command '${task.command}' is a risky operation. Fixer never fixes risky commands.`
        });
        continue;
      }
      
      const replacement = findReplacement(task.command, scoutResult.scriptKeys);
      if (!replacement) {
        skipped.push({
          taskId: task.id,
          command: task.command,
          decision: task.decision,
          reason: 'No clear matching script found in package.json.'
        });
        continue;
      }
      
      const fromPattern = `npm run ${task.command}`;
      const toPattern = `npm run ${replacement}`;
      
      if (!newReadmeContent.includes(fromPattern)) {
        skipped.push({
          taskId: task.id,
          command: task.command,
          decision: task.decision,
          reason: `Pattern '${fromPattern}' not found in README.md.`
        });
        continue;
      }
      
      const change = createChange(task.id, 'README.md', fromPattern, toPattern, false, newReadmeContent);
      changes.push(change);
      planned++;
      
      if (apply) {
        newReadmeContent = newReadmeContent.replaceAll(fromPattern, toPattern);
        change.applied = true;
        appliedCount++;
      }
    } else {
      skipped.push({
        taskId: task.id,
        command: task.command,
        decision: task.decision,
        reason: task.decision === 'extreme_human_approval'
          ? 'Extreme case: human approval required, so Fixer made no change.'
          : task.decision === 'propose_in_pr'
            ? 'Proposed in a pull request for maintainer review. No script invented, no approval gate.'
            : 'Task is not safe_auto_fix.'
      });
    }
  }
  
  if (apply && appliedCount > 0) {
    try {
      await fs.writeFile(readmePath, newReadmeContent, 'utf8');
    } catch (err) {
      const result = {
        agent: 'fixer',
        status: 'failed',
        mode: 'apply',
        repositoryPath,
        changes,
        skipped,
        summary: { planned, applied: 0, skipped: skipped.length },
        error: `Failed to write README.md: ${err.message}`
      };
      try { await logEvent('FIXER_FAILED', { repositoryPath, error: result.error }); } catch {}
      return result;
    }
  }
  
  const extremeSkipped = skipped.filter((t) => t.decision === 'extreme_human_approval').length;
  const proposedInPr = skipped.filter((t) => t.decision === 'propose_in_pr').length;
  const status = apply ? (planned > 0 ? 'completed' : proposedInPr > 0 ? 'pr_ready' : extremeSkipped > 0 ? 'awaiting_human' : 'no_action')
    : (extremeSkipped > 0 && planned === 0 && proposedInPr === 0 ? 'awaiting_human' : proposedInPr > 0 && planned === 0 ? 'pr_ready' : 'dry_run');
  const mode = apply ? 'apply' : 'dry_run';
  
  const result = {
    agent: 'fixer',
    status,
    mode,
    repositoryPath,
    changes,
    skipped,
    summary: { planned, applied: apply ? appliedCount : 0, skipped: skipped.length, proposedInPr, extremeHumanApproval: extremeSkipped }
  };
  
  try {
    await logEvent(status === 'awaiting_human' ? 'FIXER_AWAITING_HUMAN' : 
                   status === 'completed' ? 'FIXER_COMPLETED' : 
                   status === 'dry_run' ? 'FIXER_DRY_RUN' : 'FIXER_NO_ACTION',
      { repositoryPath, ...result.summary });
  } catch {}
  
  return result;
}

/** Fix exactly one Triager task. Used by Continuous Mode queue. */
export async function fixSingleTask(repositoryPath, task, scriptKeys, apply = false) {
  if (!task || task.decision !== 'safe_auto_fix' || task.requiresHumanApproval) {
    return { status: 'skipped', change: null, reason: 'Task is not safe_auto_fix.' };
  }
  if (isRiskyCommand(task.command)) {
    return { status: 'skipped', change: null, reason: `Command '${task.command}' is risky. Fixer never fixes risky commands.` };
  }
  const replacement = findReplacement(task.command, scriptKeys || []);
  if (!replacement) return { status: 'skipped', change: null, reason: 'No clear matching script found in package.json.' };
  const safeRepositoryPath = resolveRepositoryPath(repositoryPath);
  if (!safeRepositoryPath) return { status: 'skipped', change: null, reason: 'Invalid repositoryPath.' };
  const readmePath = safeJoinInside(safeRepositoryPath, 'README.md');
  if (!readmePath) return { status: 'skipped', change: null, reason: 'README path escapes repository.' };
  const content = await fs.readFile(readmePath, 'utf8');
  const from = `npm run ${task.command}`;
  const to = `npm run ${replacement}`;
  if (!content.includes(from)) return { status: 'skipped', change: null, reason: `Pattern '${from}' not found in README.md.` };
  const change = createChange(task.id, 'README.md', from, to, Boolean(apply), content);
  if (apply) await fs.writeFile(readmePath, content.replaceAll(from, to), 'utf8');
  return { status: apply ? 'applied' : 'planned', change, replacement, reason: null };
}
