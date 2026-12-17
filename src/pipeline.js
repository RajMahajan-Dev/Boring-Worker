import { scoutRepository } from './agent.js';
import { triageScoutResult } from './triager.js';
import { fixRepository } from './fixer.js';
import { verifyRepository } from './verifier.js';
import { generateReport } from './reporter.js';
import fs from 'node:fs/promises';
import path from 'node:path';

function isValidRepositoryPath(repoPath) {
  if (!repoPath) return false;
  const resolved = path.resolve(repoPath);
  const currentRoot = path.resolve('.');
  return resolved !== currentRoot;
}

function validateOutPath(outPath) {
  if (!outPath) return null;
  if (path.isAbsolute(outPath)) throw new Error('Absolute --out paths are not allowed.');
  const resolved = path.resolve(outPath);
  const currentRoot = path.resolve('.');
  if (!resolved.startsWith(currentRoot) || resolved === currentRoot) {
    throw new Error('--out path must resolve inside the project folder.');
  }
  if (!outPath.endsWith('.md')) {
    throw new Error('--out path must end with .md.');
  }
  return resolved;
}

export async function runPipeline(repositoryPath, options = {}) {
  const { applySafe = false, runTests = false } = options;
  const startedAt = new Date().toISOString();
  const startTime = Date.now();
  
  if (!isValidRepositoryPath(repositoryPath)) {
    throw new Error('Invalid repositoryPath: must be a valid subdirectory, not the project root.');
  }
  
  const timeline = [];
  const mode = applySafe ? 'apply-safe' : 'dry-run';
  
  // 1. Scout
  const scoutStart = new Date().toISOString();
  const scoutStartTime = Date.now();
  let scoutResult;
  try {
    scoutResult = await scoutRepository(repositoryPath);
    const scoutEndTime = Date.now();
    const scoutMissingCount = scoutResult.missing.length;
    const missingStr = scoutMissingCount === 1 ? `Found 1 missing README command: ${scoutResult.missing[0]}.` : scoutMissingCount === 0 ? 'No missing README commands found.' : `Found ${scoutMissingCount} missing README commands: ${scoutResult.missing.join(', ')}.`;
    timeline.push({
      agent: 'scout',
      status: 'completed',
      startedAt: scoutStart,
      finishedAt: new Date(scoutEndTime).toISOString(),
      durationMs: scoutEndTime - scoutStartTime,
      summary: missingStr
    });
  } catch (err) {
    const scoutEndTime = Date.now();
    timeline.push({
      agent: 'scout',
      status: 'failed',
      startedAt: scoutStart,
      finishedAt: new Date(scoutEndTime).toISOString(),
      durationMs: scoutEndTime - scoutStartTime,
      summary: `Scout failed: ${err.message}`
    });
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message);
  }
  
  // 2. Triager
  const triageStart = new Date().toISOString();
  const triageStartTime = Date.now();
  let triageResult;
  try {
    triageResult = triageScoutResult(scoutResult);
    const triageEndTime = Date.now();
    const safeFix = triageResult.summary.safeAutoFix;
    const needsHum = triageResult.summary.needsHuman;
    timeline.push({
      agent: 'triager',
      status: 'completed',
      startedAt: triageStart,
      finishedAt: new Date(triageEndTime).toISOString(),
      durationMs: triageEndTime - triageStartTime,
      summary: `${safeFix} safe auto-fix, ${needsHum} needs human.`
    });
  } catch (err) {
    const triageEndTime = Date.now();
    timeline.push({
      agent: 'triager',
      status: 'failed',
      startedAt: triageStart,
      finishedAt: new Date(triageEndTime).toISOString(),
      durationMs: triageEndTime - triageStartTime,
      summary: `Triager failed: ${err.message}`
    });
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message);
  }
  
  // 3. Fixer
  const fixStart = new Date().toISOString();
  const fixStartTime = Date.now();
  let fixResult;
  try {
    fixResult = await fixRepository(repositoryPath, applySafe);
    const fixEndTime = Date.now();
    const actionDesc = applySafe ? (fixResult.summary.applied > 0 ? 'Applied' : 'No changes applied') : 'Dry-run';
    const fixSummary = `${actionDesc} planned ${fixResult.summary.planned} changes, applied ${fixResult.summary.applied}, skipped ${fixResult.summary.skipped}.`;
    timeline.push({
      agent: 'fixer',
      status: 'completed',
      startedAt: fixStart,
      finishedAt: new Date(fixEndTime).toISOString(),
      durationMs: fixEndTime - fixStartTime,
      summary: fixSummary
    });
  } catch (err) {
    const fixEndTime = Date.now();
    timeline.push({
      agent: 'fixer',
      status: 'failed',
      startedAt: fixStart,
      finishedAt: new Date(fixEndTime).toISOString(),
      durationMs: fixEndTime - fixStartTime,
      summary: `Fixer failed: ${err.message}`
    });
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message);
  }
  
  // 4. Verifier
  const verifierStart = new Date().toISOString();
  const verifierStartTime = Date.now();
  let verifierResult;
  try {
    verifierResult = await verifyRepository(repositoryPath, runTests);
    const verifierEndTime = Date.now();
    let verifierSummary = '';
    if (verifierResult.status === 'passed') verifierSummary = 'Repository is clean and verified.';
    else if (verifierResult.status === 'blocked') verifierSummary = 'Blocked by a human decision.';
    else if (verifierResult.status === 'fix_pending') verifierSummary = 'Safe fix pending review.';
    else verifierSummary = 'Verification failed.';
    
    timeline.push({
      agent: 'verifier',
      status: verifierResult.status === 'failed' ? 'failed' : 'completed',
      startedAt: verifierStart,
      finishedAt: new Date(verifierEndTime).toISOString(),
      durationMs: verifierEndTime - verifierStartTime,
      summary: verifierSummary
    });
  } catch (err) {
    const verifierEndTime = Date.now();
    timeline.push({
      agent: 'verifier',
      status: 'failed',
      startedAt: verifierStart,
      finishedAt: new Date(verifierEndTime).toISOString(),
      durationMs: verifierEndTime - verifierStartTime,
      summary: `Verifier failed: ${err.message}`
    });
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message);
  }
  
  // 5. Reporter
  const reporterStart = new Date().toISOString();
  const reporterStartTime = Date.now();
  let reportResult;
  try {
    const precomputed = {
      scoutResult,
      triageResult,
      fixResult,
      verifierResult,
      timeline
    };
    reportResult = await generateReport(repositoryPath, false, precomputed, mode);
    const reporterEndTime = Date.now();
    timeline.push({
      agent: 'reporter',
      status: 'completed',
      startedAt: reporterStart,
      finishedAt: new Date(reporterEndTime).toISOString(),
      durationMs: reporterEndTime - reporterStartTime,
      summary: 'Report generated.'
    });
  } catch (err) {
    const reporterEndTime = Date.now();
    timeline.push({
      agent: 'reporter',
      status: 'failed',
      startedAt: reporterStart,
      finishedAt: new Date(reporterEndTime).toISOString(),
      durationMs: reporterEndTime - reporterStartTime,
      summary: `Reporter failed: ${err.message}`
    });
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message);
  }
  
  const finishedAt = new Date().toISOString();
  const durationMs = Date.now() - startTime;
  const status = verifierResult.status;
  
  let reportPath = null;
  if (options.out) {
    const resolvedOut = validateOutPath(options.out);
    await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
    await fs.writeFile(resolvedOut, reportResult.markdown, 'utf8');
    reportPath = options.out;
  }
  
  return {
    agent: 'nightshift',
    status,
    repositoryPath,
    mode,
    startedAt,
    finishedAt,
    durationMs,
    timeline,
    results: {
      scout: scoutResult,
      triager: triageResult,
      fixer: fixResult,
      verifier: verifierResult,
      reporter: reportResult
    },
    summary: {
      missingCommands: scoutResult.missing || [],
      safeAutoFix: triageResult.summary.safeAutoFix || 0,
      needsHuman: triageResult.summary.needsHuman || 0,
      plannedChanges: fixResult.summary.planned || 0,
      appliedChanges: fixResult.summary.applied || 0
    },
    reportPath,
    markdown: reportResult.markdown
  };
}

function buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, errorMsg) {
  const finishedAt = new Date().toISOString();
  const durationMs = Date.now() - startTime;
  const markdown = `# Night Shift Report\n\nRepository: ${repositoryPath}\nStatus: failed\nMode: ${mode}\nApplied changes: 0\n\n## Headline\nNight Shift could not complete verification.\n\n## Next action\nFix the reported error, then run Reporter again.\n\nError: ${errorMsg}\n\n## Safety\n- No files were edited by Reporter.\n- No missing script was invented.\n- No target-repository command was run.`;
  
  return {
    agent: 'nightshift',
    status: 'failed',
    repositoryPath,
    mode,
    startedAt,
    finishedAt,
    durationMs,
    timeline,
    results: {},
    summary: {
      missingCommands: [],
      safeAutoFix: 0,
      needsHuman: 0,
      plannedChanges: 0,
      appliedChanges: 0
    },
    reportPath: null,
    markdown,
    error: errorMsg
  };
}
