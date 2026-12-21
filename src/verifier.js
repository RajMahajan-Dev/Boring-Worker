import { logEvent } from './agent.js';
import { scoutRepository } from './agent.js';
import { triageScoutResult } from './triager.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveRepositoryPath, safeJoinInside } from './safe-path.js';
import { resolveNpmCli, fixedPathEnv, hiddenSpawnOptions } from './executables.js';


async function runNpmTest(repoPath) {
  const safeRepoPath = resolveRepositoryPath(repoPath);
  if (!safeRepoPath) return { status: 'not_available', exitCode: null, stdout: '', stderr: '' };
  const pkgPath = safeJoinInside(safeRepoPath, 'package.json');
  let pkg;
  try {
    const pkgContent = await fs.readFile(pkgPath, 'utf8');
    pkg = JSON.parse(pkgContent);
  } catch {
    return { status: 'not_available', exitCode: null, stdout: '', stderr: '' };
  }
  
  if (!pkg.scripts || !pkg.scripts.test) {
    return { status: 'not_available', exitCode: null, stdout: '', stderr: '' };
  }
  
  return new Promise((resolve) => {
    const npmCli = resolveNpmCli();
    if (!npmCli) return resolve({ status: 'not_available', exitCode: null, stdout: '', stderr: 'npm CLI not found beside Node; PATH lookup is not used.' });
    const child = spawn(process.execPath, [npmCli, 'test'], hiddenSpawnOptions({
      cwd: safeRepoPath,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: fixedPathEnv()
    }));
    
    let stdout = '';
    let stderr = '';
    
    child.stdout.on('data', (data) => {
      stdout += data.toString();
    });
    
    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({
        status: 'failed',
        exitCode: null,
        stdout: stdout.slice(0, 500),
        stderr: (stderr + '\nTimeout after 30s').slice(0, 500)
      });
    }, 30000);
    
    child.on('close', (code) => {
      clearTimeout(timeout);
      resolve({
        status: code === 0 ? 'passed' : 'failed',
        exitCode: code,
        stdout: stdout.slice(0, 500),
        stderr: stderr.slice(0, 500)
      });
    });
    
    child.on('error', (err) => {
      clearTimeout(timeout);
      resolve({
        status: 'failed',
        exitCode: null,
        stdout: '',
        stderr: err.message.slice(0, 500)
      });
    });
  });
}

