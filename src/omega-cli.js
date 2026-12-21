import { runNightShift, resumeNightShift } from './omega-workflow.js';
import { runContinuous, resumeContinuous } from './continuous.js';
import path from 'node:path';
import fs from 'node:fs/promises';

function aiOptions(args) {
  const aiIdx = args.indexOf('--ai');
  const syncIdx = args.indexOf('--sync-minutes');
  const baseIdx = args.indexOf('--base-branch');
  return {
    ai: args.includes('--no-ai') ? 'off' : aiIdx !== -1 ? (args[aiIdx + 1] || 'ollama') : undefined,
    sync: args.includes('--no-sync') ? false : undefined,
    syncMinutes: syncIdx !== -1 ? Number(args[syncIdx + 1]) : undefined,
    baseBranch: baseIdx !== -1 ? args[baseIdx + 1] : undefined
  };
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  const targetPath = args[1] || '.';

  if (!command || (command !== 'run' && command !== 'resume' && command !== 'launch' && command !== 'continuous')) {
    console.error('Usage: node src/omega-cli.js <run|resume|launch|continuous> [repositoryPath] [options]\nContinuous: node src/omega-cli.js continuous <repositoryPath> --hours 6 --create-pr');
    process.exit(1);
  }

  if (command === 'run') {
    const createPr = args.includes('--create-pr');
    const dryRun = !createPr && !args.includes('--apply');
    const runId = args.includes('--run-id') ? args[args.indexOf('--run-id') + 1] : undefined;
    
    console.log(`[Omega CLI] Starting run on ${targetPath} (dryRun: ${dryRun})`);
    try {
      const result = await runNightShift({ repositoryPath: targetPath, dryRun, runId, createPr, ...aiOptions(args) });
      console.log('[Omega CLI] Run completed successfully:', JSON.stringify(result, null, 2));
    } catch (err) {
      console.error('[Omega CLI] Run failed:', err.message);
      process.exit(1);
    }
  } else if (command === 'resume') {
    const runId = args[1];
    const repositoryPath = args[2] || '.';
    if (!runId) {
      console.error('Usage: node src/omega-cli.js resume <runId> [repositoryPath]');
      process.exit(1);
    }
    console.log(`[Omega CLI] Resuming run ${runId} on ${repositoryPath}`);
    try {
      const applySafe = args.includes('--apply-safe') ? true : undefined;
      const createPr = args.includes('--create-pr') ? true : undefined;
      let result;
      try {
        result = await resumeContinuous(runId, { repositoryPath, applySafe, createPr, ...aiOptions(args) });
      } catch (err) {
        if (!/No continuous checkpoint/.test(err.message)) throw err;
        result = await resumeNightShift(runId, { repositoryPath });
      }
      console.log('[Omega CLI] Resume completed successfully:', JSON.stringify(result, null, 2));
    } catch (err) {
      console.error('[Omega CLI] Resume failed:', err.message);
      process.exit(1);
    }
  } else if (command === 'continuous') {
    const createPr = args.includes('--create-pr');
    const applySafe = createPr || args.includes('--apply-safe');
    const hours = args.includes('--hours') ? Number(args[args.indexOf('--hours') + 1]) : 6;
    const seconds = args.includes('--seconds') ? Number(args[args.indexOf('--seconds') + 1]) : null;
    const runId = args.includes('--run-id') ? args[args.indexOf('--run-id') + 1] : undefined;
    if (!Number.isFinite(hours) || hours < 0 || (seconds !== null && (!Number.isFinite(seconds) || seconds < 0))) {
      console.error('Invalid duration. Example: node src/omega-cli.js continuous . --hours 6 --apply-safe');
      process.exit(1);
    }
    console.log(`[Continuous] Solving tasks one by one on ${targetPath} (${createPr ? 'create-pr' : applySafe ? 'apply-safe' : 'dry-run'}), then watching. No 15-minute wait.`);
    try {
      const result = await runContinuous({ repositoryPath: targetPath, applySafe, createPr, runId, durationMs: seconds !== null ? seconds * 1000 : hours * 3600 * 1000, ...aiOptions(args) });
      console.log('[Continuous] Final result:', JSON.stringify({ runId: result.runId, status: result.status, counts: result.counts, aiStatus: result.aiStatus, aiThoughts: (result.aiThoughts || []).map((t) => `${t.agent}: ${t.thought}`), spokenSummary: result.spokenSummary, pullRequest: result.pullRequest || null, logPath: result.logPath, checkpointPath: result.checkpointPath }, null, 2));
      if (result.status === 'failed') process.exit(1);
    } catch (err) {
      console.error('[Continuous] Failed:', err.message);
      process.exit(1);
    }
  } else if (command === 'launch') {
    // Launcher mode: checks repository periodically
    const intervalMinutes = Number(args.includes('--interval') ? args[args.indexOf('--interval') + 1] : 15);
    const durationHours = Number(args.includes('--duration') ? args[args.indexOf('--duration') + 1] : 6);
    
    console.log(`[Omega Launcher] Starting scheduled runs on ${targetPath}. Interval: ${intervalMinutes}m, Duration: ${durationHours}h`);
    
    const startTime = Date.now();
    const endTime = startTime + durationHours * 3600 * 1000;
    const passes = [];
    let passCount = 0;

    while (Date.now() < endTime) {
      passCount++;
      const runId = `launch-${Date.now()}`;
      console.log(`\n[Omega Launcher] Pass #${passCount} (Run ID: ${runId}) starting at ${new Date().toISOString()}`);
      
      try {
        const result = await runNightShift({ repositoryPath: targetPath, dryRun: true, runId });
        passes.push({ runId, status: 'completed', timestamp: new Date().toISOString() });
      } catch (err) {
        console.error(`[Omega Launcher] Pass #${passCount} failed:`, err.message);
        passes.push({ runId, status: 'failed', error: err.message, timestamp: new Date().toISOString() });
      }

      if (Date.now() >= endTime) break;

      console.log(`[Omega Launcher] Waiting ${intervalMinutes} minutes for next pass...`);
      await new Promise(resolve => setTimeout(resolve, intervalMinutes * 60 * 1000));
    }

    const morningSummary = {
      startTime: new Date(startTime).toISOString(),
      endTime: new Date().toISOString(),
      completedPasses: passes.filter(p => p.status === 'completed').length,
      failedPassIds: passes.filter(p => p.status === 'failed').map(p => p.runId),
      passes
    };

    console.log('\n=== MORNING SUMMARY ===');
    console.log(JSON.stringify(morningSummary, null, 2));
    await fs.mkdir('runs', { recursive: true });
    await fs.writeFile('runs/morning-summary.json', JSON.stringify(morningSummary, null, 2));
  }
}

await main();
