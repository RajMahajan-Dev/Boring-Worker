import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveRepositoryPath, safeJoinInside } from './safe-path.js';
import { queueCloudEvent } from './cloud-db.js';

/**
 * Scout Agent Definition for Future AGI Omega integration.
 * Job: Find npm commands mentioned in README.md that do not exist in package.json scripts.
 */
export async function logEvent(action, details, logFilePath = 'logs/event.log') {
  try {
    const safeLogPath = safeJoinInside(process.cwd(), logFilePath) || safeJoinInside(path.parse(path.resolve(logFilePath)).root, path.resolve(logFilePath));
    if (!safeLogPath) return;
    await fs.mkdir(path.dirname(safeLogPath), { recursive: true });
    const logEntry = JSON.stringify({ timestamp: new Date().toISOString(), action, details }) + '\n';
    await fs.appendFile(safeLogPath, logEntry, 'utf8');
    queueCloudEvent({ timestamp: new Date().toISOString(), event: action, agent: 'scout', summary: typeof details === 'string' ? details : '', details });
  } catch (err) {
    // Non-blocking log failure handling
  }
}

/**
 * Normalizes script names (e.g., "npm test" -> "test", "npm start" -> "start", "npm run dev" -> "dev").
 */
export function extractCommands(content) {
  if (!content) return [];
  // Match patterns like npm run <cmd>, npm test, npm start
  const runRegex = /npm\s+run\s+([a-zA-Z0-9\-_:]+)/g;
  const directRegex = /npm\s+(test|start|stop|restart)/g;
  
  const commands = new Set();
  let match;
  
  while ((match = runRegex.exec(content)) !== null) {
    commands.add(match[1]);
  }
  
  while ((match = directRegex.exec(content)) !== null) {
    commands.add(match[1]);
  }
  
  return Array.from(commands);
}

export function commandLineLocations(content) {
  const locations = {};
  String(content || '').split(/\r?\n/).forEach((line, i) => {
    for (const cmd of extractCommands(line)) (locations[cmd] ||= []).push(i + 1);
  });
  return locations;
}

export async function scoutRepository(dirPath = '.') {
  const repoRoot = resolveRepositoryPath(dirPath);
  if (!repoRoot) throw new Error('Invalid repositoryPath: must be an existing directory.');
  const readmePath = safeJoinInside(repoRoot, 'README.md');
  const pkgPath = safeJoinInside(repoRoot, 'package.json');
  if (!readmePath || !pkgPath) throw new Error('Invalid repositoryPath: file path escapes repository.');

  let readmeContent;
  let pkgContent;

  try {
    readmeContent = await fs.readFile(readmePath, 'utf8');
  } catch (err) {
    await logEvent('SCOUT_ERROR', { error: 'Missing README.md' });
    throw new Error('Missing README.md');
  }

  try {
    pkgContent = await fs.readFile(pkgPath, 'utf8');
  } catch (err) {
    await logEvent('SCOUT_ERROR', { error: 'Missing package.json' });
    throw new Error('Missing package.json');
  }

  let pkg;
  try {
    pkg = JSON.parse(pkgContent);
  } catch (err) {
    await logEvent('SCOUT_ERROR', { error: 'Invalid package.json' });
    throw new Error('Invalid package.json');
  }

  const scripts = pkg.scripts || {};
  const scriptKeys = Object.keys(scripts);

  const readmeCommands = extractCommands(readmeContent);
  
  // Find missing commands
  const missing = readmeCommands.filter(cmd => !scriptKeys.includes(cmd));

  await logEvent('SCOUT_RUN', { readmeCommands, scriptKeys, missing });

  return {
    readmeCommands,
    scriptKeys,
    missing: Array.from(new Set(missing)),
    commandLocations: commandLineLocations(readmeContent)
  };
}
