// Applies packages/db/src/migrations/0090_dealer_push_token.sql.
//
// See apply-migration-0063.ts for why the repo migration runner is never
// pointed at prod (the _migrations table is stale there).
//
// Adds dealers.expo_push_token (the app's push registration). Apply BEFORE
// deploying the API.
//
// USAGE (from apps/api):  npx tsx --env-file=.env src/apply-migration-0090.ts
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pgClient } from "./lib/db.js";

const here = dirname(fileURLToPath(import.meta.url));
const sqlPath = join(here, "../../../packages/db/src/migrations/0090_dealer_push_token.sql");

async function main() {
  const body = readFileSync(sqlPath, "utf8");
  await pgClient.begin(async (_tx) => {
    const tx = _tx as unknown as typeof pgClient;
    await tx.unsafe(body);
  });
  console.log("migration 0090 applied");

  const [c] = (await pgClient`
    SELECT EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'dealers' AND column_name = 'expo_push_token') AS col
  `) as any[];
  console.log(`  dealers.expo_push_token present: ${c.col} (expect true)`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => pgClient.end());
