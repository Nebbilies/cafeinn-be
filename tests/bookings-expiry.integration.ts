import assert from 'node:assert/strict';
import test from 'node:test';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { transaction } from '../src/database/transaction.ts';
import { BOOKING_HOLD_GRACE_SETTING_KEY } from '../src/modules/bookings/bookings.constants.ts';
import { releaseExpiredRoomBookings } from '../src/modules/bookings/bookings.expiry.ts';
import { hasRoomIntervalConflict } from '../src/modules/rooms/rooms.public.ts';
import { roomsTestDatabaseUrl } from './support/rooms-test-database.ts';

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;

const MINUTE_MS = 60_000;
type Database = ReturnType<typeof getPrisma>;
type SeededBooking = { id: number; expectedCheckinAt: Date; expectedCheckoutAt: Date };

function createSweepRoom(db: Database, code: string) {
  return db.studyRoom.create({
    data: {
      code,
      name: `Sweep Room ${code}`,
      capacity: 4,
      hourlyRate: 60_000,
      minimumDurationMinutes: 30,
      status: 'ACTIVE',
    },
  });
}

/** Seeds one booking with an explicit status; its stay is placed relative to the sweep's clock. */
function seedBooking(
  db: Database,
  input: {
    roomId: number;
    phone: string;
    status: 'HELD' | 'CHECKED_IN' | 'CANCELLED' | 'NO_SHOW';
    startsAgoMinutes: number;
    stayMinutes?: number;
  },
) {
  const startsAt = new Date(Date.now() - input.startsAgoMinutes * MINUTE_MS);
  return db.roomBooking.create({
    data: {
      roomId: input.roomId,
      contactName: `Sweep ${input.phone}`,
      phone: input.phone,
      guestCount: 2,
      channel: 'STAFF_ASSISTED',
      status: input.status,
      expectedCheckinAt: startsAt,
      expectedCheckoutAt: new Date(
        startsAt.getTime() + (input.stayMinutes ?? 60) * MINUTE_MS,
      ),
    },
  });
}

/** True when the room still reports a busy interval across the booked stay. */
function blocksItsInterval(
  roomId: number,
  booking: Pick<SeededBooking, 'expectedCheckinAt' | 'expectedCheckoutAt'>,
): Promise<boolean> {
  return transaction((tx) =>
    hasRoomIntervalConflict(
      tx,
      roomId,
      { start: booking.expectedCheckinAt, end: booking.expectedCheckoutAt },
      new Date(),
    ),
  );
}

/** Audit rows that belong to exactly this booking, not to any other row of the same action. */
async function releasedAuditsFor(db: Database, bookingId: number) {
  const rows = await db.auditLog.findMany({
    where: { action: 'BOOKING_HOLD_RELEASED', entityType: 'room_bookings' },
    orderBy: { id: 'asc' },
  });
  return rows.filter(
    (row) => (row.entityKey as { id?: number } | null)?.id === bookingId,
  );
}

async function readStatus(db: Database, bookingId: number) {
  const booking = await db.roomBooking.findUniqueOrThrow({ where: { id: bookingId } });
  return booking.status;
}

