import type { Prisma } from "../../generated/prisma/client.ts";
import type { Transaction } from "../../database/transaction.ts";
import { SHIFT_WRITE_LOCK_ID } from "./constants/shifts.constants.ts";

export const shiftFields = {
  id: true,
  employeeId: true,
  previousShiftId: true,
  openedAt: true,
  closedAt: true,
  openingCashAdjustment: true,
  countedCash: true,
} as const;

export type ShiftRecord = Prisma.CashierShiftGetPayload<{
  select: typeof shiftFields;
}>;

/**
 * The globally open shift, deterministically the lowest ID if legacy data
 * already contains more than one open row.
 */
export function findOpenShift(tx: Transaction) {
  return tx.cashierShift.findFirst({
    where: { closedAt: null },
    select: shiftFields,
    orderBy: { id: "asc" },
  });
}

/** Latest closed shift by close instant, with the ID as a unique tie-breaker. */
export function findLatestClosedShift(tx: Transaction) {
  return tx.cashierShift.findFirst({
    where: { closedAt: { not: null } },
    select: { id: true, countedCash: true },
    orderBy: [{ closedAt: "desc" }, { id: "desc" }],
  });
}

export function createCashierShift(
  tx: Transaction,
  data: Prisma.CashierShiftUncheckedCreateInput,
) {
  return tx.cashierShift.create({ data, select: shiftFields });
}

/** Serialize shift writes with a transaction-scoped row lock; never waits. */
export async function lockShiftWriteSentinel(tx: Transaction) {
  await tx.$queryRaw`SELECT id FROM cashier_shift_write_locks WHERE id = ${SHIFT_WRITE_LOCK_ID} FOR UPDATE NOWAIT`;
}

/** Final bounded attempt: waits for the current holder to commit or roll back. */
export async function waitShiftWriteSentinel(tx: Transaction) {
  await tx.$queryRaw`SELECT id FROM cashier_shift_write_locks WHERE id = ${SHIFT_WRITE_LOCK_ID} FOR UPDATE`;
}