export async function verifyRepository(repositoryPath, runTests = false, options = {}) {
  const safeRepositoryPath = resolveRepositoryPath(repositoryPath);
  if (!safeRepositoryPath) {
    const result = {
      agent: 'verifier',
      status: 'failed',
      repositoryPath: repositoryPath || '',
      checks: {
        readmeCommandsExist: false,
        safeFixPending: false,
        humanDecisionRequired: false,
        extremeHumanApprovalRequired: false,
        prProposalPending: false,
        tests: { status: 'not_run' }
      },
      missingCommands: [],
      summary: { total: 0, safeAutoFix: 0, proposeInPr: 0, extremeHumanApproval: 0, needsHuman: 0, ignore: 0 },
      error: 'Invalid repositoryPath: must be a valid subdirectory, not the project root.'
    };
    try { await logEvent('VERIFIER_FAILED', { repositoryPath, error: result.error }); } catch {}
    return result;
  }
  
  let scoutResult;
  try {
    scoutResult = await scoutRepository(safeRepositoryPath);
  } catch (err) {
    const result = {
      agent: 'verifier',
      status: 'failed',
      repositoryPath,
      checks: {
        readmeCommandsExist: false,
        safeFixPending: false,
        humanDecisionRequired: false,
        extremeHumanApprovalRequired: false,
        prProposalPending: false,
        tests: { status: 'not_run' }
      },
      missingCommands: [],
      summary: { total: 0, safeAutoFix: 0, proposeInPr: 0, extremeHumanApproval: 0, needsHuman: 0, ignore: 0 },
      error: `Scout failed: ${err.message}`
    };
    try { await logEvent('VERIFIER_FAILED', { repositoryPath, error: result.error }); } catch {}
    return result;
  }
  
  const triageResult = triageScoutResult(scoutResult);
  for (const task of triageResult.tasks || []) {
    if (options.decisionOverrides?.[task.command] === 'propose_in_pr' && task.decision === 'safe_auto_fix') {
      task.decision = 'propose_in_pr';
      triageResult.summary.safeAutoFix--;
      triageResult.summary.proposeInPr++;
    }
  }
  
  if (triageResult.status === 'failed') {
    const result = {
      agent: 'verifier',
      status: 'failed',
      repositoryPath,
      checks: {
        readmeCommandsExist: false,
        safeFixPending: false,
        humanDecisionRequired: false,
        extremeHumanApprovalRequired: false,
        prProposalPending: false,
        tests: { status: 'not_run' }
      },
      missingCommands: [],
      summary: { total: 0, safeAutoFix: 0, proposeInPr: 0, extremeHumanApproval: 0, needsHuman: 0, ignore: 0 },
      error: triageResult.error
    };
    try { await logEvent('VERIFIER_FAILED', { repositoryPath, error: result.error }); } catch {}
    return result;
  }
  
  const missingCommands = scoutResult.missing || [];
  const safeAutoFix = triageResult.summary.safeAutoFix || 0;
  const proposeInPr = triageResult.summary.proposeInPr || 0;
  const extremeHumanApproval = triageResult.summary.extremeHumanApproval || 0;
  const needsHuman = extremeHumanApproval;
  const total = triageResult.summary.total || 0;
  const ignore = triageResult.summary.ignore || 0;
  
  const readmeCommandsExist = missingCommands.length === 0;
  const safeFixPending = safeAutoFix > 0;
  const prProposalPending = proposeInPr > 0;
  const humanDecisionRequired = extremeHumanApproval > 0;
  
  let testsResult = { status: 'not_run' };
  
  if (runTests) {
    testsResult = await runNpmTest(safeRepositoryPath);
    
    if (testsResult.status === 'failed') {
      const result = {
        agent: 'verifier',
        status: 'failed',
        repositoryPath,
        checks: {
          readmeCommandsExist,
          safeFixPending,
          prProposalPending,
          humanDecisionRequired,
          extremeHumanApprovalRequired: humanDecisionRequired,
          tests: testsResult
        },
        missingCommands,
        summary: { total, safeAutoFix, proposeInPr, extremeHumanApproval, needsHuman, ignore },
        message: 'Tests failed.'
      };
      try { await logEvent('VERIFIER_FAILED', { repositoryPath, ...result.checks }); } catch {}
      return result;
    }
  }
  
  let status;
  let message;
  
  if (humanDecisionRequired) {
    status = 'blocked';
    message = `Extreme case: human approval is required for risky command(s): ${triageResult.tasks.filter(t => t.decision === 'extreme_human_approval').map(t => t.command).join(', ')}.`;
  } else if (prProposalPending) {
    status = 'pr_ready';
    message = `Ready to propose in a pull request for maintainer review: ${triageResult.tasks.filter(t => t.decision === 'propose_in_pr').map(t => t.command).join(', ')}. No human approval gate.`;
  } else if (safeFixPending) {
    status = 'fix_pending';
    message = `A safe fix is available but has not been applied yet for: ${missingCommands.join(', ')}.`;
  } else if (readmeCommandsExist) {
    status = 'passed';
    message = 'All README commands exist in package.json. No action needed.';
  } else {
    status = 'fix_pending';
    message = `Missing commands detected: ${missingCommands.join(', ')}.`;
  }
  
  const result = {
    agent: 'verifier',
    status,
    repositoryPath,
    checks: {
      readmeCommandsExist,
      safeFixPending,
      prProposalPending,
      humanDecisionRequired,
      extremeHumanApprovalRequired: humanDecisionRequired,
      tests: testsResult
    },
    missingCommands,
    summary: { total, safeAutoFix, proposeInPr, extremeHumanApproval, needsHuman, ignore },
    message
  };
  
  try {
    const eventName = status === 'passed' ? 'VERIFIER_PASSED' :
                      status === 'blocked' ? 'VERIFIER_BLOCKED' :
                      status === 'fix_pending' ? 'VERIFIER_FIX_PENDING' : status === 'pr_ready' ? 'VERIFIER_PR_READY' : 'VERIFIER_FAILED';
    await logEvent(eventName, { repositoryPath, ...result.checks });
  } catch {}
  
  return result;
}