test('the hold expiry sweep releases due holds on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  assert.equal(
    await db.employee.count(),
    0,
    'Integration target must be freshly migrated and empty',
  );
  assert.equal(await db.roomBooking.count(), 0);

  const roomA = await createSweepRoom(db, 'T801');
  const roomB = await createSweepRoom(db, 'T802');

  const firstDue = await seedBooking(db, {
    roomId: roomA.id,
    phone: '84900008001',
    status: 'HELD',
    startsAgoMinutes: 180,
  });
  const secondDue = await seedBooking(db, {
    roomId: roomA.id,
    phone: '84900008002',
    status: 'HELD',
    startsAgoMinutes: 120,
  });
  const otherRoomDue = await seedBooking(db, {
    roomId: roomB.id,
    phone: '84900008003',
    status: 'HELD',
    startsAgoMinutes: 240,
  });
  const insideGrace = await seedBooking(db, {
    roomId: roomA.id,
    phone: '84900008004',
    status: 'HELD',
    startsAgoMinutes: 10,
  });
  const checkedIn = await seedBooking(db, {
    roomId: roomA.id,
    phone: '84900008005',
    status: 'CHECKED_IN',
    startsAgoMinutes: 180,
  });
  const cancelled = await seedBooking(db, {
    roomId: roomA.id,
    phone: '84900008006',
    status: 'CANCELLED',
    startsAgoMinutes: 180,
  });
  const alreadyNoShow = await seedBooking(db, {
    roomId: roomB.id,
    phone: '84900008007',
    status: 'NO_SHOW',
    startsAgoMinutes: 180,
  });
  const activeRental = await db.roomRental.create({
    data: {
      roomId: roomA.id,
      roomBookingId: checkedIn.id,
      contactName: 'Sweep 84900008005',
      phone: '84900008005',
      guestCount: 2,
      checkedInAt: checkedIn.expectedCheckinAt,
      expectedCheckoutAt: checkedIn.expectedCheckoutAt,
      hourlyRate: 60_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 15,
    },
  });

  // --- 1. Due holds become NO_SHOW across rooms; a hold inside its grace stays held ---
  assert.equal(await releaseExpiredRoomBookings(), 3);
  assert.equal(await readStatus(db, firstDue.id), 'NO_SHOW');
  assert.equal(await readStatus(db, secondDue.id), 'NO_SHOW');
  assert.equal(await readStatus(db, otherRoomDue.id), 'NO_SHOW');

  // --- 2. Never touched: inside grace, checked in with its active rental, cancelled, no-show ---
  assert.equal(await readStatus(db, insideGrace.id), 'HELD');
  assert.equal(await readStatus(db, checkedIn.id), 'CHECKED_IN');
  assert.equal(await readStatus(db, cancelled.id), 'CANCELLED');
  assert.equal(await readStatus(db, alreadyNoShow.id), 'NO_SHOW');
  assert.equal(
    (await db.roomRental.findUniqueOrThrow({ where: { id: activeRental.id } })).checkedOutAt,
    null,
    'an active rental survives the sweep',
  );

  // --- 3. Exactly one BOOKING_HOLD_RELEASED audit per release, written as the system ---
  for (const releasedBooking of [firstDue, secondDue, otherRoomDue]) {
    const audits = await releasedAuditsFor(db, releasedBooking.id);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].employeeId, null);
    const details = audits[0].details as {
      before?: unknown;
      after?: unknown;
      holdGraceMinutes?: number;
      holdDeadline?: string;
    } | null;
    assert.deepEqual(details?.before, { status: 'HELD' });
    assert.deepEqual(details?.after, { status: 'NO_SHOW' });
    assert.equal(details?.holdGraceMinutes, 45);
    // The deadline is the booked start plus the configured grace, not the start itself.
    assert.equal(
      details?.holdDeadline,
      new Date(
        releasedBooking.expectedCheckinAt.getTime() + 45 * MINUTE_MS,
      ).toISOString(),
    );
  }
  for (const untouched of [insideGrace, checkedIn, cancelled, alreadyNoShow]) {
    assert.equal((await releasedAuditsFor(db, untouched.id)).length, 0);
  }

  // --- 4. The released interval is free again; the checked-in stay and the inside-grace hold
  // still block theirs ---
  assert.equal(
    await blocksItsInterval(roomB.id, otherRoomDue),
    false,
    'a released hold no longer blocks its interval',
  );
  assert.equal(
    await blocksItsInterval(roomA.id, checkedIn),
    true,
    'a checked-in stay and its open rental still block their interval',
  );
  assert.equal(
    await blocksItsInterval(roomA.id, insideGrace),
    true,
    'a hold inside its grace still blocks its interval',
  );

  // --- 5. A second run changes nothing and writes no further audit ---
  assert.equal(await releaseExpiredRoomBookings(), 0);
  assert.equal(await readStatus(db, firstDue.id), 'NO_SHOW');
  assert.equal(await readStatus(db, insideGrace.id), 'HELD');
  assert.equal((await releasedAuditsFor(db, firstDue.id)).length, 1);
  assert.equal((await releasedAuditsFor(db, secondDue.id)).length, 1);
  assert.equal((await releasedAuditsFor(db, otherRoomDue.id)).length, 1);
  assert.equal(await db.roomBooking.count({ where: { status: 'NO_SHOW' } }), 4);

  // --- 6. The sweep reads the configured grace, exactly like lazy expiry ---
  const configured = await seedBooking(db, {
    roomId: roomA.id,
    phone: '84900008008',
    status: 'HELD',
    startsAgoMinutes: 180,
  });
  await db.systemSetting.upsert({
    where: { key: BOOKING_HOLD_GRACE_SETTING_KEY },
    create: { key: BOOKING_HOLD_GRACE_SETTING_KEY, value: '240' },
    update: { value: '240' },
  });
  try {
    assert.equal(await releaseExpiredRoomBookings(), 0);
    assert.equal(await readStatus(db, configured.id), 'HELD');
    assert.equal((await releasedAuditsFor(db, configured.id)).length, 0);
  } finally {
    await db.systemSetting.delete({ where: { key: BOOKING_HOLD_GRACE_SETTING_KEY } });
  }
  assert.equal(await releaseExpiredRoomBookings(), 1);
  assert.equal(await readStatus(db, configured.id), 'NO_SHOW');
  assert.equal((await releasedAuditsFor(db, configured.id)).length, 1);
});
