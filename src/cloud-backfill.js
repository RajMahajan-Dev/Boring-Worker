#!/usr/bin/env node
import { getCloudDb, backfillCloud } from './cloud-db.js';

const cloud = getCloudDb();
if (process.argv.includes('--status')) {
  console.log(JSON.stringify(await cloud.statusWithQueueFile(), null, 2));
  process.exit(cloud.config.configured ? 0 : 2);
}
const result = await backfillCloud({ cloud });
console.log(`Cloud backfill: ${result.events} events, ${result.results} run/report records queued.`);
console.log(JSON.stringify(result.status, null, 2));
if (!result.status.configured) {
  console.log('Not configured: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env (see README Cloud database), then run npm run cloud:backfill again. History is queued in logs/cloud-queue.jsonl, nothing lost.');
  process.exit(2);
}
process.exit(result.status.pending === 0 && !result.status.lastError ? 0 : 1);
