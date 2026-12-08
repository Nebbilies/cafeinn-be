import type { Transaction } from "../../database/transaction.ts";
import type { ReportPeriod } from "./profit-reports.schema.ts";
import {
  completedRefundTotals,
  findCompletedRefunds,
  findEffectiveDeductions,
  findPeriodEvents,
  findReductionKeyOccurrences,
  findSourceEvents,
  hasUnlinkedRefundTransaction,
  type RevenueRange,
} from "./profit-revenue.repository.ts";
import {
  classifiedRefundDetails,
  completedRefundDetails,
  deductionSourceKey,
  effectiveDeductionDate,
  effectiveDeductionDetails,
  refundReductionKey,
  type VerifiedRefundEvidence,
} from "./profit-revenue-source.schema.ts";
import { eventsBySource, sourceRefs, withinRevenueRange } from "./utils/revenue-source.ts";
import { keyedDeduction, refundRevenueEntry, type RevenueFacts } from "./utils/revenue-confirmation.ts";

type Refund = Awaited<ReturnType<typeof findCompletedRefunds>>[number];
type SourceEvent = Awaited<ReturnType<typeof findSourceEvents>>[number];
type Deduction = { key: string; entry: RevenueFacts["entries"][number] };
type RefundDeduction = Deduction & { allocationId: number; allocationAmount: number };

function verifiedRefundCompletion(refund: Refund, events: SourceEvent[]) {
  if (events.length !== 1) return null;
  const [event] = events;
  const details = completedRefundDetails.safeParse(event.details);
  const { refundTransaction } = refund;
  if (!details.success || !refundTransaction) return null;
  const { transactionId, amount } = details.data;
  if (transactionId !== refundTransaction.id || amount !== refund.amount
      || refundTransaction.amount !== amount || refundTransaction.kind !== "REFUND"
      || refundTransaction.status !== "SUCCEEDED" || event.createdAt < refundTransaction.createdAt
      || event.createdAt < refund.createdAt) return null;
  return { event, transactionId };
}

function hasValidAllocation({ allocation, amount }: Refund) {
  const sourceCount = [allocation.orderId, allocation.eventSurchargeId, allocation.roomRentalId]
    .filter((id) => id !== null).length;
  return sourceCount === 1 && amount <= allocation.amount
    && allocation.transaction.kind === "COLLECTION" && allocation.transaction.status === "SUCCEEDED";
}

async function overRefundedAllocations(tx: Transaction, deductions: RefundDeduction[]) {
  const amounts = new Map(deductions.map(({ allocationId, allocationAmount }) => [allocationId, allocationAmount]));
  if (amounts.size === 0) return new Set<number>();
  const totals = await completedRefundTotals(tx, [...amounts.keys()]);
  return new Set(totals.filter(({ allocationId, _sum }) => (_sum.amount ?? 0) > amounts.get(allocationId)!)
    .map(({ allocationId }) => allocationId));
}

async function refundDeductions(tx: Transaction, range: RevenueRange, verifiedEvidence?: VerifiedRefundEvidence) {
  const [periodEvents, unlinked] = await Promise.all([
    findPeriodEvents(tx, "REFUND_COMPLETED", range),
    hasUnlinkedRefundTransaction(tx, range),
  ]);
  const { ids, malformed } = sourceRefs(periodEvents, "RefundRequest");
  const refunds = await findCompletedRefunds(tx, range, ids);
  const events = await findSourceEvents(tx, "REFUND_COMPLETED", "RefundRequest", refunds.map(({ id }) => id));
  const byRefund = eventsBySource(events);
  const existing = new Set(refunds.map(({ id }) => id));
  let missing = malformed || ids.some((id) => !existing.has(id));
  const deductions: RefundDeduction[] = [];
  const excluded: RevenueFacts["entries"] = [];
  for (const refund of refunds) {
    const completion = verifiedRefundCompletion(refund, byRefund.get(refund.id) ?? []);
    if (!completion) {
      missing = true;
      continue;
    }
    const { event, transactionId } = completion;
    if (!withinRevenueRange(event.createdAt, range)) continue;
    const details = classifiedRefundDetails.safeParse(verifiedEvidence?.get(event.id) ?? event.details);
    if (!details.success || !hasValidAllocation(refund)) {
      missing = true;
      continue;
    }
    const entry = refundRevenueEntry({ ...refund, allocationId: refund.allocation.id }, transactionId, event.createdAt);
    const { revenueImpact } = details.data;
    if (revenueImpact.kind === "EXCLUDED") excluded.push(entry);
    else deductions.push({ key: revenueImpact.key, entry, allocationId: refund.allocation.id, allocationAmount: refund.allocation.amount });
  }
  const overRefunded = await overRefundedAllocations(tx, deductions);
  return {
    deductions: deductions.filter(({ allocationId }) => !overRefunded.has(allocationId)),
    excluded,
    missing,
    unlinked,
    overRefunded: overRefunded.size > 0,
  };
}

