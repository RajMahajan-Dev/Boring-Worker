import { logEvent } from './agent.js';
import { scoutRepository } from './agent.js';
import { triageScoutResult } from './triager.js';
import { fixRepository } from './fixer.js';
import { verifyRepository } from './verifier.js';
import { resolveRepositoryPath } from './safe-path.js';
import { formatScoutExtras, PR_URL_PLACEHOLDER } from './scout-extras.js';
import { formatSimpleReport, wrapDetails } from './simple-report.js';


function formatList(items) {
  return items.length > 0 ? items.join(', ') : 'none';
}

function generateHeadline(verifierStatus, triageResult, fixResult) {
  if (verifierStatus === 'passed') {
    return 'Repository is clean. All README npm commands exist.';
  }
  if (verifierStatus === 'blocked') {
    return 'Extreme case only: human approval required for a risky command.';
  }
  if (verifierStatus === 'pr_ready') {
    return 'Ready to propose in a pull request. Maintainer reviews before merging; no approval gate.';
  }
  if (verifierStatus === 'fix_pending') {
    return 'A safe README fix is ready for review.';
  }
  return 'Marigold could not complete verification.';
}

function generateNextAction(verifierStatus, triageResult, fixResult, repositoryPath) {
  if (verifierStatus === 'passed') {
    return 'No action needed.';
  }
  if (verifierStatus === 'blocked') {
    const extreme = triageResult.tasks.filter(t => t.decision === 'extreme_human_approval').map(t => t.command);
    return `Extreme case: get human approval for risky ${extreme.map(c => `\`npm run ${c}\``).join(', ')} before proposing anything.`;
  }
  if (verifierStatus === 'pr_ready') {
    const proposed = triageResult.tasks.filter(t => t.decision === 'propose_in_pr').map(t => t.command);
    return `Open a pull request proposing ${proposed.map(c => `\`npm run ${c}\``).join(', ')}; maintainer adds the real script or edits README before merging. No approval gate, no invented script.`;
  }
  if (verifierStatus === 'fix_pending') {
    const plannedChanges = fixResult.changes || [];
    if (plannedChanges.length > 0) {
      const changesText = plannedChanges.map(c => `\`${c.from} -> ${c.to}\``).join(', ');
      return `Review the planned change ${changesText}. If it is correct, apply it with: npm run fix -- ${repositoryPath} --apply`;
    }
    return 'A safe fix is pending. Review the changes and apply if correct.';
  }
  return 'Fix the reported error, then run Reporter again.';
}

