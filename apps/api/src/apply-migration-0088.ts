// Applies packages/db/src/migrations/0088_dealer_agency_type.sql.
//
// See apply-migration-0063.ts for why the repo migration runner is never
// pointed at prod (the _migrations table is stale there).
//
// Additive: one column on dealers (agency_type), backfilled from
// customer_type. The customer list and the Milk Leakage Incentive report
// read it, so apply it BEFORE deploying the API.
//
// USAGE (from apps/api):  npx tsx --env-file=.env src/apply-migration-0088.ts
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pgClient } from "./lib/db.js";

const here = dirname(fileURLToPath(import.meta.url));
const sqlPath = join(here, "../../../packages/db/src/migrations/0088_dealer_agency_type.sql");

async function main() {
  const body = readFileSync(sqlPath, "utf8");
  await pgClient.begin(async (_tx) => {
    const tx = _tx as unknown as typeof pgClient;
    await tx.unsafe(body);
  });
  console.log("migration 0088 applied");

  const counts = (await pgClient`
    SELECT agency_type, count(*)::int AS n
      FROM dealers
     WHERE deleted_at IS NULL
     GROUP BY agency_type
     ORDER BY agency_type
  `) as any[];
  for (const c of counts) console.log(`  ${c.agency_type.padEnd(20)} ${c.n}`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => pgClient.end());