async function effectiveDeductions(tx: Transaction, period: ReportPeriod, range: RevenueRange) {
  const rows = await findEffectiveDeductions(tx, period, range);
  let missing = false;
  const deductions: Deduction[] = [];
  for (const row of rows) {
    const date = effectiveDeductionDate.safeParse(row.details);
    if (date.success && (date.data.effectiveOn < period.fromDate || date.data.effectiveOn > period.toDate)) continue;
    const key = deductionSourceKey.safeParse(row.entityKey);
    const details = effectiveDeductionDetails.safeParse(row.details);
    if (!key.success || !details.success) {
      missing = true;
      continue;
    }
    const { amount, effectiveOn, sourceReference } = details.data;
    deductions.push({ key: key.data.id, entry: {
      sourceId: `deduction:${key.data.id}`,
      amount,
      occurredOn: effectiveOn,
      reference: sourceReference,
    } });
  }
  return { deductions, missing };
}

async function duplicatedReductionKeys(tx: Transaction, keys: string[], verifiedEvidence?: VerifiedRefundEvidence) {
  const unique = new Set(keys);
  const occurrences = await findReductionKeyOccurrences(tx, [...unique]);
  const count = new Map<string, number>();
  // Preview may supply classifications for verified demo audits that have no stored impact yet.
  for (const { revenueImpact } of verifiedEvidence?.values() ?? []) {
    if (revenueImpact.kind === "DEDUCTION" && unique.has(revenueImpact.key))
      count.set(revenueImpact.key, (count.get(revenueImpact.key) ?? 0) + 1);
  }
  for (const occurrence of occurrences) {
    const result = occurrence.action === "RECORD_CREATED"
      ? deductionSourceKey.transform(({ id }) => id).safeParse(occurrence.entityKey)
      : refundReductionKey.transform(({ revenueImpact }) => revenueImpact.key).safeParse(occurrence.details);
    if (result.success) count.set(result.data, (count.get(result.data) ?? 0) + 1);
  }
  return new Set(keys.filter((key) => count.get(key) !== 1));
}

export async function collectRevenueDeductions(tx: Transaction, period: ReportPeriod, range: RevenueRange, verifiedEvidence?: VerifiedRefundEvidence): Promise<RevenueFacts> {
  const [refunds, effective] = await Promise.all([
    refundDeductions(tx, range, verifiedEvidence),
    effectiveDeductions(tx, period, range),
  ]);
  const deductions = [...refunds.deductions, ...effective.deductions];
  const duplicates = await duplicatedReductionKeys(tx, deductions.map(({ key }) => key), verifiedEvidence);
  const issues = [];
  if (refunds.missing) issues.push("A completed refund lacks verified completion or revenue impact evidence.");
  if (refunds.unlinked) issues.push("A successful refund transaction has no completed refund request.");
  if (refunds.overRefunded) issues.push("Completed refunds exceed the original allocation amount.");
  if (effective.missing) issues.push("An effective deduction lacks valid date, amount or source evidence.");
  if (duplicates.size > 0) issues.push("A revenue reduction is recorded more than once.");
  return {
    entries: deductions.filter(({ key }) => !duplicates.has(key)).map(({ key, entry }) => keyedDeduction(entry, key)),
    excluded: refunds.excluded,
    issues,
  };
}
