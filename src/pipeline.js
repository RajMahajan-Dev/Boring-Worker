import { scoutRepository } from './agent.js';
import { triageScoutResult } from './triager.js';
import { fixRepository } from './fixer.js';
import { verifyRepository } from './verifier.js';
import { generateReport } from './reporter.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { preparePrBranch, finalizePullRequest, buildPrBody } from './pull-request.js';
import { resolveRepositoryPath, safeJoinInside, resolveFileInsideRoot } from './safe-path.js';
import { createAiBrain, collectThought, collectTriagerThoughts, applyTriagerThought, recountTriage, formatAiThoughts, validSpokenSummary, aiStatusSnapshot } from './ai-brain.js';
import { runScoutExtras, PR_URL_PLACEHOLDER } from './scout-extras.js';
import { queueCloudEvent, queueCloudResult } from './cloud-db.js';


function generateRunId() {
  return crypto.randomBytes(12).toString('hex');
}

function resolveLogDir(logDir = 'logs') {
  const value = typeof logDir === 'string' && logDir && !logDir.includes('\0') ? logDir : 'logs';
  return safeJoinInside(process.cwd(), value)
    || safeJoinInside(path.parse(path.resolve(value)).root, path.resolve(value));
}
function getLogFilePath(logDir = 'logs') {
  const date = new Date().toISOString().split('T')[0];
  return safeJoinInside(resolveLogDir(logDir), `nightshift-${date}.jsonl`);
}

async function writeLogEntry(logEntry, logFilePath) {
  try {
    await fs.mkdir(path.dirname(logFilePath), { recursive: true });
    await fs.appendFile(logFilePath, JSON.stringify(logEntry) + '\n', 'utf8');
    return null;
  } catch (err) {
    return `Failed to write log: ${err.message}`;
  }
}

function createLogEntry(runId, event, agent, status, repositoryPath, mode, durationMs, summary, error = null) {
  return {
    timestamp: new Date().toISOString(),
    runId,
    event,
    agent,
    status,
    repositoryPath,
    mode,
    durationMs,
    summary,
    error
  };
}

function generateSpokenSummary(result) {
  const { status, summary, missingCommands, mode } = result;
  const missing = Array.isArray(missingCommands) ? missingCommands : [];
  const missingCount = missing.length;
  const missingText = missingCount === 1 ? `one missing command, ${missing[0]}` : 
    missingCount > 1 ? `${missingCount} missing commands` : 'no missing commands';
  
  let spoken = `Marigold finished with status ${status}. `;
  
  if (missingCount > 0) {
    spoken += `Scout found ${missingText}. `;
  } else {
    spoken += 'All commands match. ';
  }
  
  const applied = summary?.appliedChanges || 0;
  const planned = summary?.plannedChanges || 0;
  const needsHuman = summary?.extremeHumanApproval ?? summary?.needsHuman ?? 0;
  const proposeInPr = summary?.proposeInPr || 0;
  
  if (status === 'passed') {
    spoken += 'No files were changed. Everything is clean.';
  } else if (status === 'fix_pending') {
    if (applied > 0) {
      spoken += `Fixer applied ${applied} safe correction${applied > 1 ? 's' : ''}. `;
    } else {
      spoken += `Fixer planned ${planned} safe correction${planned > 1 ? 's' : ''} but did not apply it${planned > 1 ? 's' : ''}. `;
    }
    spoken += 'Review the change before applying.';
  } else if (status === 'pr_ready') {
    spoken += `Proposed in a pull request for maintainer review. No approval gate and no script was invented.`;
  } else if (status === 'blocked') {
    const extreme = missing.filter(c => result.results?.triager?.tasks?.some(t => t.command === c && t.decision === 'extreme_human_approval'));
    spoken += `Extreme case: human approval is required for risky ${extreme.join(', ') || 'command'}.`;
  } else {
    spoken += 'Run failed. Fix the error and try again.';
  }
  
  return spoken.trim();
}

