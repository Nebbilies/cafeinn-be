import assert from "node:assert/strict";
import test from "node:test";
import type { Transaction } from "../src/database/transaction.ts";
import { affectedGuestEmails, assertPublicationCapacity, cancelUnadmitted } from "../src/modules/event-schedules/schedule-booking-impact.ts";
import { findMetricPrograms } from "../src/modules/operational-metrics/operational-metrics.repository.ts";

test("replacement capacity must cover arrivals and can release unadmitted holds", async () => {
  const now = new Date("2027-12-20T19:00:00Z");
  const tx = {
    $queryRaw: async () => [{ eventId: 7, arrived: "3", held: "4" }],
  } as unknown as Transaction;
  await assert.rejects(assertPublicationCapacity(tx, 7, 2, now), { code: "EVENT_CAPACITY_BELOW_ARRIVALS", status: 409 });
  await assertPublicationCapacity(tx, 7, 3, now);
});

test("expired holds are excluded, and cancellation preserves check-in history", async () => {
  const now = new Date("2027-12-20T19:00:00Z");
  const future = new Date("2027-12-20T19:15:00Z");
  const checkIns = [{ guestCount: 2 }];
  const bookings = [
    { id: 1, status: "HELD", holdUntil: now, email: "expired@example.test", guestCount: 2 },
    { id: 2, status: "PARTIALLY_ARRIVED", holdUntil: future, email: "partial@example.test", guestCount: 4, eventAttendance: { eventCheckIns: checkIns } },
    { id: 3, status: "HELD", holdUntil: future, email: "active@example.test", guestCount: 1 },
    { id: 4, status: "PARTIALLY_ARRIVED", holdUntil: now, email: "expired-partial@example.test", guestCount: 4, eventAttendance: { eventCheckIns: checkIns } },
  ];
  const updated: number[] = [];
  const audited: { admittedGuestCount: number; cancelledGuestCount: number }[] = [];
  const tx = {
    eventBooking: {
      findMany: async ({ where }: { where: {
        OR?: { status: string | { in: string[] }; holdUntil?: { gt: Date } }[];
        status: { in: string[] }; holdUntil?: { gt: Date };
      } }) => bookings.filter((booking) => (where.OR ?? [where]).some(({ status, holdUntil }) => (
        (typeof status === "string" ? booking.status === status : status.in.includes(booking.status)) &&
        (!holdUntil || booking.holdUntil > holdUntil.gt)
      ))),
      update: async ({ where, data }: { where: { id: number }; data: { status: string } }) => {
        assert.equal(data.status, "CANCELLED");
        updated.push(where.id);
      },
    },
    auditLog: { create: async ({ data }: { data: { details: typeof audited[number] } }) =>
      audited.push(data.details) },
  } as unknown as Transaction;

  assert.deepEqual(await affectedGuestEmails(tx, 7, now), ["partial@example.test", "active@example.test"]);
  assert.deepEqual(await cancelUnadmitted(tx, 7, 4, "EVENT_CANCELLED", now), ["partial@example.test", "active@example.test"]);
  assert.deepEqual(updated, [2, 3]);
  assert.deepEqual(checkIns, [{ guestCount: 2 }]);
  assert.deepEqual(audited.map(({ admittedGuestCount, cancelledGuestCount }) =>
    [admittedGuestCount, cancelledGuestCount]), [[2, 2], [0, 1]]);
});

test("admission reporting selects cancelled events when they have recorded arrivals", async () => {
  const start = new Date("2027-12-20T00:00:00Z");
  const end = new Date("2027-12-21T00:00:00Z");
  const tx = {
    program: { findMany: async ({ where }: { where: Record<string, unknown> }) => {
      assert.deepEqual((where.AND as { OR: unknown[] }[] | undefined)?.[1]?.OR, [
        { status: "PUBLISHED" },
        { status: "CANCELLED", specialEvent: { is: {
          eventAttendances: { some: { eventCheckIns: { some: { createdAt: { lt: end } } } } },
        } } },
      ]);
      return [];
    } },
  } as unknown as Transaction;
  await findMetricPrograms(tx, { start, end }, []);
});
