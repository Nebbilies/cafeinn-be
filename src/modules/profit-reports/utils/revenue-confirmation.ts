import { createHash } from "node:crypto";
import { ApiError } from "../../../common/api-error.ts";
import { MAX_UNSIGNED_INT } from "../../../common/constants/database-limits.constants.ts";
import { vietnamDate } from "../../../common/utils/time-interval.ts";
import type { ReportLineStatus } from "../../../generated/prisma/enums.ts";
import type { REVENUE_CODES } from "../constants/profit-reports.constants.ts";
import type { CreateReport, ReportPeriod, RevenueLineEvidence } from "../profit-reports.schema.ts";

export type RevenueCode = (typeof REVENUE_CODES)[number];
type Entry = RevenueLineEvidence["entries"][number];
export type RevenueFacts = {
  entries: Entry[];
  issues: string[];
  excluded?: Entry[];
};

export function timedRevenueEntry(sourceId: string, amount: number, at: Date, reference: string): Entry {
  return { sourceId, amount, occurredAt: at.toISOString(), occurredOn: vietnamDate(at), reference };
}

export function refundRevenueEntry(
  { id, amount, allocationId }: { id: number; amount: number; allocationId: number },
  transactionId: number,
  at: Date,
) {
  return timedRevenueEntry(
    `refund:${id}`, amount, at, `PaymentAllocation:${allocationId} / PaymentTransaction:${transactionId}`,
  );
}

export function keyedDeduction(entry: Entry, key: string): Entry {
  return { ...entry, reference: `${entry.reference} / ${key}` };
}

function compareEntries(left: Entry, right: Entry) {
  return left.occurredOn.localeCompare(right.occurredOn)
    || left.sourceId.localeCompare(right.sourceId);
}

export function revenueGroup(period: ReportPeriod, code: RevenueCode, facts: RevenueFacts) {
  const entries = facts.entries.toSorted(compareEntries);
  const excluded = facts.excluded?.toSorted(compareEntries) ?? [];
  const total = entries.reduce((sum, entry) => sum + BigInt(entry.amount), 0n);
  const withinRange = total <= BigInt(MAX_UNSIGNED_INT);
  const issues = [...facts.issues];
  if (!withinRange) issues.push("Amount exceeds the report line limit.");
  const digest = createHash("sha256")
    .update(JSON.stringify([period.fromDate, period.toDate, code, entries, excluded, issues]))
    .digest("hex");
  return {
    code,
    entries,
    issues,
    recordedAmount: withinRange ? Number(total) : null,
    digest,
    canConfirm: issues.length === 0,
  };
}

export type RevenueGroup = ReturnType<typeof revenueGroup>;

export function revenueReportLines(
  groups: RevenueGroup[],
  confirmations: CreateReport["revenueConfirmations"],
  actorId: number,
) {
  return groups.map((group) => {
    const confirmation = confirmations.find(({ code }) => code === group.code);
    if (confirmation && confirmation.digest !== group.digest)
      throw new ApiError(409, "REPORT_REVENUE_CHANGED");
    if (confirmation && group.recordedAmount === null)
      throw new ApiError(422, "REPORT_AMOUNT_OUT_OF_RANGE");
    if (confirmation && !group.canConfirm)
      throw new ApiError(409, "REPORT_REVENUE_UNVERIFIED");

    const confirmedStatus = group.entries.length ? "AVAILABLE" : "NO_ACTIVITY";
    const dataStatus: ReportLineStatus = confirmation ? confirmedStatus : "MISSING_DATA";
    return {
      id: group.code,
      amount: confirmation ? group.recordedAmount : null,
      dataStatus,
      notes: confirmation?.note ?? group.issues[0] ?? "Revenue source coverage has yet to be confirmed for this period.",
      evidence: {
        revenueDigest: group.digest,
        confirmedById: confirmation ? actorId : null,
        entries: group.entries,
      },
    };
  });
}
