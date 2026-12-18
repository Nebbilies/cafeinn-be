import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { getPublicProgram } from "../src/modules/programs/public-programs.service.ts";
import type { ProgramKind, ProgramStatus } from "../src/generated/prisma/enums.ts";
import { serve } from "./support/http-fixture.ts";
import { programTestDatabaseUrl } from "./support/program-test-database.ts";

process.env.DATABASE_URL = programTestDatabaseUrl(process.env.PROGRAM_TEST_DATABASE_URL);

test("public lookup hides drafts and reports real seat usage while old direct links remain accessible", async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);
  assert.equal(await db.program.count(), 0, "Use an empty isolated program test database");
  const area = await db.serviceArea.create({ data: { name: "Lookup venue", kind: "ACOUSTIC", status: "ACTIVE" } });
  const draftArea = await db.serviceArea.create({ data: { name: "Unpublished venue", kind: "ACOUSTIC", status: "ACTIVE" } });
  const startsAt = new Date("2030-05-08T00:00:00+07:00");
  const endsAt = new Date("2030-05-08T02:00:00+07:00");
  async function fixture(name: string, status: ProgramStatus, published: boolean, kind: ProgramKind = "RECURRING", ended = false) {
    const program = await db.program.create({ data: {
      name, status, kind, areaId: area.id, description: "Public note",
      startsAt: ended ? new Date("2020-01-01T00:00:00Z") : startsAt,
      endsAt: ended ? new Date("2020-01-01T02:00:00Z") : endsAt,
      ...(kind === "SPECIAL" && { specialEvent: { create: {
        capacityLimit: 8, surchargePerPerson: 50000, holdMinutes: 30,
        registrationDeadline: startsAt, cancellationDeadline: startsAt,
      } } }),
    } });
    if (!published) return program;
    const version = await db.scheduleVersion.create({ data: { programId: program.id, version: 1, status: "PUBLISHED" } });
    return db.program.update({ where: { id: program.id }, data: { publishedScheduleVersionId: version.id } });
  }
  const special = await fixture("Lookup 100% Acoustic", "PUBLISHED", true, "SPECIAL");
  const recurring = await fixture("Lookup recurring", "PUBLISHED", true);
  const cancelled = await fixture("Lookup cancelled", "CANCELLED", true, "SPECIAL");
  const draft = await fixture("Lookup private", "DRAFT", false);
  const privateCancellation = await fixture("Lookup private cancellation", "CANCELLED", false);
  const old = await fixture("Lookup old", "PUBLISHED", true, "SPECIAL", true);
  await db.scheduleVersion.update({
    where: { id: special.publishedScheduleVersionId! },
    data: { snapshot: { musicCutoff: null, program: {
      name: special.name, description: "Description at publication", areaId: area.id,
      kind: "SPECIAL", startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
      specialEvent: {
        capacityLimit: 8, surchargePerPerson: 50000, holdMinutes: 30,
        registrationDeadline: startsAt.toISOString(), cancellationDeadline: startsAt.toISOString(),
      },
    } } },
  });
  const draftVersion = await db.scheduleVersion.create({ data: { programId: special.id, version: 2, status: "DRAFT" } });
  for (const [scheduleVersionId, stageName] of [[special.publishedScheduleVersionId!, "Visible Artist"], [draftVersion.id, "Hidden Artist"]] as const) {
    const artist = await db.artist.create({ data: {
      stageName, email: `artist-${scheduleVersionId}@example.test`, kind: "SOLO", status: "ACTIVE",
    } });
    await db.scheduleSlot.create({ data: {
      scheduleVersionId, startsAt, endsAt, kind: "PERFORMANCE", stage: "Main", content: stageName,
      artistAssignments: { create: { artistId: artist.id, status: "PARTICIPATING" } },
    } });
  }
  const publishedArtist = await db.artist.findFirstOrThrow({ where: { stageName: "Visible Artist" } });
  await db.scheduleSlot.create({ data: {
    scheduleVersionId: special.publishedScheduleVersionId!, startsAt, endsAt, kind: "PERFORMANCE", stage: "Second stage",
    artistAssignments: { create: { artistId: publishedArtist.id, status: "PARTICIPATING" } },
  } });
  await db.program.update({ where: { id: special.id }, data: { areaId: draftArea.id } });
  const booking = await db.eventBooking.create({ data: {
    specialEventId: special.id, guestCount: 5, channel: "ONLINE", contactName: "Private name",
    status: "PARTIALLY_ARRIVED", holdUntil: startsAt,
  } });
  await db.eventAttendance.create({ data: {
    specialEventId: special.id, eventBookingId: booking.id,
    eventCheckIns: { create: [{ guestCount: 1 }, { guestCount: 1 }] },
  } });
  await db.eventAttendance.create({ data: {
    specialEventId: special.id, contactName: "Walk-in", phone: "0900000000",
    eventCheckIns: { create: { guestCount: 1 } },
  } });

  const base = await serve(createApp(), context) + "/api/v1/public/programs";
  async function read(suffix: string) {
    const response = await fetch(base + suffix);
    assert.equal(response.status, 200, suffix);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }
  const page = await read("?search=Lookup&fromDate=2030-05-08&toDate=2030-05-08");
  assert.deepEqual(page.items.map(({ id }: { id: number }) => id), [special.id, recurring.id, cancelled.id]);
  assert.deepEqual(page.items.map(({ artistNames }: { artistNames: string[] }) => artistNames), [["Visible Artist"], [], []]);
  assert.equal((await read("?search=Lookup&toDate=2030-05-07")).pagination.totalItems, 0);
  const beyond = await read("?search=Lookup&page=4&pageSize=1");
  assert.deepEqual(beyond, { items: [], pagination: { page: 4, pageSize: 1, totalItems: 3, totalPages: 3 } });
  assert.equal((await read("?search=Visible%20Artist")).items[0].id, special.id);
  assert.equal((await read("?search=Hidden%20Artist")).items.length, 0);
  assert.equal((await read("?search=%25")).items[0].id, special.id);
  assert.equal((await read("?search=_")).items.length, 0);

  const detail = await read(`/${special.id}`);
  assert.deepEqual(detail.availability, { capacity: 8, arrived: 3, held: 3, remaining: 2 });
  assert.equal(detail.bookingAllowed, true);
  assert.equal(detail.description, "Description at publication");
  assert.equal(detail.venueName, "Lookup venue");
  assert.equal(detail.slots[0].content, "Visible Artist");
  assert.deepEqual(detail.slots[0].artists, ["Visible Artist"]);
  assert.doesNotMatch(JSON.stringify(detail), /Private name|revision|invitationId/);
  assert.deepEqual((await getPublicProgram(special.id, startsAt)).availability, { capacity: 8, arrived: 3, held: 0, remaining: 5 });
  await db.specialEvent.update({ where: { programId: special.id }, data: { capacityLimit: 6 } });
  assert.equal((await read(`/${special.id}`)).registrationClosedReason, "FULL");
  await db.program.update({ where: { id: special.id }, data: { scheduleDisruptedAt: new Date() } });
  const updating = await read(`/${special.id}`);
  assert.equal(updating.registrationClosedReason, "UPDATING");
  assert.deepEqual(updating.slots, []);
  assert.deepEqual((await read("?search=Lookup%20100")).items[0].artistNames, []);
  assert.equal((await read("?search=Visible%20Artist")).items.length, 0);

  for (const id of [draft.id, privateCancellation.id, 99999]) {
    const response = await fetch(`${base}/${id}`);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "PUBLIC_PROGRAM_NOT_FOUND");
  }
  const recurringDetail = await read(`/${recurring.id}`);
  assert.equal(recurringDetail.bookingAllowed, false);
  assert.equal(recurringDetail.surchargePerPerson, 0);
  assert.equal(recurringDetail.availability, null);
  const cancelledDetail = await read(`/${cancelled.id}`);
  assert.equal(cancelledDetail.publicationState, "CANCELLED");
  assert.equal(cancelledDetail.bookingAllowed, false);
  assert.equal(cancelledDetail.registrationClosedReason, "CANCELLED");
  const oldDetail = await read(`/${old.id}`);
  assert.equal(oldDetail.bookingAllowed, false);
  assert.equal(oldDetail.registrationClosedReason, "ENDED");
  assert.equal(oldDetail.description, "Public note");
  assert.equal((await db.eventBooking.findUniqueOrThrow({ where: { id: booking.id } })).status, "PARTIALLY_ARRIVED");
});
