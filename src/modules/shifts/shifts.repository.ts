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
  explanation: true,
} as const;

export type ShiftRecord = Prisma.CashierShiftGetPayload<{
  select: typeof shiftFields;
}>;

export const shiftCashMovementFields = {
  id: true,
  shiftId: true,
  kind: true,
  amount: true,
  reason: true,
  employeeId: true,
  createdAt: true,
} as const;

export type ShiftCashMovementRecord = Prisma.ShiftCashMovementGetPayload<{
  select: typeof shiftCashMovementFields;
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
    select: shiftFields,
    orderBy: [{ closedAt: "desc" }, { id: "desc" }],
  });
}

/** The addressed shift, or null when the identifier matches no row. */
export function findShiftById(tx: Transaction, shiftId: number) {
  return tx.cashierShift.findUnique({ where: { id: shiftId }, select: shiftFields });
}

/**
 * Stamp the reconciliation on the shift. Callers already hold the sentinel and
 * the shift row lock, so this update cannot race another close.
 */
export function markShiftClosed(
  tx: Transaction,
  shiftId: number,
  data: { closedAt: Date; countedCash: number; explanation: string | null },
) {
  return tx.cashierShift.update({ where: { id: shiftId }, data, select: shiftFields });
}

/** Lock the specific shift row so a movement cannot land on a concurrently closed shift. */
export async function lockShiftRow(tx: Transaction, shiftId: number) {
  await tx.$queryRaw`SELECT id FROM cashier_shifts WHERE id = ${shiftId} FOR UPDATE`;
}

export function createCashierShift(
  tx: Transaction,
  data: Prisma.CashierShiftUncheckedCreateInput,
) {
  return tx.cashierShift.create({ data, select: shiftFields });
}

export function createShiftCashMovement(
  tx: Transaction,
  data: Prisma.ShiftCashMovementUncheckedCreateInput,
) {
  return tx.shiftCashMovement.create({ data, select: shiftCashMovementFields });
}

/** Serialize shift writes with a transaction-scoped row lock; never waits. */
export async function lockShiftWriteSentinel(tx: Transaction) {
  await tx.$queryRaw`SELECT id FROM cashier_shift_write_locks WHERE id = ${SHIFT_WRITE_LOCK_ID} FOR UPDATE NOWAIT`;
}

/** Final bounded attempt: waits for the current holder to commit or roll back. */
export async function waitShiftWriteSentinel(tx: Transaction) {
  await tx.$queryRaw`SELECT id FROM cashier_shift_write_locks WHERE id = ${SHIFT_WRITE_LOCK_ID} FOR UPDATE`;
}
