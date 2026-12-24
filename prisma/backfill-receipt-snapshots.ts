import { loadEnvironment } from "../src/config/load-env.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction } from "../src/database/transaction.ts";
import { Prisma } from "../src/generated/prisma/client.ts";
import { persistMissingReceiptSnapshot } from "../src/modules/payments/payments.receipt.service.ts";

const BATCH_SIZE = 100;

async function main() {
  loadEnvironment();
  const client = getPrisma();
  const failedReceiptIds: number[] = [];
  let lastId = 0;
  let updated = 0;

  try {
    for (;;) {
      const receipts = await client.receipt.findMany({ // NOSONAR -- advance the cursor after processing each batch.
        where: { id: { gt: lastId }, snapshot: { equals: Prisma.DbNull } },
        orderBy: { id: "asc" },
        take: BATCH_SIZE,
        select: { id: true, transactionId: true },
      });
      if (receipts.length === 0) break;

      for (const receipt of receipts) {
        try {
          // Commit independently so an inconsistent receipt does not roll back the batch.
          const saved = await transaction( // NOSONAR
            (tx) => persistMissingReceiptSnapshot(tx, receipt.transactionId),
            "RepeatableRead",
          );
          if (saved) updated += 1;
        } catch {
          failedReceiptIds.push(receipt.id);
        }
        lastId = receipt.id;
      }
    }
    console.log(JSON.stringify({ updated, failedReceiptIds }));
    if (failedReceiptIds.length > 0) process.exitCode = 1;
  } finally {
    await disconnectDatabase();
  }
}

main().catch(() => {
  console.error("Receipt snapshot backfill stopped. Check the database configuration and applied migrations, then rerun.");
  process.exitCode = 1;
});
