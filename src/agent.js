import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Scout Agent Definition for Future AGI Omega integration.
 * Job: Find npm commands mentioned in README.md that do not exist in package.json scripts.
 */
export async function logEvent(action, details, logFilePath = 'logs/event.log') {
  try {
    await fs.mkdir(path.dirname(logFilePath), { recursive: true });
    const logEntry = JSON.stringify({ timestamp: new Date().toISOString(), action, details }) + '\n';
    await fs.appendFile(logFilePath, logEntry, 'utf8');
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

export async function scoutRepository(dirPath = '.') {
  const readmePath = path.join(dirPath, 'README.md');
  const pkgPath = path.join(dirPath, 'package.json');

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
    missing: Array.from(new Set(missing))
  };
}
