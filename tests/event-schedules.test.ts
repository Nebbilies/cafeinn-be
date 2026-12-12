import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_UNSIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import { getPrisma, disconnectDatabase } from "../src/database/prisma.ts";
import type { Transaction } from "../src/database/transaction.ts";
import type { StoredVersion } from "../src/modules/event-schedules/event-schedules.repository.ts";
import { programSnapshot, type DraftSlot } from "../src/modules/event-schedules/event-schedules.schema.ts";
import { scheduleChecks } from "../src/modules/event-schedules/utils/schedule-checklist.ts";
import { slotsForReplacement } from "../src/modules/event-schedules/utils/schedule-snapshot.ts";
import { bookingAllowedFor } from "../src/modules/programs/programs.public.ts";
import { expectForeignOriginRejected, expectStaffSessionRequired, openApiParameters } from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const start = "2027-12-20T19:00:00+07:00";
const middle = "2027-12-20T19:30:00+07:00";
const end = "2027-12-20T20:00:00+07:00";
const snapshot = programSnapshot.parse({
  program: {
    areaId: 1, name: "Acoustic", description: "Evening program", kind: "RECURRING",
    startsAt: start, endsAt: end,
  },
  musicCutoff: null,
});
const slot: DraftSlot = {
  id: 1, kind: "PREPARATION", stage: "Main", startsAt: start, endsAt: end, assignments: [],
};

test("artist-free preparation and intentional breaks do not require a music cutoff", () => {
  const report = scheduleChecks(snapshot, [
    { ...slot, endsAt: middle },
    { ...slot, id: 2, kind: "BREAK", startsAt: middle },
  ], undefined);
  assert.equal(report.find(({ code }) => code === "MUSIC_CUTOFF")?.status, "NOT_APPLICABLE");
  assert.deepEqual(report.filter(({ status }) => status === "FAIL"), []);
});

test("soundcheck uses the earlier cutoff with millisecond precision", () => {
  const candidate = { ...snapshot, musicCutoff: "19:30" };
  const soundcheck = { ...slot, kind: "SOUNDCHECK" as const, endsAt: middle };
  const reports = [
    scheduleChecks(candidate, [soundcheck], "19:45"),
    scheduleChecks(candidate, [{ ...soundcheck, endsAt: "2027-12-20T12:30:00.001Z" }], "19:45"),
    scheduleChecks(candidate, [soundcheck], "19:29"),
    scheduleChecks(candidate, [soundcheck], undefined),
  ];
  assert.equal(reports[0].some(({ code, status }) => code === "MUSIC_CUTOFF" && status === "PASS"), true);
  for (const report of reports.slice(1, 3)) {
    assert.deepEqual(report.find(({ code }) => code === "MUSIC_CUTOFF_EXCEEDED")?.slotIds, [1]);
  }
  assert.equal(reports[3].some(({ code }) => code === "MUSIC_CUTOFF_NOT_CONFIGURED"), true);
});

test("joint artists in one slot are valid, and artist conflicts span stages", () => {
  const concert: DraftSlot = {
    ...slot, kind: "PERFORMANCE", assignments: [
      { artistId: 1, invitationId: 10 }, { artistId: 2, invitationId: 20 },
    ],
  };
  assert.deepEqual(scheduleChecks(snapshot, [concert], "20:00").filter(({ status }) => status === "FAIL"), []);
  const conflict = scheduleChecks(snapshot, [
    concert,
    { ...concert, id: 2, stage: "Side", assignments: [{ artistId: 2, invitationId: 21 }] },
    { ...slot, id: 3, stage: "MAIN", startsAt: middle },
  ], "20:00");
  assert.equal(conflict.some(({ code, artistId }) => code === "ARTIST_TIME_CONFLICT" && artistId === 2), true);
  assert.equal(conflict.some(({ code }) => code === "STAGE_TIME_CONFLICT"), true);
});

test("publication disruption gates reservations while cancelled and recurring programs stay unavailable", () => {
  const now = new Date("2027-12-20T09:00:00Z");
  const program = {
    kind: "SPECIAL" as const, status: "PUBLISHED" as const, scheduleDisruptedAt: null,
    startsAt: new Date(start), specialEvent: { registrationDeadline: new Date("2027-12-20T11:00:00Z") },
  };
  assert.equal(bookingAllowedFor(program, now), true);
  assert.equal(bookingAllowedFor({ ...program, scheduleDisruptedAt: now }, now), false);
  assert.equal(bookingAllowedFor({ ...program, status: "CANCELLED" }, now), false);
  assert.equal(bookingAllowedFor({ ...program, kind: "RECURRING" }, now), false);
});

test("a replacement keeps a legacy artist assignment that needs a new proposal", () => {
  const legacy = {
    scheduleSlots: [{ ...slot, startsAt: new Date(start), endsAt: new Date(end),
      artistAssignments: [{ artistId: 2, invitationId: null }] }],
  } as unknown as StoredVersion;
  assert.deepEqual(slotsForReplacement(legacy)[0]?.assignments, [{ artistId: 2, invitationId: null }]);
});

