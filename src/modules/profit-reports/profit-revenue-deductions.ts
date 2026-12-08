import type { Transaction } from "../../database/transaction.ts";
import type { ReportPeriod } from "./profit-reports.schema.ts";
import {
  findCompletedRefunds,
  findEffectiveDeductions,
  findPeriodEvents,
  findReductionKeyOccurrences,
  findSourceEvents,
  type RevenueRange,
} from "./profit-revenue.repository.ts";
import {
  completedRefundDetails,
  deductionSourceKey,
  effectiveDeductionDetails,
  refundReductionKey,
} from "./profit-revenue-source.schema.ts";
import { eventsBySource, sourceRefs, withinRevenueRange } from "./utils/revenue-source.ts";
import { timedRevenueEntry, type RevenueFacts } from "./utils/revenue-confirmation.ts";

type Refund = Awaited<ReturnType<typeof findCompletedRefunds>>[number];
type SourceEvent = Awaited<ReturnType<typeof findSourceEvents>>[number];
type Deduction = { key: string; entry: RevenueFacts["entries"][number] };

function completedRefundImpact(refund: Refund, events: SourceEvent[]) {
  if (events.length !== 1) return null;
  const [event] = events;
  const details = completedRefundDetails.safeParse(event.details);
  const { allocation, refundTransaction } = refund;
  if (!details.success || !refundTransaction) return null;
  const { transactionId, amount, revenueImpact } = details.data;
  if (transactionId !== refundTransaction.id || amount !== refund.amount
      || refundTransaction.amount !== amount || refundTransaction.kind !== "REFUND"
      || refundTransaction.status !== "SUCCEEDED" || event.createdAt < refundTransaction.createdAt
      || event.createdAt < refund.createdAt || amount > allocation.amount
      || allocation.transaction.kind !== "COLLECTION" || allocation.transaction.status !== "SUCCEEDED"
      || [allocation.orderId, allocation.eventSurchargeId, allocation.roomRentalId]
        .filter((id) => id !== null).length !== 1) return null;
  return { at: event.createdAt, revenueImpact };
}

async function refundDeductions(tx: Transaction, range: RevenueRange) {
  const periodEvents = await findPeriodEvents(tx, "REFUND_COMPLETED", range);
  const { ids, malformed } = sourceRefs(periodEvents, "RefundRequest");
  const refunds = await findCompletedRefunds(tx, range, ids);
  const events = await findSourceEvents(tx, "REFUND_COMPLETED", "RefundRequest", refunds.map(({ id }) => id));
  const byRefund = eventsBySource(events);
  const existing = new Set(refunds.map(({ id }) => id));
  let missing = malformed || ids.some((id) => !existing.has(id));
  const deductions: Deduction[] = [];
  const excluded: RevenueFacts["entries"] = [];
  for (const refund of refunds) {
    const impact = completedRefundImpact(refund, byRefund.get(refund.id) ?? []);
    if (!impact) {
      missing = true;
      continue;
    }
    if (!withinRevenueRange(impact.at, range)) continue;
    const entry = timedRevenueEntry(`refund:${refund.id}`, refund.amount, impact.at, `PaymentAllocation:${refund.allocation.id}`);
    if (impact.revenueImpact.kind === "EXCLUDED") excluded.push(entry);
    else deductions.push({ key: impact.revenueImpact.key, entry });
  }
  return { deductions, excluded, missing };
}

async function effectiveDeductions(tx: Transaction, period: ReportPeriod, range: RevenueRange) {
  const rows = await findEffectiveDeductions(tx, period, range);
  let missing = false;
  const deductions: Deduction[] = [];
  for (const row of rows) {
    const key = deductionSourceKey.safeParse(row.entityKey);
    const details = effectiveDeductionDetails.safeParse(row.details);
    if (!key.success || !details.success) {
      missing = true;
      continue;
    }
    const { amount, effectiveOn, sourceReference } = details.data;
    if (effectiveOn < period.fromDate || effectiveOn > period.toDate) continue;
    deductions.push({ key: key.data.id, entry: {
      sourceId: `deduction:${key.data.id}`,
      amount,
      occurredOn: effectiveOn,
      reference: sourceReference,
    } });
  }
  return { deductions, missing };
}

async function duplicatedReductionKeys(tx: Transaction, keys: string[]) {
  const occurrences = await findReductionKeyOccurrences(tx, [...new Set(keys)]);
  const count = new Map<string, number>();
  for (const occurrence of occurrences) {
    const result = occurrence.action === "RECORD_CREATED"
      ? deductionSourceKey.transform(({ id }) => id).safeParse(occurrence.entityKey)
      : refundReductionKey.transform(({ revenueImpact }) => revenueImpact.key).safeParse(occurrence.details);
    if (result.success) count.set(result.data, (count.get(result.data) ?? 0) + 1);
  }
  return new Set(keys.filter((key) => count.get(key) !== 1));
}

export async function collectRevenueDeductions(tx: Transaction, period: ReportPeriod, range: RevenueRange): Promise<RevenueFacts> {
  const [refunds, effective] = await Promise.all([
    refundDeductions(tx, range),
    effectiveDeductions(tx, period, range),
  ]);
  const deductions = [...refunds.deductions, ...effective.deductions];
  const duplicates = await duplicatedReductionKeys(tx, deductions.map(({ key }) => key));
  const issues = [];
  if (refunds.missing) issues.push("A completed refund lacks verified completion or revenue impact evidence.");
  if (effective.missing) issues.push("An effective deduction lacks valid date, amount or source evidence.");
  if (duplicates.size > 0) issues.push("A revenue reduction is recorded more than once.");
  return {
    entries: deductions.filter(({ key }) => !duplicates.has(key)).map(({ key, entry }) => ({
      ...entry, reference: `${entry.reference} / ${key}`,
    })),
    excluded: refunds.excluded,
    issues,
  };
}
