import { runNightShift, resumeNightShift } from './omega-workflow.js';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { resolveRepositoryPath, safeJoinInside, redactForLog } from './safe-path.js';
import { queueCloudEvent } from './cloud-db.js';
const resolveDir = (dir, fallback) => { const v = typeof dir === 'string' && dir && !dir.includes('\0') ? dir : fallback; return safeJoinInside(process.cwd(), v) || safeJoinInside(path.parse(path.resolve(v)).root, path.resolve(v)); };

/**
 * Night Shift Omega Launcher
 * Runs periodic checks with separate run IDs, timestamped JSONL logs, and morning summary
 */

export async function launchNightShift(options) {
  const {
    intervalMinutes = 15,
    durationHours = 6,
    dryRun = true
  } = options;
  const repositoryPath = resolveRepositoryPath(options.repositoryPath || '.');
  if (!repositoryPath) throw new Error('Invalid repositoryPath: must be an existing directory.');
  const logDir = resolveDir(options.logDir, 'runs');
  const checkpointDir = resolveDir(options.checkpointDir, '.omega/checkpoints');

  // Validate duration and interval
  if (intervalMinutes < 1) {
    throw new Error('intervalMinutes must be at least 1');
  }
  if (durationHours < 0.01) {
    throw new Error('durationHours must be at least 0.01');
  }

  const intervalMs = intervalMinutes * 60 * 1000;
  const endTime = Date.now() + durationHours * 60 * 60 * 1000;
  
  await fs.mkdir(logDir, { recursive: true });
  await fs.mkdir(checkpointDir, { recursive: true });

  console.log(`[LAUNCHER] Starting Night Shift Omega Launcher`);
  console.log(`[LAUNCHER] Repository: ${redactForLog(repositoryPath)}`);
  console.log(`[LAUNCHER] Interval: ${intervalMinutes} minutes`);
  console.log(`[LAUNCHER] Duration: ${durationHours} hours`);
  console.log(`[LAUNCHER] Dry-run: ${dryRun}`);
  console.log(`[LAUNCHER] End time: ${new Date(endTime).toISOString()}`);

  const runResults = [];
  let passNumber = 0;

  // Create a summary log file for this launch session
  const launchId = `launch-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const launchLogPath = safeJoinInside(logDir, `${launchId}.jsonl`);
  const summaryPath = safeJoinInside(logDir, `${launchId}-summary.json`);

  // Write launch start entry
  await writeLaunchLog(launchLogPath, {
    type: 'launch_start',
    launchId,
    repositoryPath,
    intervalMinutes,
    durationHours,
    dryRun,
    startTime: new Date().toISOString()
  });

  try {
    while (Date.now() < endTime) {
      passNumber++;
      const passStartTime = Date.now();
      const runId = `nightshift-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
      
      console.log(`\n[LAUNCHER] Pass ${passNumber} starting (runId: ${runId})`);
      
      await writeLaunchLog(launchLogPath, {
        type: 'pass_start',
        launchId,
        passNumber,
        runId,
        startTime: new Date(passStartTime).toISOString()
      });

      let runResult;
      try {
        runResult = await runNightShiftOmega({
          repositoryPath,
          runId,
          dryRun,
          logDir,
          checkpointDir
        });
        
        runResults.push({
          passNumber,
          runId,
          status: runResult.status,
          startTime: runResult.startedAt,
          endTime: runResult.finishedAt,
          durationMs: runResult.durationMs,
          summary: runResult.summary
        });

        console.log(`[LAUNCHER] Pass ${passNumber} completed: ${runResult.status} (${runResult.durationMs}ms)`);
        
        await writeLaunchLog(launchLogPath, {
          type: 'pass_complete',
          launchId,
          passNumber,
          runId,
          status: runResult.status,
          startTime: runResult.startedAt,
          endTime: runResult.finishedAt,
          durationMs: runResult.durationMs,
          summary: runResult.summary
        });
      } catch (runError) {
        console.error(`[LAUNCHER] Pass ${passNumber} failed:`, runError.message);
        
        runResults.push({
          passNumber,
          runId,
          status: 'failed',
          startTime: new Date(passStartTime).toISOString(),
          endTime: new Date().toISOString(),
          durationMs: Date.now() - passStartTime,
          error: runError.message
        });

        await writeLaunchLog(launchLogPath, {
          type: 'pass_failed',
          launchId,
          passNumber,
          runId,
          startTime: new Date(passStartTime).toISOString(),
          endTime: new Date().toISOString(),
          durationMs: Date.now() - passStartTime,
          error: runError.message
        });
      }

      // Wait for next interval unless we're done
      const elapsed = Date.now() - passStartTime;
      const waitTime = Math.max(0, intervalMs - elapsed);
      
      if (Date.now() + waitTime < endTime) {
        console.log(`[LAUNCHER] Waiting ${Math.round(waitTime / 1000)}s until next pass...`);
        await sleep(waitTime);
      }
    }

    // Generate morning summary
    const summary = generateLaunchSummary(launchId, runResults, endTime);
    await fs.writeFile(summaryPath, JSON.stringify(summary, null, 2));
    
    await writeLaunchLog(launchLogPath, {
      type: 'launch_complete',
      launchId,
      endTime: new Date().toISOString(),
      totalPasses: passNumber,
      completedPasses: runResults.filter(r => r.status === 'completed').length,
      failedPasses: runResults.filter(r => r.status === 'failed').length,
      summary
    });

    console.log(`\n[LAUNCHER] Launch completed. Summary: ${summaryPath}`);
    console.log(`[LAUNCHER] Total passes: ${passNumber}`);
    console.log(`[LAUNCHER] Completed: ${runResults.filter(r => r.status === 'completed').length}`);
    console.log(`[LAUNCHER] Failed: ${runResults.filter(r => r.status === 'failed').length}`);

    return { launchId, runResults, summary, summaryPath, logPath: launchLogPath };
  } catch (error) {
    console.error(`[LAUNCHER] Launch failed:`, error.message);
    await writeLaunchLog(launchLogPath, {
      type: 'launch_failed',
      launchId,
      endTime: new Date().toISOString(),
      error: error.message
    });
    throw error;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function generateLaunchSummary(launchId, runResults, endTime) {
  const completed = runResults.filter(r => r.status === 'completed');
  const failed = runResults.filter(r => r.status === 'failed');
  
  const totalDurationMs = completed.reduce((sum, r) => sum + (r.durationMs || 0), 0);
  const avgDurationMs = completed.length > 0 ? totalDurationMs / completed.length : 0;
  
  const allSafeAutoFix = completed.reduce((sum, r) => sum + (r.summary?.safeAutoFix || 0), 0);
  const allNeedsHuman = completed.reduce((sum, r) => sum + (r.summary?.needsHuman || 0), 0);
  const allTotal = completed.reduce((sum, r) => sum + (r.summary?.total || 0), 0);

  return {
    launchId,
    generatedAt: new Date().toISOString(),
    scheduledEndTime: new Date(endTime).toISOString(),
    totalPasses: runResults.length,
    completedPasses: completed.length,
    failedPasses: failed.length,
    passResults: runResults,
    aggregatedSummary: {
      totalMissingCommands: allTotal,
      totalSafeAutoFix: allSafeAutoFix,
      totalNeedsHuman: allNeedsHuman
    },
    timing: {
      totalDurationMs,
      avgDurationPerPassMs: Math.round(avgDurationMs),
      shortestPassMs: completed.length > 0 ? Math.min(...completed.map(r => r.durationMs)) : 0,
      longestPassMs: completed.length > 0 ? Math.max(...completed.map(r => r.durationMs)) : 0
    },
    failedPassIds: failed.map(r => r.runId)
  };
}

async function writeLaunchLog(logPath, entry) {
  await fs.appendFile(logPath, JSON.stringify(entry) + '\n');
  queueCloudEvent(entry);
}

/**
 * Run a short test launch (for verification)
 */
export async function testLaunch(options = {}) {
  return await launchNightShift({
    repositoryPath: '.',
    intervalMinutes: 1,
    durationHours: 0.02, // ~1.2 minutes
    dryRun: true,
    ...options
  });
}

export { launchNightShift as default };