function buildMarkdown(repoPath, scoutResult, triageResult, fixResult, verifierResult, mode = 'dry-run', timeline = null, scoutExtras = null, aiStatus = null) {
  const status = verifierResult.status;
  const headline = generateHeadline(status, triageResult, fixResult);
  const nextAction = generateNextAction(status, triageResult, fixResult, repoPath);
  
  const fixed = (fixResult.changes || []).map((c) => ({ ...c, applied: Boolean(c.applied) }));
  const decide = [...triageResult.tasks.filter((t) => t.decision === 'propose_in_pr'), ...(scoutExtras?.findings || [])];
  const blocked = triageResult.tasks.filter((t) => t.decision === 'extreme_human_approval');
  let md = `# Marigold Report\n\n`;
  md += formatSimpleReport({ fixed, decide, blocked, status, aiStatus, prText: PR_URL_PLACEHOLDER });
  md += '<details>\n<summary>Details: AI thoughts, logs and safety</summary>\n\n';
  md += `Repository: ${repoPath}\n`;
  md += `Status: ${status}\n`;
  md += `Mode: ${mode}\n`;
  md += `Applied changes: ${fixResult.summary.applied}\n\n`;
  md += `## Headline\n${headline}\n\n`;
  md += `## Morning report\n`;
  md += `- Pull request: ${PR_URL_PLACEHOLDER}\n`;
  const solvedChanges = (fixResult.changes || []).filter((c) => c.applied);
  md += `- Solved: ${solvedChanges.length ? solvedChanges.map((c) => `${c.from} -> ${c.to}`).join(', ') : 'none applied yet'}\n`;
  if (scoutExtras) md += `- SonarQube open issues: ${scoutExtras.counts?.sonarIssues ?? scoutExtras.sonar?.issues?.length ?? 0}; broken README links: ${scoutExtras.counts?.brokenLinks ?? scoutExtras.links?.broken?.length ?? 0} (both proposed in PR, no fix invented)\n`;
  md += `\n`;
  
  md += `## What Scout found\n`;
  md += `- README commands: ${formatList(scoutResult.readmeCommands)}\n`;
  md += `- Existing scripts: ${formatList(scoutResult.scriptKeys)}\n`;
  md += `- Missing commands: ${formatList(scoutResult.missing)}\n\n`;
  
  md += `## Triager decision\n`;
  if (triageResult.tasks && triageResult.tasks.length > 0) {
    md += `- Total tasks: ${triageResult.summary.total}\n`;
    md += `- Safe auto-fix: ${triageResult.summary.safeAutoFix}\n`;
    md += `- Propose in PR: ${triageResult.summary.proposeInPr || 0}\n- Extreme human approval: ${triageResult.summary.extremeHumanApproval || 0}\n\n`;
    for (const task of triageResult.tasks) {
      md += `- **${task.command}**: ${task.decision} (${task.priority}) - ${task.reason}\n`;
    }
  } else {
    md += `No maintenance tasks found.\n`;
  }
  md += `\n`;
  
  md += `## Fixer action\n`;
  md += `- Mode: ${mode === 'apply-safe' ? 'apply' : 'dry-run'}\n`;
  md += `- Planned changes: ${fixResult.summary.planned}\n`;
  md += `- Applied changes: ${fixResult.summary.applied}\n\n`;
  if (fixResult.changes && fixResult.changes.length > 0) {
    for (const change of fixResult.changes) {
      const tag = change.applied ? 'applied' : 'planned, not applied';
      md += `- ${change.file}: ${change.from} -> ${change.to} (${tag})\n`;
    }
  }
  if (fixResult.skipped && fixResult.skipped.length > 0) {
    for (const skipped of fixResult.skipped) {
      md += `- Skipped ${skipped.command}: ${skipped.reason}\n`;
    }
  }
  md += `- **Reporter did not edit any file.**\n\n`;
  
  md += `## Verifier result\n`;
  md += `- Status: ${verifierResult.status}\n`;
  md += `- README commands exist: ${verifierResult.checks.readmeCommandsExist ? 'yes' : 'no'}\n`;
  md += `- Safe fix pending: ${verifierResult.checks.safeFixPending ? 'yes' : 'no'}\n`;
  md += `- PR proposal pending: ${verifierResult.checks.prProposalPending ? 'yes' : 'no'}\n- Extreme human approval required: ${verifierResult.checks.humanDecisionRequired ? 'yes' : 'no'}\n`;
  md += `- Tests: ${verifierResult.checks.tests && verifierResult.checks.tests.status !== 'not_run' ? verifierResult.checks.tests.status : 'not run'}\n\n`;
  
  const displayTimeline = timeline ? [...timeline] : [];
  displayTimeline.push({ agent: 'reporter', status, summary: 'Report generated.' });
  if (displayTimeline.length > 0) {
    md += `## Agent timeline\n`;
    let i = 1;
    for (const entry of displayTimeline) {
      md += `${i}. ${entry.agent.charAt(0).toUpperCase() + entry.agent.slice(1)} - ${entry.status} - ${entry.summary}\n`;
      i++;
    }
    md += `\n`;
  }
  
  if (scoutExtras) md += formatScoutExtras(scoutExtras) + `\n`;
  md += `## Next action\n${nextAction}\n\n`;
  
  md += `## Safety\n`;
  md += `- No files were edited by Reporter.\n`;
  md += `- No missing script was invented.\n`;
  md += `- Unknown commands are proposed in a pull request; maintainer reviews before merging. Human approval is only for extreme risky commands.\n`;
  md += `- No target-repository command was run.\n`;
  md += `\n</details>\n`;
  return md;
}

