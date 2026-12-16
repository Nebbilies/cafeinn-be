import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../src/common/api-error.ts';
import { MILLISECONDS_PER_MINUTE } from '../src/common/constants/time.constants.ts';
import {
  DEFAULT_BOOKING_POLICY,
  holdCutoff,
  isEffectiveHold,
  parseBookingPolicyMinutes,
  resolveBookingPolicy,
} from '../src/modules/bookings/bookings.policy.ts';

const now = new Date('2027-02-10T12:00:00.000+07:00');
const minutesFrom = (minutes: number) =>
  new Date(now.getTime() + minutes * MILLISECONDS_PER_MINUTE);

test('booking policy parser accepts non-negative minute values and rejects anything else', () => {
  assert.equal(parseBookingPolicyMinutes(' 45 '), 45);
  assert.equal(parseBookingPolicyMinutes('0'), 0);
  assert.equal(parseBookingPolicyMinutes('360'), 360);
  assert.equal(parseBookingPolicyMinutes('65535'), 65535);
  for (const invalid of ['', '   ', '-1', '45.5', 'abc', '65536', '045']) {
    assert.throws(
      () => parseBookingPolicyMinutes(invalid),
      (error) =>
        error instanceof ApiError &&
        error.status === 500 &&
        error.code === 'BOOKING_POLICY_INVALID',
      JSON.stringify(invalid),
    );
  }
});

test('booking policy falls back per key to a 6-hour cancellation deadline and a 45-minute hold grace', () => {
  assert.deepEqual(DEFAULT_BOOKING_POLICY, {
    cancellationDeadlineMinutes: 360,
    holdGraceMinutes: 45,
  });
  assert.deepEqual(
    resolveBookingPolicy({ cancellationDeadlineValue: null, holdGraceValue: null }),
    DEFAULT_BOOKING_POLICY,
  );
  assert.deepEqual(
    resolveBookingPolicy({
      cancellationDeadlineValue: '720',
      holdGraceValue: '30',
    }),
    { cancellationDeadlineMinutes: 720, holdGraceMinutes: 30 },
  );
  // Each stored key resolves on its own, so one valid value does not inherit the other's default.
  assert.deepEqual(
    resolveBookingPolicy({ cancellationDeadlineValue: '90', holdGraceValue: null }),
    { cancellationDeadlineMinutes: 90, holdGraceMinutes: 45 },
  );
  assert.deepEqual(
    resolveBookingPolicy({ cancellationDeadlineValue: null, holdGraceValue: '0' }),
    { cancellationDeadlineMinutes: 360, holdGraceMinutes: 0 },
  );
  for (const values of [
    { cancellationDeadlineValue: '6h', holdGraceValue: null },
    { cancellationDeadlineValue: null, holdGraceValue: '45m' },
  ]) {
    assert.throws(
      () => resolveBookingPolicy(values),
      (error) =>
        error instanceof ApiError &&
        error.status === 500 &&
        error.code === 'BOOKING_POLICY_INVALID',
    );
  }
});

test('a held booking stays effective until its start plus the configured hold grace', () => {
  const hold = (status: string, minutes: number) => ({
    status: status as 'HELD',
    expectedCheckinAt: minutesFrom(minutes),
  });

  assert.equal(isEffectiveHold(hold('HELD', 30), now, 45), true);
  assert.equal(isEffectiveHold(hold('HELD', -44), now, 45), true);
  // The grace elapses exactly at start plus grace minutes.
  assert.equal(isEffectiveHold(hold('HELD', -45), now, 45), false);
  assert.equal(isEffectiveHold(hold('HELD', -46), now, 45), false);
  assert.equal(
    isEffectiveHold(hold('HELD', -44), now, DEFAULT_BOOKING_POLICY.holdGraceMinutes),
    true,
  );
  // Only HELD blocks; a started or released booking is owned by its own flow.
  assert.equal(isEffectiveHold(hold('CHECKED_IN', 30), now, 45), false);
  assert.equal(isEffectiveHold(hold('CANCELLED', 30), now, 45), false);
  assert.equal(isEffectiveHold(hold('NO_SHOW', 30), now, 45), false);

  // The SQL predicate `expectedCheckinAt > holdCutoff(now, grace)` matches the same boundary.
  assert.deepEqual(holdCutoff(now, 45), minutesFrom(-45));
  assert.equal(minutesFrom(-44) > holdCutoff(now, 45), true);
  assert.equal(minutesFrom(-45) > holdCutoff(now, 45), false);
});
