import assert from 'node:assert/strict';
import test from 'node:test';
import { maintenanceCancellationReason } from '../src/modules/bookings/bookings.schema.ts';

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
