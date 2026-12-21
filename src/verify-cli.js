import { verifyRepository } from './verifier.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: npm run verify -- <repositoryPath> [--run-tests]');
    process.exit(1);
  }
  
  const repositoryPath = args[0];
  const runTests = args.includes('--run-tests');
  
  try {
    const result = await verifyRepository(repositoryPath, runTests);
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'failed') {
      process.exit(1);
    }
  } catch (err) {
    console.error('Error running verify:', err.message);
    process.exit(1);
  }
}

await main();