function validateOutPath(outPath) {
  if (!outPath) return null;
  if (typeof outPath !== 'string' || outPath.includes('\0') || path.isAbsolute(outPath)) throw new Error('Absolute --out paths are not allowed.');
  const resolved = resolveFileInsideRoot(process.cwd(), outPath);
  if (!resolved || resolved === path.resolve('.')) {
    throw new Error('--out path must resolve inside the project folder.');
  }
  if (!outPath.endsWith('.md')) {
    throw new Error('--out path must end with .md.');
  }
  return resolved;
}

export async function runPipeline(repositoryPath, options = {}) {
  const { runTests = false, out = null, onEvent = null, logDir = 'logs', createPr = false, ghCommand = undefined } = options;
  const applySafe = createPr ? true : Boolean(options.applySafe);
  const runId = generateRunId();
  const logFilePath = getLogFilePath(logDir);
  const startedAt = new Date().toISOString();
  const startTime = Date.now();
  
  const safeRepositoryPath = resolveRepositoryPath(repositoryPath);
  if (!safeRepositoryPath) {
    throw new Error('Invalid repositoryPath: must be an existing directory.');
  }
  
  const timeline = [];
  const mode = createPr ? 'create-pr' : applySafe ? 'apply-safe' : 'dry-run';
  // AI brain: local Ollama by default (health-checked once); --no-ai /
  // MARIGOLD_AI=off disables. Unreachable Ollama -> deterministic fallback.
  const brain = options.aiBrain || createAiBrain(options);
  const aiThoughts = [];
  let decisionOverrides = {};
  const aiStatus = () => aiStatusSnapshot(brain, aiThoughts);
  let prContext = null;
  let scoutExtras = null;
  
  const emit = (eventData) => {
    if (typeof onEvent === 'function') {
      try {
        onEvent(eventData);
      } catch (e) {
        // ignore listener errors
      }
    }
  };

  const log = async (entry) => { const s = aiStatus(); Object.assign(entry, { ai_status: s.ai_status, aiStatus: s, model: entry.model ?? s.model, aiLastError: s.lastError }); const err = await writeLogEntry(entry, logFilePath); queueCloudEvent(entry); emit(entry); return err; };
  const decision = async (fromAgent, toAgent, decisionValue, summary) => {
    const entry = { ...createLogEntry(runId, 'decision', fromAgent, decisionValue, repositoryPath, mode, null, summary), decision: decisionValue, fromAgent, toAgent, message: summary };
    await log(entry);
  };

  const startEntry = createLogEntry(runId, 'run_started', null, null, repositoryPath, mode, null, 'Night Shift run started.');
  await log(startEntry);
  const onAiEvent = (agent) => async (evt) => {
    if (evt.type === 'ai_thought') {
      await log({ ...createLogEntry(runId, 'ai_thought', agent, evt.decision || 'thought', repositoryPath, mode, null, `${agent} AI thought (${evt.model}): ${evt.thought}`),
        aiThought: evt.thought, model: evt.model, decision: evt.decision, confidence: evt.confidence });
    } else if (evt.type === 'ai_waiting') {
      await log(createLogEntry(runId, 'ai_waiting', agent, 'waiting', repositoryPath, mode, null, `AI waiting for Ollama (${agent}, attempt ${evt.attempt || 'final'}): ${evt.reason}. No deterministic fallback.`));
    } else if (evt.type === 'ai_failed') {
      await log(createLogEntry(runId, 'ai_failed', agent, 'failed', repositoryPath, mode, null, `AI FAILED - task blocked, not solved (${agent}): ${evt.reason}`, evt.reason));
    } else {
      await log(createLogEntry(runId, 'ai_unavailable', agent, 'fallback', repositoryPath, mode, null, `AI unavailable, deterministic fallback: ${evt.reason}`));
    }
  };
  const think = async (agent, task, context) => collectThought(brain, aiThoughts, { agent, task, context }, onAiEvent(agent));
  const thinkTriager = async (tasks, scriptKeys) => collectTriagerThoughts(brain, aiThoughts, { tasks, scriptKeys }, onAiEvent('triager'));
  if (brain.enabled !== false && typeof brain.ensure === 'function') {
    const available = await brain.ensure(async (evt) => {
      await log(createLogEntry(runId, 'ai_waiting', null, 'waiting', repositoryPath, mode, null, `AI waiting for Ollama warmup (attempt ${evt.attempt}): ${evt.reason}`));
    });
    await log(createLogEntry(runId, available ? 'ai_available' : brain.required ? 'ai_failed' : 'ai_unavailable', null, available ? 'working' : 'failed', repositoryPath, mode, null,
      available ? `Ollama AI brain ready: ${brain.model} at ${brain.host}. Agents hand thoughts to each other.` : brain.required ? `AI FAILED - task blocked, not solved: ${brain.unavailableReason}. No deterministic fallback.` : `AI FAILED (not required this run), deterministic fallback: ${brain.unavailableReason}`));
  } else if (brain.enabled === false) {
    await log(createLogEntry(runId, 'ai_unavailable', null, 'disabled', repositoryPath, mode, null, 'AI disabled (--no-ai). Deterministic pipeline only.'));
  }
  if (createPr) {
    prContext = await preparePrBranch(safeRepositoryPath, runId);
    await log(createLogEntry(runId, 'pr_branch', 'fixer', prContext.ok ? 'prepared' : 'failed', repositoryPath, mode, null,
      prContext.ok ? `PR branch ${prContext.branch} prepared. Agents never push to main.` : `PR branch failed: ${prContext.error}`));
    if (!prContext.ok) return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, prContext.error, runId, logFilePath, { aiStatus: aiStatus(), aiThoughts });
  }
  
  // 1. Scout
  const scoutStart = new Date().toISOString();
  const scoutStartTime = Date.now();
  let scoutResult;
  await log(createLogEntry(runId, 'agent_started', 'scout', 'started', repositoryPath, mode, null, 'Scout started.'));
  try {
    scoutResult = await scoutRepository(safeRepositoryPath);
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
    await log(createLogEntry(runId, 'agent_completed', 'scout', 'completed', repositoryPath, mode, scoutEndTime - scoutStartTime, missingStr));
    await decision('scout', 'triager', 'accepted', 'Scout findings accepted by Triager.');
    scoutExtras = await runScoutExtras(safeRepositoryPath, options);
    if (scoutExtras.sonar.status === 'skipped') {
      await log(createLogEntry(runId, 'sonar_skipped', 'scout', 'skipped', repositoryPath, mode, null, scoutExtras.sonar.reason));
    } else {
      await log(createLogEntry(runId, 'sonar_issues', 'scout', scoutExtras.sonar.status, repositoryPath, mode, null,
        scoutExtras.sonar.status === 'completed' ? `SonarQube Scout found ${scoutExtras.counts.sonarIssues} open issue(s) on ${scoutExtras.sonar.projectKey}; proposed in PR, no fix invented.` : `SonarQube Scout unavailable: ${scoutExtras.sonar.reason}`));
    }
    await log(createLogEntry(runId, 'link_check', 'scout', scoutExtras.links.status, repositoryPath, mode, null,
      `README link check: ${scoutExtras.counts.linksChecked} checked, ${scoutExtras.counts.brokenLinks} broken (404/410), ${scoutExtras.links.unknown?.length || 0} unknown. Broken links proposed in PR.`));
    if (scoutResult.missing.length || scoutExtras.findings.length) {
      await think('scout', `Interpret these findings and hand your reasoning to Triager. Missing commands: ${scoutResult.missing.join(', ') || 'none'}. SonarQube issues: ${scoutExtras.counts.sonarIssues}. Broken README links: ${scoutExtras.counts.brokenLinks}. Sonar/link findings are propose_in_pr only; never invent a fix.`,
        { missing: scoutResult.missing, readmeCommands: scoutResult.readmeCommands, scriptKeys: scoutResult.scriptKeys, sonarIssues: scoutExtras.sonar.issues, brokenLinks: scoutExtras.links.broken });
    }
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
    await log(createLogEntry(runId, 'agent_failed', 'scout', 'failed', repositoryPath, mode, scoutEndTime - scoutStartTime, `Scout failed: ${err.message}`, err.message));
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message, runId, logFilePath, { aiStatus: aiStatus(), aiThoughts });
  }
  
  // 2. Triager
  const triageStart = new Date().toISOString();
  const triageStartTime = Date.now();
  let triageResult;
  await log(createLogEntry(runId, 'agent_started', 'triager', 'started', repositoryPath, mode, null, 'Triager started.'));
  try {
    triageResult = triageScoutResult(scoutResult);
    if (triageResult.tasks.length) {
      const triagerThought = await thinkTriager(triageResult.tasks, scoutResult.scriptKeys);
      decisionOverrides = applyTriagerThought(triageResult.tasks, triagerThought, { required: brain.required === true, brain, scriptKeys: scoutResult.scriptKeys });
      triageResult.summary = recountTriage(triageResult.tasks);
    }
    const triageEndTime = Date.now();
    const safeFix = triageResult.summary.safeAutoFix;
    const proposeInPr = triageResult.summary.proposeInPr || 0;
    const needsHum = triageResult.summary.extremeHumanApproval || 0;
    timeline.push({
      agent: 'triager',
      status: 'completed',
      startedAt: triageStart,
      finishedAt: new Date(triageEndTime).toISOString(),
      durationMs: triageEndTime - triageStartTime,
      summary: `${safeFix} safe auto-fix, ${proposeInPr} propose in PR, ${needsHum} extreme approval.`
    });
    await log(createLogEntry(runId, 'agent_completed', 'triager', 'completed', repositoryPath, mode, triageEndTime - triageStartTime, `${safeFix} safe auto-fix, ${proposeInPr} propose in PR, ${needsHum} extreme approval.`));
    if (safeFix > 0) await decision('triager', 'fixer', 'accepted', 'Safe auto-fix task accepted by Fixer.');
    if (proposeInPr > 0) await decision('triager', 'reporter', 'accepted', 'Unknown command proposed in PR for maintainer review. No approval gate.');
    if (needsHum > 0) await decision('triager', 'human', 'rerouted', 'Extreme risky task rerouted to Human Gate.');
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
    await log(createLogEntry(runId, 'agent_failed', 'triager', 'failed', repositoryPath, mode, triageEndTime - triageStartTime, `Triager failed: ${err.message}`, err.message));
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message, runId, logFilePath, { aiStatus: aiStatus(), aiThoughts });
  }
  
  // 3. Fixer
  const fixStart = new Date().toISOString();
  const fixStartTime = Date.now();
  let fixResult;
  await log(createLogEntry(runId, 'agent_started', 'fixer', 'started', repositoryPath, mode, null, 'Fixer started.'));
  try {
    if (triageResult.tasks.length) {
      await think('fixer', 'Propose the exact fix plan for these tasks, building on Scout and Triager thoughts. Only README typo fixes to existing scripts may be applied.',
        { tasks: triageResult.tasks.map((t) => ({ command: t.command, decision: t.decision, proposedAction: t.proposedAction })), mode });
    }
    fixResult = await fixRepository(safeRepositoryPath, applySafe, { decisionOverrides });
    const fixEndTime = Date.now();
    const actionDesc = applySafe ? (fixResult.summary.applied > 0 ? 'Applied' : 'No changes applied') : 'Dry-run';
    const fixSummary = `${actionDesc} planned ${fixResult.summary.planned} changes, applied ${fixResult.summary.applied}, skipped ${fixResult.summary.skipped}.`;
    timeline.push({
      agent: 'fixer',
      status: fixResult.status || 'completed',
      startedAt: fixStart,
      finishedAt: new Date(fixEndTime).toISOString(),
      durationMs: fixEndTime - fixStartTime,
      summary: fixSummary
    });
    await log(createLogEntry(runId, 'agent_completed', 'fixer', 'completed', repositoryPath, mode, fixEndTime - fixStartTime, fixSummary));
    const extremeSkipped = fixResult.summary.extremeHumanApproval || 0;
    await decision('fixer', 'verifier', extremeSkipped > 0 && fixResult.summary.planned === 0 ? 'rejected' : 'accepted', extremeSkipped > 0 ? 'Fixer refused extreme risky task; human approval required.' : 'Fixer result accepted by Verifier.');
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
    await log(createLogEntry(runId, 'agent_failed', 'fixer', 'failed', repositoryPath, mode, fixEndTime - fixStartTime, `Fixer failed: ${err.message}`, err.message));
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message, runId, logFilePath, { aiStatus: aiStatus(), aiThoughts });
  }
  
  // 4. Verifier
  const verifierStart = new Date().toISOString();
  const verifierStartTime = Date.now();
  let verifierResult;
  await log(createLogEntry(runId, 'agent_started', 'verifier', 'started', repositoryPath, mode, null, 'Verifier started.'));
  try {
    verifierResult = await verifyRepository(safeRepositoryPath, runTests, { decisionOverrides });
    if (triageResult.tasks.length) {
      await think('verifier', 'Review the deterministic verification result and previous thoughts. You cannot change the verified status.',
        { verifierStatus: verifierResult.status, missingCommands: verifierResult.missingCommands, checks: verifierResult.checks, fixSummary: fixResult.summary });
    }
    const verifierEndTime = Date.now();
    let verifierSummary = '';
    if (verifierResult.status === 'passed') verifierSummary = 'Repository is clean and verified.';
    else if (verifierResult.status === 'blocked') verifierSummary = 'Extreme case: human approval required.';
    else if (verifierResult.status === 'pr_ready') verifierSummary = 'PR proposal ready for maintainer review.';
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
    await log(createLogEntry(runId, 'agent_completed', 'verifier', verifierResult.status === 'failed' ? 'failed' : 'completed', repositoryPath, mode, verifierEndTime - verifierStartTime, verifierSummary));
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
    await log(createLogEntry(runId, 'agent_failed', 'verifier', 'failed', repositoryPath, mode, verifierEndTime - verifierStartTime, `Verifier failed: ${err.message}`, err.message));
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message, runId, logFilePath, { aiStatus: aiStatus(), aiThoughts });
  }
  
  // 5. Reporter
  const reporterStart = new Date().toISOString();
  const reporterStartTime = Date.now();
  let reportResult;
  await log(createLogEntry(runId, 'agent_started', 'reporter', 'started', repositoryPath, mode, null, 'Reporter started.'));
  try {
    const precomputed = {
      scoutResult,
      triageResult,
      fixResult,
      verifierResult,
      timeline,
      scoutExtras
    };
    const reporterThought = await think('reporter', 'Write the morning summary from all previous agent thoughts. summary = spoken summary, at most 45 words, truthful.',
      { status: verifierResult.status, mode, triageSummary: triageResult.summary, fixSummary: fixResult.summary, missing: scoutResult.missing, sonarIssues: scoutExtras?.counts.sonarIssues || 0, brokenLinks: scoutExtras?.counts.brokenLinks || 0 });
    precomputed.aiStatus = aiStatus();
    reportResult = await generateReport(safeRepositoryPath, false, precomputed, mode);
    reportResult.aiSummary = validSpokenSummary(reporterThought?.summary);
    const reporterEndTime = Date.now();
    timeline.push({
      agent: 'reporter',
      status: reportResult.status || 'completed',
      startedAt: reporterStart,
      finishedAt: new Date(reporterEndTime).toISOString(),
      durationMs: reporterEndTime - reporterStartTime,
      summary: 'Report generated.'
    });
    await log(createLogEntry(runId, 'agent_completed', 'reporter', 'completed', repositoryPath, mode, reporterEndTime - reporterStartTime, 'Report generated.'));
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
    await log(createLogEntry(runId, 'agent_failed', 'reporter', 'failed', repositoryPath, mode, reporterEndTime - reporterStartTime, `Reporter failed: ${err.message}`, err.message));
    return buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, err.message, runId, logFilePath, { aiStatus: aiStatus(), aiThoughts });
  }
  
  const finishedAt = new Date().toISOString();
  const durationMs = Date.now() - startTime;
  const status = verifierResult.status;
  
  let reportPath = null;
  let logError = null;
  if (options.out) {
    const resolvedOut = validateOutPath(options.out);
    await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
    await fs.writeFile(resolvedOut, reportResult.markdown, 'utf8');
    reportPath = options.out;
  }
  
  // Log run_completed
  const runCompletedEntry = createLogEntry(runId, 'run_completed', null, status, repositoryPath, mode, durationMs, `Pipeline ${status}.`);
  logError = await log(runCompletedEntry);
  
  // Generate spoken summary
  const fullResult = {
    status,
    missingCommands: scoutResult.missing || [],
    summary: {
      safeAutoFix: triageResult.summary.safeAutoFix || 0,
      proposeInPr: (triageResult.summary.proposeInPr || 0) + (scoutExtras?.findings.length || 0),
      extremeHumanApproval: triageResult.summary.extremeHumanApproval || 0,
      needsHuman: triageResult.summary.extremeHumanApproval || 0,
      plannedChanges: fixResult.summary.planned || 0,
      appliedChanges: fixResult.summary.applied || 0
    },
    mode,
    results: {
      triager: triageResult,
      fixer: fixResult
    }
  };
  const spokenSummary = reportResult.aiSummary || generateSpokenSummary(fullResult);
  
  // Update markdown with run info and spoken summary
  let finalMarkdown = reportResult.markdown;
  finalMarkdown = finalMarkdown.replace(
    `Repository: ${repositoryPath}\nStatus: ${status}\nMode: ${mode}\nApplied changes: ${fixResult.summary.applied}`,
    `Repository: ${repositoryPath}\nStatus: ${status}\nMode: ${mode}\nRun ID: ${runId}\nLog: ${logFilePath}\nApplied changes: ${fixResult.summary.applied}`
  );
  
  // Add spoken summary section before Safety
  finalMarkdown = finalMarkdown.replace(
    `## Safety`,
    `## Spoken summary\n${spokenSummary}\n\n${formatAiThoughts(aiThoughts, aiStatus())}\n## Safety`
  );
  
  let pullRequest = null;
  if (createPr && prContext?.ok) {
    const needsReportFile = (triageResult.summary.proposeInPr || 0) > 0 || (triageResult.summary.extremeHumanApproval || 0) > 0 || (scoutExtras?.findings.length || 0) > 0;
    let reportFile = null;
    const relReadme = path.relative(prContext.root, safeJoinInside(safeRepositoryPath, 'README.md'));
    const files = [...new Set([relReadme, needsReportFile ? 'nightshift-report.md' : null].filter(Boolean))];
    const prTasks = [...triageResult.tasks, ...(scoutExtras?.findings || []).map((f) => ({ ...f, decision: 'propose_in_pr' }))];
    const fixedItems = (fixResult.changes || []).map((c) => ({ ...c, applied: Boolean(c.applied) }));
    const doFinalize = async (md, prText) => {
      if (needsReportFile) {
        reportFile = 'nightshift-report.md';
        await fs.writeFile(safeJoinInside(prContext.root, reportFile), md, 'utf8');
      }
      return finalizePullRequest(prContext, {
        runId, ghCommand,
        title: `Night Shift: README maintenance (${status})`,
        body: buildPrBody({ runId, status, summary: fullResult.summary, markdown: md, tasks: prTasks, fixed: fixedItems, aiStatus: aiStatus(), prText }),
        files
      });
    };
    // First pass: truthful "not created yet", never a placeholder in PR/report.
    let mdForPr = finalMarkdown.replaceAll(PR_URL_PLACEHOLDER, `not created yet (branch ${prContext.branch})`);
    pullRequest = await doFinalize(mdForPr, `not created yet (branch ${prContext.branch})`);
    if (pullRequest.prUrl) {
      // Second pass with the real PR link in report file + PR body.
      finalMarkdown = finalMarkdown.replaceAll(PR_URL_PLACEHOLDER, pullRequest.prUrl);
      const ctx2 = await preparePrBranch(safeRepositoryPath, runId);
      if (ctx2.ok) {
        prContext = ctx2;
        const updated = await doFinalize(finalMarkdown, pullRequest.prUrl);
        if (updated.prUrl || updated.status === 'pr_updated') pullRequest = { ...updated, prUrl: updated.prUrl || pullRequest.prUrl };
      }
    } else {
      finalMarkdown = mdForPr;
    }
    await log(createLogEntry(runId, 'pull_request', 'reporter', pullRequest.status, repositoryPath, mode, null,
      pullRequest.prUrl ? `Pull request created: ${pullRequest.prUrl}` : `PR branch ${pullRequest.branch}: ${pullRequest.status}. ${pullRequest.command || pullRequest.message || ''}`));
    finalMarkdown += `\n## Pull request\n- Branch: ${pullRequest.branch}\n- Status: ${pullRequest.status}\n${pullRequest.prUrl ? `- PR: ${pullRequest.prUrl}\n` : `- PR: not created yet (branch ${pullRequest.branch})\n`}${pullRequest.command ? `- Finish with: \`${pullRequest.command}\`\n` : ''}`;
  }

  finalMarkdown = finalMarkdown.replaceAll(PR_URL_PLACEHOLDER, 'not created yet');
  const finalObject = {
    agent: 'nightshift',
    status,
    repositoryPath,
    mode,
    startedAt,
    finishedAt,
    durationMs,
    runId,
    logPath: logFilePath,
    spokenSummary,
    aiThoughts,
    aiStatus: aiStatus(),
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
      proposeInPr: (triageResult.summary.proposeInPr || 0) + (scoutExtras?.findings.length || 0),
      extremeHumanApproval: triageResult.summary.extremeHumanApproval || 0,
      needsHuman: triageResult.summary.extremeHumanApproval || 0,
      plannedChanges: fixResult.summary.planned || 0,
      appliedChanges: fixResult.summary.applied || 0,
      sonarIssues: scoutExtras?.counts.sonarIssues || 0,
      brokenLinks: scoutExtras?.counts.brokenLinks || 0,
          projectIssues: scoutExtras?.counts.projectIssues || 0,
      linksChecked: scoutExtras?.counts.linksChecked || 0
    },
    scoutExtras,
    reportPath,
    pullRequest,
    logError,
    markdown: finalMarkdown
  };
  try {
    const safeLogDir = resolveLogDir(logDir);
    await fs.mkdir(safeLogDir, { recursive: true });
    await fs.writeFile(safeJoinInside(safeLogDir, 'latest-result.json'), JSON.stringify(finalObject, null, 2), 'utf8');
  } catch { /* dashboard falls back to logs */ }
  queueCloudResult(finalObject);
  await decision('verifier', status === 'blocked' ? 'human' : 'reporter', status === 'blocked' ? 'rerouted' : 'accepted', status === 'blocked' ? 'Extreme case rerouted to Human Gate.' : 'Verifier result accepted by Reporter.');
  return finalObject;
}

function buildFailedResult(repositoryPath, mode, startedAt, startTime, timeline, errorMsg, runId, logFilePath, ai = {}) {
  const finishedAt = new Date().toISOString();
  const durationMs = Date.now() - startTime;
  const markdown = `# Marigold Report\n\nRepository: ${repositoryPath}\nStatus: failed\nMode: ${mode}\nApplied changes: 0\n\n## Headline\nMarigold could not complete verification.\n\n## Next action\nFix the reported error, then run Reporter again.\n\nError: ${errorMsg}\n\n${formatAiThoughts(ai.aiThoughts || [], ai.aiStatus)}\n## Safety\n- No files were edited by Reporter.\n- No missing script was invented.\n- No target-repository command was run.`;
  
  const fullResult = {
    status: 'failed',
    summary: {
      missingCommands: [],
      safeAutoFix: 0,
      needsHuman: 0,
      plannedChanges: 0,
      appliedChanges: 0
    },
    mode,
    results: {}
  };
  const spokenSummary = generateSpokenSummary(fullResult);
  
  // Log run_failed
  if (runId && logFilePath) {
    const runFailedEntry = createLogEntry(runId, 'run_failed', null, 'failed', repositoryPath, mode, durationMs, 'Pipeline failed.', errorMsg);
    void writeLogEntry(runFailedEntry, logFilePath);
  }
  
  return {
    agent: 'nightshift',
    status: 'failed',
    ai_status: ai.aiStatus?.ai_status || 'failed', aiStatus: ai.aiStatus || null, aiThoughts: ai.aiThoughts || [],
    repositoryPath,
    mode,
    startedAt,
    finishedAt,
    durationMs,
    runId,
    logPath: logFilePath,
    spokenSummary,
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
    logError: null,
    markdown,
    error: errorMsg
  };
}
