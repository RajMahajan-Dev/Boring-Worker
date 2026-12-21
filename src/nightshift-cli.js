import { runPipeline } from './pipeline.js';
import fs from 'node:fs/promises';
import path from 'node:path';

export function parseCliArgs(args) {
  let repositoryPath = null;
  let applySafe = false;
  let createPr = false;
  let runTests = false;
  let json = false;
  let out = null;
  let ai = undefined;
  
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply-safe') {
      applySafe = true;
    } else if (arg === '--create-pr') {
      createPr = true;
    } else if (arg === '--run-tests') {
      runTests = true;
    } else if (arg === '--no-ai') {
      ai = 'off';
    } else if (arg === '--ai') {
      ai = args[i + 1] || 'ollama'; i++;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--out') {
      if (i + 1 < args.length) {
        out = args[i + 1];
        i++;
      } else {
        return { error: 'Missing value for --out' };
      }
    } else if (arg.startsWith('--')) {
      return { error: `Unknown option: ${arg}` };
    } else {
      if (!repositoryPath) {
        repositoryPath = arg;
      } else {
        return { error: `Unexpected extra argument: ${arg}` };
      }
    }
  }
  
  if (!repositoryPath) {
    return { error: 'Missing required repositoryPath argument.' };
  }
  
  if (out) {
    if (path.isAbsolute(out)) {
      return { error: 'Absolute --out paths are not allowed.' };
    }
    const resolved = path.resolve(out);
    const currentRoot = path.resolve('.');
    if (!resolved.startsWith(currentRoot) || resolved === currentRoot) {
      return { error: '--out path must resolve inside the project folder.' };
    }
    if (!out.endsWith('.md')) {
      return { error: '--out path must end with .md.' };
    }
  }
  
  return { repositoryPath, applySafe, createPr, runTests, json, out, ai, error: null };
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseCliArgs(args);
  
  if (parsed.error) {
    console.error(`Error: ${parsed.error}`);
    console.error('Usage: npm run nightshift -- <repositoryPath> [--apply-safe] [--create-pr] [--run-tests] [--json] [--out <path.md>]');
    process.exit(1);
  }
  
  try {
    const result = await runPipeline(parsed.repositoryPath, {
      applySafe: parsed.applySafe,
      createPr: parsed.createPr,
      runTests: parsed.runTests,
      out: parsed.out,
      ai: parsed.ai
    });
    
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.markdown);
    }
    
    if (result.status === 'failed') {
      process.exit(1);
    }
  } catch (err) {
    console.error(`Error running nightshift pipeline: ${err.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'))) {
  await main();
}
