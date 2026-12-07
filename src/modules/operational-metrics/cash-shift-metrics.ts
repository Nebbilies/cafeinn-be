import { z } from 'zod';
import type { Transaction } from '../../database/transaction.ts';
import { readRecordedCashByShift } from '../collection-refunds/collection-refunds.public.ts';
import { findClosedShifts, findShiftCloseEvidence } from './operational-metrics.repository.ts';
import type { MetricIssue, MetricOutput, MetricPeriod } from './operational-metrics.schema.ts';
import { boundedMetricRows } from './utils/metric-limits.ts';

const shiftKey = z.object({ id: z.int().positive() });
const shiftClose = z.object({ expectedCash: z.int() });

export async function cashShiftMetrics(tx: Transaction, period: MetricPeriod, issues: Set<MetricIssue>): Promise<MetricOutput['shifts']> {
  const shifts = boundedMetricRows(await findClosedShifts(tx, period)).flatMap(({ countedCash, ...shift }) => {
    if (countedCash === null) {
      issues.add('SHIFT_CLOSE_EVIDENCE_MISSING');
      return [];
    }
    return [{ ...shift, countedCash }];
  });
  if (shifts.length === 0) return [];
  const byId = new Map(shifts.map((shift) => [shift.id, shift]));
  const closeEvidence = new Map<number, (number | null)[]>();
  for (const entry of boundedMetricRows(await findShiftCloseEvidence(tx, period))) {
    const key = shiftKey.safeParse(entry.entityKey);
    if (!key.success) continue;
    const shift = byId.get(key.data.id);
    if (entry.createdAt.getTime() !== shift?.closedAt?.getTime()) continue;
    const details = shiftClose.safeParse(entry.details);
    const values = closeEvidence.get(key.data.id) ?? [];
    if (details.success) values.push(details.data.expectedCash);
    else values.push(null);
    closeEvidence.set(key.data.id, values);
  }

  const fallback = shifts.filter(({ id }) => {
    const entries = closeEvidence.get(id);
    return entries === undefined || (entries.length === 1 && entries[0] === null);
  });
  const cashByShift = new Map<number, bigint>();
  let missingShiftIds = new Set<number>();
  if (fallback.length > 0) {
    const from = Math.min(...fallback.map(({ openedAt }) => openedAt.getTime()));
    const to = Math.max(...fallback.map(({ closedAt }) => closedAt!.getTime())) + 1;
    const fallbackById = new Map(fallback.map((shift) => [shift.id, shift]));
    const evidence = await readRecordedCashByShift(tx, {
      from: new Date(from).toISOString(), to: new Date(to).toISOString(), groupBy: 'day',
    }, [...fallbackById.keys()]);
    missingShiftIds = evidence.missingShiftIds;
    for (const movement of evidence.movements) {
      const shift = fallbackById.get(movement.shiftId);
      if (!shift?.closedAt || movement.occurredAt < shift.openedAt || movement.occurredAt > shift.closedAt) continue;
      let net = BigInt(movement.amount);
      if (movement.kind === 'REFUND') net = -net;
      cashByShift.set(shift.id, (cashByShift.get(shift.id) ?? 0n) + net);
    }
  }

  return shifts.flatMap((shift) => {
    const row = { shiftId: shift.id, countedCash: shift.countedCash, explanation: shift.explanation };
    const entries = closeEvidence.get(shift.id);
    if (entries?.length === 1 && entries[0] !== null) return [{ ...row, expectedCash: entries[0] }];
    if ((entries?.length ?? 0) > 1 || missingShiftIds.has(shift.id) || shift.previousShift?.countedCash === null) {
      issues.add('SHIFT_CLOSE_EVIDENCE_MISSING');
      return [];
    }
    // TODO: The cashier producer must supply a closing snapshot including other receipts and drawer withdrawals.
    issues.add('SHIFT_OTHER_CASH_MOVEMENTS_UNAVAILABLE');
    const opening = BigInt(shift.previousShift?.countedCash ?? 0) + BigInt(shift.openingCashAdjustment);
    return [{ ...row, expectedCash: Number(opening + (cashByShift.get(shift.id) ?? 0n)) }];
  });
}
