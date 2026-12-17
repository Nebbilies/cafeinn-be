import assert from 'node:assert/strict';
import test from 'node:test';
import type { Transaction } from '../src/database/transaction.ts';
import { eventMetrics } from '../src/modules/operational-metrics/event-metrics.ts';
import type { MetricIssue } from '../src/modules/operational-metrics/operational-metrics.schema.ts';

test('an expired booking is resolved only when guests checked in before the report cutoff', async () => {
  const start = new Date('2027-12-20T00:00:00Z');
  const end = new Date('2027-12-21T00:00:00Z');
  const id = 7;
  for (const arrived of [0, 1]) {
    const tx = {
      $queryRaw: async () => [],
      eventSurcharge: { findMany: async () => [] },
      artistAssignment: { findMany: async () => [] },
      program: { findMany: async () => [{
        id, name: 'Special event', status: 'PUBLISHED', startsAt: start, endsAt: start,
      }] },
      eventBooking: {
        groupBy: async ({ where }: { where: { status: unknown; eventAttendance?: unknown } }) => {
          if (where.status === 'HOLD_EXPIRED') {
            assert.deepEqual(where.eventAttendance, {
              is: { eventCheckIns: { some: { createdAt: { lt: end }, guestCount: { gt: 0 } } } },
            });
            return arrived ? [{ specialEventId: id, _count: { _all: arrived } }] : [];
          }
          return ['NO_SHOW', 'HOLD_EXPIRED'].map((status) => ({ specialEventId: id, status, _count: { _all: 1 } }));
        },
      },
    } as unknown as Transaction;
    const issues = new Set<MetricIssue>();
    const result = await eventMetrics(tx, { start, end }, issues); // NOSONAR -- verify each scenario with its own fixture and issue set.
    assert.equal(result.events[0].bookings, 2);
    assert.equal(result.events[0].noShowRate, 1 / (1 + arrived));
    assert.equal(issues.has('BOOKING_OUTCOMES_UNRESOLVED'), arrived === 0);
  }
});
