import type { Movement } from './collection-refunds.repository.ts';

export function movementDto(row: Movement) {
  return {
    kind: row.kind, id: row.id, transactionId: row.transactionId, orderId: row.orderId,
    occurredAt: row.occurredAt.toISOString(), source: row.source, method: row.method, shiftId: row.shiftId, amount: row.amount,
  };
}
