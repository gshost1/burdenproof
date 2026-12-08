/**
 * Generates fixtures/mock-hunt.json: the scripted models + sandbox the $0 mock harness
 * (src/hunt/mock.ts) uses for `eve eval`, CI and the pipeline E2E test. Scenario data comes from
 * fixtures/mock-models.ts so the two stay in sync (src/hunt/mock-fixture.test.ts checks drift).
 *
 *   pnpm exec tsx scripts/gen-mock-hunt.ts          # rewrite the fixture
 *   pnpm exec tsx scripts/gen-mock-hunt.ts --check  # exit 1 if the file is stale
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildMockHuntScript } from "../fixtures/mock-hunt.js";
import { fixturesDir } from "../fixtures/mock-models.js";

const file = path.join(fixturesDir(), "mock-hunt.json");
const text = `${JSON.stringify(buildMockHuntScript(), null, 2)}\n`;
if (process.argv.includes("--check")) {
  const current = readFileSync(file, "utf8");
  if (current !== text) {
    console.error(`${file} is stale; run: pnpm exec tsx scripts/gen-mock-hunt.ts`);
    process.exit(1);
  }
  console.log(`${file} is up to date`);
} else {
  writeFileSync(file, text);
  console.log(`wrote ${file}`);
}
