import { triageRepository } from './triager.js';

async function main() {
  const targetDir = process.argv[2] || '.';
  try {
    const result = await triageRepository(targetDir);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('Error running triage:', err.message);
    process.exit(1);
  }
}

await main();