async function serveScheduleVersion(context: TestContext, version: object, revision = 1) {
  const program = { id: 1, areaId: 1, kind: "RECURRING", status: "PUBLISHED", endsAt: new Date(end), revision };
  const employee = {
    id: 1, status: "ACTIVE", deletedAt: null,
    employeeRoles: [{ role: { name: "EVENT_STAFF", rolePermissions: [{ permission: { code: "events.manage" } }] } }],
  };
  const tx = {
    $queryRaw: async () => [{ id: 1 }],
    authSession: {
      findUnique: async () => ({ employee, expiresAt: new Date(Date.now() + 60_000), updatedAt: new Date() }),
      update: async () => ({}),
    },
    program: { findUnique: async () => program, findMany: async () => [] },
    scheduleVersion: { findFirst: async () => version },
    auditLog: { findMany: async () => [] },
    serviceArea: { findUnique: async () => ({ kind: "ACOUSTIC", status: "ACTIVE", deletedAt: null }) },
    systemSetting: { findUnique: async () => null },
    artistInvitation: { findMany: async () => [] },
  };
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2027-12-20T10:00:00Z") });
  const client = getPrisma("mysql://user:password@127.0.0.1:3306/unused");
  Object.defineProperty(client, "$transaction", {
    value: async (run: (value: Transaction) => Promise<unknown>) => run(tx as unknown as Transaction),
    configurable: true,
  });
  context.after(disconnectDatabase);
  const url = (await serve(createApp(), context)) + "/api/v1/programs/1/schedule-versions/1";
  const headers = { cookie: "cafeinn_session=" + "a".repeat(64) };
  return { url, headers };
}

test("a passing checklist blocks both actions when the program revision is exhausted", async (context) => {
  const slotRow = { ...slot, startsAt: new Date(start), endsAt: new Date(end), artistAssignments: [] };
  const version = { id: 1, snapshot, scheduleSlots: [slotRow], status: "DRAFT" };
  const { url, headers } = await serveScheduleVersion(context, version, MAX_UNSIGNED_INT);
  for (const status of ["DRAFT", "FINALIZED"]) {
    version.status = status;
    const response = await fetch(url + "/checklist", { headers });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.canFinalize, false);
    assert.equal(result.canPublish, false);
    assert.ok(result.items.some((item: { code: string; status: string }) =>
      item.code === "PROGRAM_REVISION_LIMIT" && item.status === "FAIL"));
  }
});

test("draft detail reports pending only when the assignment has an unanswered proposal", async (context) => {
  const artistAssignments = [
    { artistId: 2, invitationId: null, invitation: null, status: "PENDING",
      artist: { stageName: "Legacy performer", email: "legacy@example.test" } },
    { artistId: 3, invitationId: 5, status: "PENDING",
      invitation: { status: "PENDING", responseDeadline: new Date("2027-12-20T11:00:00Z"), commitmentReleasedAt: null },
      artist: { stageName: "Invited performer", email: "invited@example.test" } },
  ];
  const { url, headers } = await serveScheduleVersion(context, {
    id: 1, version: 1, reason: null, snapshot, status: "DRAFT",
    createdAt: new Date(start), updatedAt: new Date(start),
    scheduleSlots: [{ ...slot, kind: "PERFORMANCE", startsAt: new Date(start), endsAt: new Date(end), artistAssignments }],
  });
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  const { slots } = await response.json();
  const assignments: { invitationId: number | null; status: string; effectiveStatus: string }[] = slots[0].assignments;
  assert.deepEqual(assignments.map(({ invitationId, status, effectiveStatus }) => [invitationId, status, effectiveStatus]), [
    [null, "NOT_PARTICIPATING", "NOT_PARTICIPATING"],
    [5, "PENDING", "PENDING"],
  ]);
});

test("a draft from a legacy program keeps its snapshot and requires a description before finalization", async (context) => {
  const legacySnapshot = { ...snapshot, program: { ...snapshot.program, description: "" } };
  const { url, headers } = await serveScheduleVersion(context, {
    id: 1, version: 1, reason: null, snapshot: legacySnapshot, status: "DRAFT",
    createdAt: new Date(start), updatedAt: new Date(start),
    scheduleSlots: [{ ...slot, startsAt: new Date(start), endsAt: new Date(end), artistAssignments: [] }],
  });
  const detail = await fetch(url, { headers });
  assert.equal(detail.status, 200);
  assert.deepEqual((await detail.json()).snapshot, legacySnapshot);

  const checklist = await fetch(url + "/checklist", { headers });
  assert.equal(checklist.status, 200);
  const result = await checklist.json();
  assert.equal(result.canFinalize, false);
  assert.ok(result.items.some((item: { code: string; status: string }) =>
    item.code === "PROGRAM_DESCRIPTION_REQUIRED" && item.status === "FAIL"));
});

test("schedule routes enforce session, origin and input boundaries and publish their contracts", async (context) => {
  const base = await serve(createApp(), context);
  const staffPath = "/api/v1/programs/1/schedule-versions";
  await expectStaffSessionRequired(base, [["GET", staffPath]], "Sign in with an active staff account to continue.");
  await expectForeignOriginRejected(base, [["POST", staffPath]]);
  const invalid = await fetch(base + staffPath + "/0/checklist", {
    headers: { cookie: "cafeinn_session=" + "a".repeat(64) },
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: { code: "INVALID_INPUT", message: "Check the schedule request fields and try again." } });
  const invalidPublic = await fetch(base + "/api/v1/public/programs/0/schedule");
  assert.equal(invalidPublic.status, 400);
  const malformed = await fetch(base + staffPath, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: { code: "INVALID_INPUT", message: "Send a valid JSON request body." } });

  const api = await (await fetch(base + "/api-docs.json")).json();
  const route = "/api/v1/programs/{programId}/schedule-versions";
  assert.deepEqual(Object.keys(openApiParameters(api.paths[route].get)), ["programId", "page", "pageSize"]);
  assert.ok(api.paths[route + "/{versionId}/draft"].put.requestBody.content["application/json"]);
  assert.ok(api.paths[route + "/{versionId}/checklist"].get.responses["200"]);
  assert.deepEqual(api.paths["/api/v1/public/programs/{programId}/schedule"].get.security, []);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
