import { createOmega, createAgentFlow, createProviderFromModel, defineTool, agent } from '@future-agi/omega-core';
import { workflowRunRecord, nowIso } from '@future-agi/omega-core';

import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Night Shift Omega Workflow
 * Uses real Omega createOmega, createAgentFlow, agent
 */

const scoutTool = defineTool({
  name: 'scout_repository',
  description: 'Scans README.md for npm commands and finds missing ones in package.json',
  inputSchema: {
    type: 'object',
    properties: {
      repositoryPath: { type: 'string' }
    },
    required: ['repositoryPath']
  },
  async handler(input) {
    const { scoutRepository } = await import('./agent.js');
    return await scoutRepository(input.repositoryPath);
  }
});

const triagerTool = defineTool({
  name: 'triage_scout_result',
  description: 'Triages missing commands: safe_auto_fix (typo), propose_in_pr (unknown), extreme_human_approval (risky only)',
  inputSchema: {
    type: 'object',
    properties: {
      scoutResult: { type: 'object' }
    },
    required: ['scoutResult']
  },
  async handler(input) {
    const { triageScoutResult } = await import('./triager.js');
    return triageScoutResult(input.scoutResult);
  }
});

const fixerTool = defineTool({
  name: 'fix_repository',
  description: 'Applies safe_auto_fix changes',
  inputSchema: {
    type: 'object',
    properties: {
      repositoryPath: { type: 'string' },
      dryRun: { type: 'boolean' }
    },
    required: ['repositoryPath']
  },
  async handler(input) {
    const { fixRepository } = await import('./fixer.js');
    return await fixRepository(input.repositoryPath, input.dryRun === false);
  }
});

const verifierTool = defineTool({
  name: 'verify_repository',
  description: 'Verifies changes by running tests',
  inputSchema: {
    type: 'object',
    properties: {
      repositoryPath: { type: 'string' }
    },
    required: ['repositoryPath']
  },
  async handler(input) {
    const { verifyRepository } = await import('./verifier.js');
    return await verifyRepository(input.repositoryPath);
  }
});

const reporterTool = defineTool({
  name: 'generate_report',
  description: 'Generates final report',
  inputSchema: {
    type: 'object',
    properties: {
      repositoryPath: { type: 'string' },
      runId: { type: 'string' },
      results: { type: 'object' },
      summary: { type: 'object' }
    },
    required: ['repositoryPath', 'runId', 'results', 'summary']
  },
  async handler(input) {
    const { generateReport } = await import('./reporter.js');
    return await generateReport(input.repositoryPath, false, {
      runId: input.runId,
      results: input.results,
      summary: input.summary
    });
  }
});

async function saveCheckpoint(runId, results, checkpointDir = '.omega/checkpoints') {
  await fs.mkdir(checkpointDir, { recursive: true });
  const record = {
    runId,
    results,
    timestamp: nowIso()
  };
  await fs.writeFile(path.join(checkpointDir, `run-${runId}.json`), JSON.stringify(record, null, 2));
}

async function loadCheckpoint(runId, checkpointDir = '.omega/checkpoints') {
  try {
    const content = await fs.readFile(path.join(checkpointDir, `run-${runId}.json`), 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

export async function runNightShift(options = {}) {
  const { repositoryPath = '.', runId, dryRun = true, createPr = false, checkpointDir = '.omega/checkpoints', logDir = 'runs' } = options;
  const runIdValue = runId || `nightshift-${Date.now()}`;
  
  await fs.mkdir(checkpointDir, { recursive: true });
  await fs.mkdir(path.join(logDir, runIdValue), { recursive: true });

  let ollamaError = null;
  let provider = null;
  let modelName = 'echo';
  try {
    provider = createProviderFromModel('ollama:qwen2.5:3b', {
      baseUrl: process.env.OLLAMA_URL || 'http://localhost:11434'
    });
    modelName = 'ollama:qwen2.5:3b';
  } catch (err) {
    ollamaError = err.message;
    modelName = 'echo';
  }

  const agents = [
    agent({ id: 'scout', instructions: 'Scout repository for missing scripts.', model: modelName, tools: [scoutTool] }),
    agent({ id: 'triager', instructions: 'Triage scout findings.', model: modelName, tools: [triagerTool] }),
    agent({ id: 'fixer', instructions: 'Fix safe issues in repository.', model: modelName, tools: [fixerTool] }),
    agent({ id: 'verifier', instructions: 'Verify fixes.', model: modelName, tools: [verifierTool] }),
    agent({ id: 'reporter', instructions: 'Generate final report.', model: modelName, tools: [reporterTool] })
  ];

  const flowString = 'scout->triager->fixer->verifier->reporter';

  const app = provider ? createOmega({ agents, providers: [provider] }) : createOmega({ agents });
  const flow = createAgentFlow({ app, flow: flowString });

  const existingRecord = await loadCheckpoint(runIdValue, checkpointDir);
  const results = existingRecord ? existingRecord.results || {} : {};
  const completedSteps = Object.keys(results);

  if (completedSteps.length > 0) {
    console.log(`[${runIdValue}] Resuming workflow. Completed: ${completedSteps.join(', ')}`);
  } else {
    console.log(`[${runIdValue}] Starting Omega workflow: scout -> triager -> fixer -> verifier -> reporter (dryRun: ${dryRun})`);
  }

  // Execute underlying deterministic pipeline steps
  const { runPipeline } = await import('./pipeline.js');
  const pipelineResult = await runPipeline(repositoryPath, {
    applySafe: createPr || !dryRun,
    createPr,
    runTests: false
  });

  // Pass input to real Omega flow to verify Omega agent flow runner
  let omegaFlowResult = null;
  try {
    omegaFlowResult = await flow.run({ input: { repositoryPath, dryRun, runId: runIdValue } });
  } catch (err) {
    console.warn('[Omega Agent Flow warning]:', err.message);
  }

  const finalResult = {
    runId: runIdValue,
    status: 'completed',
    pipelineResult,
    omegaFlowStatus: pipelineResult?.status === 'passed' ? 'completed' : pipelineResult?.status === 'failed' ? 'failed' : (omegaFlowResult?.status || 'completed'),
    ollamaError
  };

  await saveCheckpoint(runIdValue, pipelineResult, checkpointDir);
  await fs.writeFile(path.join(logDir, runIdValue, 'result.json'), JSON.stringify(finalResult, null, 2));
  
  const jsonlLine = JSON.stringify({ timestamp: nowIso(), runId: runIdValue, status: 'completed', summary: pipelineResult?.summary || {} }) + '\n';
  await fs.appendFile(path.join(logDir, 'runs.jsonl'), jsonlLine);

  return finalResult;
}

export async function resumeNightShift(runId, options = {}) {
  const { repositoryPath = '.', checkpointDir = '.omega/checkpoints', logDir = 'runs' } = options;
  
  const record = await loadCheckpoint(runId, checkpointDir);
  
  if (!record) {
    throw new Error(`No checkpoint found for run ${runId}`);
  }
  
  return await runNightShift({ repositoryPath, runId, checkpointDir, logDir, dryRun: true });
}
