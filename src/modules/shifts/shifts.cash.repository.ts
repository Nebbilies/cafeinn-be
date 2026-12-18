import type { Transaction } from "../../database/transaction.ts";
import type { PaymentMethod, TransactionKind, TransactionStatus } from "../../generated/prisma/enums.ts";
import {
  shiftCashMovementFields,
  type ShiftCashMovementRecord,
} from "./shifts.repository.ts";

export type ShiftPaymentTotal = {
  kind: TransactionKind;
  method: PaymentMethod;
  status: TransactionStatus;
  count: number;
  total: number;
};

/** Confirmed payments plus cash already received and awaiting reconciliation. */
export async function findShiftPaymentTotals(
  tx: Transaction,
  shiftId: number,
): Promise<ShiftPaymentTotal[]> {
  const rows = await tx.paymentTransaction.groupBy({
    by: ["kind", "method", "status"],
    where: {
      receivedInShiftId: shiftId,
      OR: [
        { status: "SUCCEEDED" },
        { kind: "COLLECTION", method: "CASH", status: "RECONCILIATION_REQUIRED" },
      ],
    },
    _sum: { amount: true },
    _count: true,
  });
  return rows.map((row) => ({
    kind: row.kind,
    method: row.method,
    status: row.status,
    count: row._count,
    total: Number(row._sum.amount ?? 0),
  }));
}

export function findDrawerMovements(
  tx: Transaction,
  shiftId: number,
): Promise<ShiftCashMovementRecord[]> {
  return tx.shiftCashMovement.findMany({
    where: { shiftId },
    select: shiftCashMovementFields,
    orderBy: { id: "asc" },
  });
}

/**
 * The predecessor's physical handover figure. A first-ever shift receives zero
 * rather than an invented balance.
 */
export async function findPreviousShiftCountedCash(
  tx: Transaction,
  previousShiftId: number | null,
) {
  if (previousShiftId === null) return 0;
  const previous = await tx.cashierShift.findUnique({
    where: { id: previousShiftId },
    select: { countedCash: true },
  });
  return previous?.countedCash ?? 0;
}
