import { scoutRepository } from './agent.js';

async function main() {
  const targetDir = process.argv[2] || '.';
  try {
    const result = await scoutRepository(targetDir);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('Error running scout:', err.message);
    process.exit(1);
  }
}

await main();
