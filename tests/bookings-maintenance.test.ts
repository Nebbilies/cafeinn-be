import assert from 'node:assert/strict';
import test from 'node:test';
import {
  maintenanceCancellationReason,
  overlapsInclusiveWindow,
} from '../src/modules/bookings/bookings.schema.ts';

test('maintenance cancellation reason trims surrounding spaces and rejects empty or oversized input', () => {
  assert.equal(
    maintenanceCancellationReason.parse('  AC repair required  '),
    'AC repair required',
  );
  assert.equal(
    maintenanceCancellationReason.parse('a'.repeat(255)),
    'a'.repeat(255),
  );
  for (const invalid of ['', '   ', '\t\n', 'a'.repeat(256)]) {
    assert.equal(
      maintenanceCancellationReason.safeParse(invalid).success,
      false,
      JSON.stringify(invalid),
    );
  }
});

test('inclusive maintenance overlap includes exact start and end boundaries and excludes disjoint intervals', () => {
  const windowStart = new Date('2026-12-20T10:00:00.000Z');
  const windowEnd = new Date('2026-12-20T14:00:00.000Z');

  // Ends exactly at windowStart -> included
  assert.equal(
    overlapsInclusiveWindow(
      new Date('2026-12-20T08:00:00.000Z'),
      new Date('2026-12-20T10:00:00.000Z'),
      windowStart,
      windowEnd,
    ),
    true,
  );
  // Starts exactly at windowEnd -> included
  assert.equal(
    overlapsInclusiveWindow(
      new Date('2026-12-20T14:00:00.000Z'),
      new Date('2026-12-20T16:00:00.000Z'),
      windowStart,
      windowEnd,
    ),
    true,
  );
  // Ends 1ms before windowStart -> excluded
  assert.equal(
    overlapsInclusiveWindow(
      new Date('2026-12-20T08:00:00.000Z'),
      new Date('2026-12-20T09:59:59.999Z'),
      windowStart,
      windowEnd,
    ),
    false,
  );
  // Starts 1ms after windowEnd -> excluded
  assert.equal(
    overlapsInclusiveWindow(
      new Date('2026-12-20T14:00:00.001Z'),
      new Date('2026-12-20T16:00:00.000Z'),
      windowStart,
      windowEnd,
    ),
    false,
  );
});
