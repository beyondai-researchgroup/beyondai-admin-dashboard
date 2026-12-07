// Command line pull used when the lab server starts (before anyone can log in, the lab database has no accounts yet).
// Needs DB_MODE=local, LOCAL_DATABASE_URL (a *_lab database) and LAB_SYNC_REMOTE_URL in the environment.
import { labSyncConfig, pullResearch } from '../server/lab-sync/sync.mjs';

const researchId = Number(process.argv[2]);
const cfg = labSyncConfig();
if (!cfg || !Number.isInteger(researchId)) {
  console.error('Usage: node scripts/lab-pull.mjs <researchId>  (lab environment variables required)');
  process.exit(1);
}
try {
  const r = await pullResearch(cfg, researchId);
  console.log(`Pulled research ${r.researchId}: ${r.participants} participant(s).`);
} catch (err) {
  if (err.code === 'UNPUSHED') {
    console.log('Not pulled: there are lab results that are not in the online database yet. Push them from the lab page first.');
    process.exit(2);
  }
  console.error('Pull failed:', err.code ?? err.message);
  process.exit(1);
}
