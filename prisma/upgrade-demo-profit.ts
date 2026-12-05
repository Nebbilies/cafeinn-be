import { parseArgs } from "node:util";
import { loadEnvironment } from "../src/config/load-env.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { upgradeDemoProfitReports } from "./seed/upgrade-profit.ts";

async function main() {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean" }, apply: { type: "boolean" } },
    strict: true,
  });
  if (values.apply && values["dry-run"]) {
    console.error("Choose either --dry-run or --apply.");
    process.exitCode = 1;
    return;
  }
  loadEnvironment();
  try {
    const result = await upgradeDemoProfitReports(
      getPrisma(),
      values.apply === true,
    );
    console.log(JSON.stringify(result));
  } finally {
    await disconnectDatabase();
  }
}

main().catch(() => {
  console.error(
    "Demo report upgrade failed. Check the demo marker, fixture integrity and applied migrations. No partial upgrade was committed.",
  );
  process.exitCode = 1;
});
