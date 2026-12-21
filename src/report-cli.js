import { generateReport } from './reporter.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: npm run report -- <repositoryPath> [--json]');
    process.exit(1);
  }
  
  const repositoryPath = args[0];
  const jsonOutput = args.includes('--json');
  
  try {
    const result = await generateReport(repositoryPath, jsonOutput);
    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.markdown);
    }
    if (result.status === 'failed') {
      process.exit(1);
    }
  } catch (err) {
    console.error('Error running report:', err.message);
    process.exit(1);
  }
}

await main();
