import type { Prisma } from "../../generated/prisma/client.ts";
import type { Transaction } from "../../database/transaction.ts";
import { pageOffset } from "../../common/pagination.ts";
import { SHIFT_WRITE_LOCK_ID } from "./constants/shifts.constants.ts";
import type { ShiftHistoryQuery } from "./shifts.schema.ts";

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

/**
 * Lock the open shift row with a shared lock so concurrent payments stay
 * parallel while a shift close waits for in-flight writes before freezing
 * expected cash.
 */
export async function lockOpenShiftShared(tx: Transaction): Promise<number | null> {
  const rows = await tx.$queryRaw<{ id: number | bigint }[]>`
    SELECT id FROM cashier_shifts WHERE closed_at IS NULL ORDER BY id ASC LIMIT 1 LOCK IN SHARE MODE
  `;
  const first = rows[0];
  return first === undefined ? null : Number(first.id);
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

/**
 * History and detail rows carry the responsible employee and the predecessor's
 * counted cash, so a derived opening balance needs no second query per row.
 */
export const shiftReportFields = {
  ...shiftFields,
  employee: { select: { id: true, fullName: true } },
  previousShift: { select: { countedCash: true } },
} as const;

export type ShiftReportRecord = Prisma.CashierShiftGetPayload<{
  select: typeof shiftReportFields;
}>;

/** `OPEN` is a null close instant; `CLOSED` is a recorded one. */
function shiftClosedAtFilter(status: ShiftHistoryQuery["status"]) {
  if (status === undefined) return undefined;
  return status === "OPEN" ? null : { not: null };
}

function shiftHistoryWhere(query: ShiftHistoryQuery): Prisma.CashierShiftWhereInput {
  return {
    employeeId: query.employeeId === undefined ? undefined : Number(query.employeeId),
    closedAt: shiftClosedAtFilter(query.status),
    openedAt: {
      gte: query.from === undefined ? undefined : new Date(query.from),
      lt: query.to === undefined ? undefined : new Date(query.to),
    },
  };
}

/** Allowlisted sort with a unique tie-breaker so consecutive pages never overlap. */
function shiftHistoryOrder(
  query: ShiftHistoryQuery,
): Prisma.CashierShiftOrderByWithRelationInput[] {
  const direction = query.sortOrder;
  if (query.sortBy === "id") return [{ id: direction }];
  if (query.sortBy === "closedAt") return [{ closedAt: direction }, { id: direction }];
  return [{ openedAt: direction }, { id: direction }];
}

/**
 * One filtered history page. The count is read by the caller in the same
 * `RepeatableRead` transaction, so `totalItems` and `items` share a snapshot.
 */
export async function findShiftPage(tx: Transaction, query: ShiftHistoryQuery) {
  const where = shiftHistoryWhere(query);
  const rows = await tx.cashierShift.findMany({
    select: shiftReportFields,
    where,
    orderBy: shiftHistoryOrder(query),
    skip: pageOffset(query),
    take: query.pageSize,
  });
  return { rows, count: await tx.cashierShift.count({ where }) };
}

/** The addressed shift with the employee and predecessor fields reporting needs. */
export function findShiftReport(tx: Transaction, shiftId: number) {
  return tx.cashierShift.findUnique({
    where: { id: shiftId },
    select: shiftReportFields,
  });
}
