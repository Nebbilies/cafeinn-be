import type { Transaction } from "../../database/transaction.ts";

export async function lockServiceAreas(
  tx: Transaction,
  ids: readonly number[],
) {
  for (const id of [...new Set(ids)].sort((a, b) => a - b)) {
    await tx.$queryRaw`SELECT id FROM service_areas WHERE id = ${id} FOR UPDATE`;
  }
}

export function findArea(tx: Transaction, id: number) {
  return tx.serviceArea.findUnique({ where: { id } });
}