export async function generateReport(repositoryPath, jsonOutput = false, precomputed = null, mode = 'dry-run') {
  const safeRepositoryPath = resolveRepositoryPath(repositoryPath);
  if (!safeRepositoryPath) {
    const errorResult = {
      agent: 'reporter',
      status: 'failed',
      repositoryPath: repositoryPath || '',
      headline: 'Marigold could not complete verification.',
      nextAction: 'Fix the reported error, then run Reporter again.',
      summary: {
        missingCommands: [],
        safeAutoFix: 0,
        needsHuman: 0,
        plannedChanges: 0,
        appliedChanges: 0
      },
      markdown: `# Marigold Report\n\nRepository: ${repositoryPath || ''}\nStatus: failed\nMode: ${mode}\nApplied changes: 0\n\n## Headline\nMarigold could not complete verification.\n\n## Next action\nFix the reported error, then run Reporter again.\n\n## Safety\n- No files were edited by Reporter.\n- No missing script was invented.\n- No target-repository command was run.`,
      error: 'Invalid repositoryPath: must be an existing directory within the project root.'
    };
    try { await logEvent('REPORTER_FAILED', { repositoryPath, error: errorResult.error }); } catch {}
    return errorResult;
  }
  
  let scoutResult, triageResult, fixResult, verifierResult;
  let timeline = precomputed?.timeline || null;
  
  if (precomputed) {
    scoutResult = precomputed.scoutResult;
    triageResult = precomputed.triageResult;
    fixResult = precomputed.fixResult;
    verifierResult = precomputed.verifierResult;
  } else {
    try {
      scoutResult = await scoutRepository(safeRepositoryPath);
    } catch (err) {
      const errorResult = {
        agent: 'reporter',
        status: 'failed',
        repositoryPath,
        headline: 'Marigold could not complete verification.',
        nextAction: 'Fix the reported error, then run Reporter again.',
        summary: { missingCommands: [], safeAutoFix: 0, needsHuman: 0, plannedChanges: 0, appliedChanges: 0 },
        markdown: `# Marigold Report\n\nRepository: ${repositoryPath}\nStatus: failed\nMode: ${mode}\nApplied changes: 0\n\n## Headline\nMarigold could not complete verification.\n\n## Next action\nFix the reported error, then run Reporter again.\n\nError: ${err.message}\n\n## Safety\n- No files were edited by Reporter.\n- No missing script was invented.\n- No target-repository command was run.`,
        error: `Scout failed: ${err.message}`
      };
      try { await logEvent('REPORTER_FAILED', { repositoryPath, error: errorResult.error }); } catch {}
      return errorResult;
    }
    
    triageResult = triageScoutResult(scoutResult);
    
    if (triageResult.status === 'failed') {
      const errorResult = {
        agent: 'reporter',
        status: 'failed',
        repositoryPath,
        headline: 'Marigold could not complete verification.',
        nextAction: 'Fix the reported error, then run Reporter again.',
        summary: { missingCommands: [], safeAutoFix: 0, needsHuman: 0, plannedChanges: 0, appliedChanges: 0 },
        markdown: `# Marigold Report\n\nRepository: ${repositoryPath}\nStatus: failed\nMode: ${mode}\nApplied changes: 0\n\n## Headline\nMarigold could not complete verification.\n\n## Next action\nFix the reported error, then run Reporter again.\n\nError: ${triageResult.error}\n\n## Safety\n- No files were edited by Reporter.\n- No missing script was invented.\n- No target-repository command was run.`,
        error: triageResult.error
      };
      try { await logEvent('REPORTER_FAILED', { repositoryPath, error: errorResult.error }); } catch {}
      return errorResult;
    }
    
    fixResult = await fixRepository(safeRepositoryPath, false);
    
    if (fixResult.status === 'failed') {
      const errorResult = {
        agent: 'reporter',
        status: 'failed',
        repositoryPath,
        headline: 'Marigold could not complete verification.',
        nextAction: 'Fix the reported error, then run Reporter again.',
        summary: { missingCommands: [], safeAutoFix: 0, needsHuman: 0, plannedChanges: 0, appliedChanges: 0 },
        markdown: `# Marigold Report\n\nRepository: ${repositoryPath}\nStatus: failed\nMode: ${mode}\nApplied changes: 0\n\n## Headline\nMarigold could not complete verification.\n\n## Next action\nFix the reported error, then run Reporter again.\n\nError: ${fixResult.error}\n\n## Safety\n- No files were edited by Reporter.\n- No missing script was invented.\n- No target-repository command was run.`,
        error: fixResult.error
      };
      try { await logEvent('REPORTER_FAILED', { repositoryPath, error: errorResult.error }); } catch {}
      return errorResult;
    }
    
    verifierResult = await verifyRepository(safeRepositoryPath, false);
    
    if (verifierResult.status === 'failed' && verifierResult.error) {
      const errorResult = {
        agent: 'reporter',
        status: 'failed',
        repositoryPath,
        headline: 'Marigold could not complete verification.',
        nextAction: 'Fix the reported error, then run Reporter again.',
        summary: { missingCommands: [], safeAutoFix: 0, needsHuman: 0, plannedChanges: 0, appliedChanges: 0 },
        markdown: `# Marigold Report\n\nRepository: ${repositoryPath}\nStatus: failed\nMode: ${mode}\nApplied changes: 0\n\n## Headline\nMarigold could not complete verification.\n\n## Next action\nFix the reported error, then run Reporter again.\n\nError: ${verifierResult.error}\n\n## Safety\n- No files were edited by Reporter.\n- No missing script was invented.\n- No target-repository command was run.`,
        error: verifierResult.error
      };
      try { await logEvent('REPORTER_FAILED', { repositoryPath, error: errorResult.error }); } catch {}
      return errorResult;
    }
  }
  
  const markdown = buildMarkdown(repositoryPath, scoutResult, triageResult, fixResult, verifierResult, mode, timeline, precomputed?.scoutExtras || null, precomputed?.aiStatus || null);
  
  const summary = {
    missingCommands: scoutResult.missing || [],
    safeAutoFix: triageResult.summary.safeAutoFix || 0,
    proposeInPr: triageResult.summary.proposeInPr || 0,
    extremeHumanApproval: triageResult.summary.extremeHumanApproval || 0,
    needsHuman: triageResult.summary.extremeHumanApproval || 0,
    plannedChanges: fixResult.summary.planned || 0,
    appliedChanges: fixResult.summary.applied || 0,
    sonarIssues: precomputed?.scoutExtras?.counts?.sonarIssues || 0,
    brokenLinks: precomputed?.scoutExtras?.counts?.brokenLinks || 0
  };
  
  const result = {
    agent: 'reporter',
    status: verifierResult.status,
    repositoryPath,
    headline: generateHeadline(verifierResult.status, triageResult, fixResult),
    nextAction: generateNextAction(verifierResult.status, triageResult, fixResult, repositoryPath),
    summary,
    markdown
  };
  
  try {
    await logEvent('REPORTER_COMPLETED', { repositoryPath, status: verifierResult.status, ...summary });
  } catch {}
  
  return result;
}
