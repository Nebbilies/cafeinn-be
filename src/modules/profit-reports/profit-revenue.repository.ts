import { ApiError } from "../../common/api-error.ts";
import type { vietnamDateRange } from "../../common/utils/time-interval.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { AuditAction } from "../../generated/prisma/enums.ts";
import { MAX_REVENUE_ROWS, REVENUE_DEDUCTION_ENTITY } from "./constants/profit-reports.constants.ts";
import type { ReportPeriod } from "./profit-reports.schema.ts";

export type RevenueRange = ReturnType<typeof vietnamDateRange>;

const auditFields = { id: true, entityKey: true, details: true, createdAt: true } as const;

function rangeFilter({ start, end }: RevenueRange) {
  return { gte: start, lt: end };
}

function bounded<T>(rows: T[]) {
  if (rows.length > MAX_REVENUE_ROWS)
    throw new ApiError(422, "REPORT_PERIOD_TOO_LARGE");
  return rows;
}

export async function findPeriodEvents(tx: Transaction, action: AuditAction, range: RevenueRange) {
  return bounded(await tx.auditLog.findMany({
    where: { action, createdAt: rangeFilter(range) },
    select: { ...auditFields, entityType: true },
    orderBy: { id: "asc" },
    take: MAX_REVENUE_ROWS + 1,
  }));
}

export async function findSourceEvents(
  tx: Transaction,
  action: AuditAction,
  entityType: string,
  ids: number[],
) {
  if (ids.length === 0) return [];
  return bounded(await tx.auditLog.findMany({
    where: { action, entityType, OR: ids.map((id) => ({ entityKey: { path: "$.id", equals: id } })) },
    select: auditFields,
    orderBy: { id: "asc" },
    take: MAX_REVENUE_ROWS + 1,
  }));
}

export async function findPreparedOrderItems(tx: Transaction, range: RevenueRange, ids: number[]) {
  return bounded(await tx.orderItem.findMany({
    where: { OR: [
      { id: { in: ids } },
      { preparedQuantity: { gt: 0 }, createdAt: { lt: range.end }, updatedAt: { gte: range.start } },
    ] },
    select: { id: true, createdAt: true, preparedQuantity: true, unitPrice: true },
    take: MAX_REVENUE_ROWS + 1,
  }));
}

export async function findCheckInCharges(tx: Transaction, range: RevenueRange) {
  return bounded(await tx.eventSurcharge.findMany({
    where: { checkIn: { createdAt: rangeFilter(range) } },
    select: { id: true, amount: true, checkIn: { select: { id: true, createdAt: true, guestCount: true } } },
    take: MAX_REVENUE_ROWS + 1,
  }));
}

export async function findCheckoutCharges(tx: Transaction, range: RevenueRange) {
  return bounded(await tx.roomRental.findMany({
    where: { checkedOutAt: rangeFilter(range) },
    select: { id: true, amount: true, checkedInAt: true, checkedOutAt: true },
    take: MAX_REVENUE_ROWS + 1,
  }));
}

export async function findCompletedRefunds(tx: Transaction, range: RevenueRange, ids: number[]) {
  const inPeriod = rangeFilter(range);
  return bounded(await tx.refundRequest.findMany({
    where: { status: "COMPLETED", OR: [
      { id: { in: ids } },
      { createdAt: inPeriod },
      { updatedAt: inPeriod },
      { refundTransaction: { createdAt: inPeriod } },
    ] },
    select: {
      id: true, createdAt: true, amount: true,
      allocation: {
        select: {
          id: true, amount: true, orderId: true, eventSurchargeId: true, roomRentalId: true,
          transaction: { select: { kind: true, status: true } },
        },
      },
      refundTransaction: { select: { id: true, kind: true, status: true, amount: true, createdAt: true } },
    },
    take: MAX_REVENUE_ROWS + 1,
  }));
}

export async function hasUnlinkedRefundTransaction(tx: Transaction, range: RevenueRange) {
  const inPeriod = rangeFilter(range);
  const transaction = await tx.paymentTransaction.findFirst({
    where: {
      kind: "REFUND",
      status: "SUCCEEDED",
      AND: { OR: [{ refundRequest: null }, { refundRequest: { status: { not: "COMPLETED" } } }] },
      OR: [{ createdAt: inPeriod }, { updatedAt: inPeriod }],
    },
    select: { id: true },
  });
  return transaction !== null;
}

export function completedRefundTotals(tx: Transaction, allocationIds: number[]) {
  return tx.refundRequest.groupBy({
    by: ["allocationId"],
    where: { allocationId: { in: allocationIds }, status: "COMPLETED" },
    _sum: { amount: true },
  });
}

export async function findEffectiveDeductions(tx: Transaction, period: ReportPeriod, range: RevenueRange) {
  return bounded(await tx.auditLog.findMany({
    where: {
      action: "RECORD_CREATED", entityType: REVENUE_DEDUCTION_ENTITY,
      OR: [
        { details: { path: "$.effectiveOn", gte: period.fromDate, lte: period.toDate } },
        { createdAt: rangeFilter(range) },
      ],
    },
    select: auditFields,
    take: MAX_REVENUE_ROWS + 1,
  }));
}

export async function findReductionKeyOccurrences(tx: Transaction, keys: string[]) {
  if (keys.length === 0) return [];
  return bounded(await tx.auditLog.findMany({
    where: { OR: [
      {
        action: "RECORD_CREATED", entityType: REVENUE_DEDUCTION_ENTITY,
        OR: keys.map((key) => ({ entityKey: { path: "$.id", equals: key } })),
      },
      {
        action: "REFUND_COMPLETED", entityType: "RefundRequest",
        AND: { details: { path: "$.revenueImpact.kind", equals: "DEDUCTION" } },
        OR: keys.map((key) => ({ details: { path: "$.revenueImpact.key", equals: key } })),
      },
    ] },
    select: { action: true, entityKey: true, details: true },
    take: MAX_REVENUE_ROWS + 1,
  }));
}
