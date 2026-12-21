import { fixRepository } from './fixer.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('Usage: npm run fix -- <repositoryPath> [--apply]');
    process.exit(1);
  }
  
  const repositoryPath = args[0];
  const apply = args.includes('--apply');
  
  try {
    const result = await fixRepository(repositoryPath, apply);
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'failed') {
      process.exit(1);
    }
  } catch (err) {
    console.error('Error running fix:', err.message);
    process.exit(1);
  }
}

await main();
