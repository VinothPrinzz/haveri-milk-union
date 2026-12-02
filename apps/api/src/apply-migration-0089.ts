// Applies packages/db/src/migrations/0089_leakage_incentive_partial_runs.sql.
//
// See apply-migration-0063.ts for why the repo migration runner is never
// pointed at prod (the _migrations table is stale there).
//
// Drops the one-run-per-period lock on leakage incentive runs (the API now
// checks per agent) and adds runs.scope_note. Apply BEFORE deploying the API.
//
// USAGE (from apps/api):  npx tsx --env-file=.env src/apply-migration-0089.ts
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pgClient } from "./lib/db.js";

const here = dirname(fileURLToPath(import.meta.url));
const sqlPath = join(here, "../../../packages/db/src/migrations/0089_leakage_incentive_partial_runs.sql");

async function main() {
  const body = readFileSync(sqlPath, "utf8");
  await pgClient.begin(async (_tx) => {
    const tx = _tx as unknown as typeof pgClient;
    await tx.unsafe(body);
  });
  console.log("migration 0089 applied");

  const [c] = (await pgClient`
    SELECT
      EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leakage_runs_no_overlap') AS old_lock,
      EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'leakage_incentive_runs' AND column_name = 'scope_note') AS scope_note
  `) as any[];
  console.log(`  leakage_runs_no_overlap present: ${c.old_lock} (expect false)`);
  console.log(`  runs.scope_note present:         ${c.scope_note} (expect true)`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => pgClient.end());
