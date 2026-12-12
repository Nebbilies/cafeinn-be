import type { Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";

export async function lockServiceAreas(
  tx: Transaction,
  ids: readonly number[],
) {
  const unique = [...new Set(ids)].sort((a, b) => a - b);
  if (unique.length === 0) return;
  // One ordered statement locks every row in ascending ID order, avoiding deadlocks.
  await tx.$queryRaw`SELECT id FROM service_areas WHERE id IN (${Prisma.join(unique)}) ORDER BY id FOR UPDATE`;
}

export function findArea(tx: Transaction, id: number) {
  return tx.serviceArea.findUnique({ where: { id } });
}
