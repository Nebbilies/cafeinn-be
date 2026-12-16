import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_UNSIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import { getPrisma, disconnectDatabase } from "../src/database/prisma.ts";
import type { Transaction } from "../src/database/transaction.ts";
import type { StoredVersion } from "../src/modules/event-schedules/event-schedules.repository.ts";
import { programSnapshot, type DraftSlot } from "../src/modules/event-schedules/event-schedules.schema.ts";
import {
  MAX_SCHEDULE_DRAFT_BODY_BYTES, MAX_SCHEDULE_SLOT_CONTENT_LENGTH, MAX_SCHEDULE_SLOTS, MAX_SCHEDULE_STAGE_LENGTH,
} from "../src/modules/event-schedules/constants/event-schedule-limits.constants.ts";
import { scheduleChecks } from "../src/modules/event-schedules/utils/schedule-checklist.ts";
import { scheduleEmail } from "../src/modules/event-schedules/utils/schedule-email.ts";
import { slotsForReplacement } from "../src/modules/event-schedules/utils/schedule-snapshot.ts";
import { bookingAllowedFor } from "../src/modules/programs/programs.public.ts";
import { MAX_PROGRAM_NAME_LENGTH } from "../src/modules/programs/constants/program-limits.constants.ts";
import { expectForeignOriginRejected, expectStaffSessionRequired, openApiParameters } from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";
import { cloudinaryStore } from "../src/modules/images/cloudinary-store.ts";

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

test("even a full schedule with maximum UTF-8 notes fits in a TEXT email summary", () => {
  const stage = "場".repeat(MAX_SCHEDULE_STAGE_LENGTH);
  const note = "音".repeat(MAX_SCHEDULE_SLOT_CONTENT_LENGTH);
  const name = "楽".repeat(MAX_PROGRAM_NAME_LENGTH);
  const slotDuration = (Date.parse(end) - Date.parse(start)) / MAX_SCHEDULE_SLOTS;
  const slots = Array.from({ length: MAX_SCHEDULE_SLOTS }, (_, index): DraftSlot => ({
    ...slot, stage, kind: "PERFORMANCE", content: note,
    startsAt: new Date(Date.parse(start) + index * slotDuration).toISOString(),
    endsAt: new Date(Date.parse(start) + (index + 1) * slotDuration).toISOString(),
  }));
  const body = scheduleEmail({ ...snapshot, program: { ...snapshot.program, name } }, slots);
  assert.ok(Buffer.byteLength(body, "utf8") <= 65_535);
  assert.deepEqual(body.split("\n"), [
    name,
    ...slots.map(({ startsAt, endsAt }) => `${startsAt} | ${endsAt} | ${stage} | PERFORMANCE`),
  ]);
});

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

test("a first slot before the program start is outside the program without a stage overlap", () => {
  const report = scheduleChecks(snapshot, [{ ...slot, startsAt: "2027-12-20T18:45:00+07:00" }], undefined);
  assert.ok(report.some(({ code, status }) => code === "SLOT_OUTSIDE_PROGRAM" && status === "FAIL"));
  assert.ok(!report.some(({ code }) => code === "STAGE_TIME_CONFLICT"));
  const leadingGap = scheduleChecks(snapshot, [{ ...slot, startsAt: middle }], undefined);
  assert.ok(leadingGap.some(({ code }) => code === "SCHEDULE_GAP"));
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

async function serveScheduleVersion(
  context: TestContext, version: { id: number; status: string; version?: number }, revision = 1,
  options: {
    programStatus?: string; newer?: { id: number; status: string; version: number };
    publicationFixture?: object;
  } = {},
) {
  const program = {
    ...snapshot.program, id: 1, status: options.programStatus ?? "PUBLISHED",
    startsAt: new Date(start), endsAt: new Date(end), specialEvent: null,
    publishedScheduleVersionId: null, revision,
  };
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
    program: { findUnique: async () => program, findMany: async () => [], update: async () => program },
    scheduleVersion: {
      findFirst: async ({ where }: { where: { id?: number; status?: string } }) =>
        [options.newer, version].find((row) => row &&
        (where.id === undefined || row.id === where.id) &&
        (where.status === undefined || row.status === where.status)) ?? null,
      update: async () => { version.status = "PUBLISHED"; },
      updateMany: async () => ({ count: 2 }),
    },
    auditLog: { findMany: async () => [], create: async () => ({}) },
    serviceArea: { findUnique: async () => ({ kind: "ACOUSTIC", status: "ACTIVE", deletedAt: null }) },
    systemSetting: { findUnique: async () => null },
    artistInvitation: { findMany: async () => [] },
  };
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2027-12-20T10:00:00Z") });
  const client = getPrisma("mysql://user:password@127.0.0.1:3306/unused");
  Object.defineProperty(client, "$transaction", {
    value: async (run: (value: Transaction) => Promise<unknown>) =>
      run({ ...tx, ...options.publicationFixture } as unknown as Transaction),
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

test("checklist shows why a cancelled program cannot publish even before its end", async (context) => {
  const version = { id: 1, status: "FINALIZED", snapshot,
    scheduleSlots: [{ ...slot, startsAt: new Date(start), endsAt: new Date(end), artistAssignments: [] }] };
  const { url, headers } = await serveScheduleVersion(context, version, 1, { programStatus: "CANCELLED" });
  const checklist = await fetch(url + "/checklist", { headers });
  assert.equal(checklist.status, 200);
  const result = await checklist.json();
  assert.equal(result.canPublish, false);
  assert.ok(result.items.some((item: { code: string; status: string }) =>
    item.code === "PROGRAM_NOT_ELIGIBLE" && item.status === "FAIL"));
  const publish = await fetch(url + "/publish", {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ programRevision: 1 }),
  });
  assert.equal(publish.status, 409);
  assert.equal((await publish.json()).error.code, "PROGRAM_NOT_ELIGIBLE");
});

test("a newer draft leaves the previous finalized version publishable until the newer version finalizes", async (context) => {
  const version = { id: 1, programId: 1, version: 1, status: "FINALIZED", snapshot,
    scheduleSlots: [{ ...slot, startsAt: new Date(start), endsAt: new Date(end), artistAssignments: [] }] };
  const newer = { id: 2, version: 2, status: "DRAFT" };
  const { url, headers } = await serveScheduleVersion(context, version, 1, { newer });
  const first = await fetch(url + "/checklist", { headers });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).canPublish, true);
  newer.status = "FINALIZED";
  const stale = await fetch(url + "/checklist", { headers });
  assert.equal(stale.status, 200);
  assert.equal((await stale.json()).canPublish, false);
  const publish = await fetch(url + "/publish", {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ programRevision: 1 }),
  });
  assert.equal(publish.status, 409);
  assert.equal((await publish.json()).error.code, "SCHEDULE_VERSION_LOCKED");
});

test("publication releases each omitted commitment across superseded versions and preserves retained commitments", async (context) => {
  const artistLocks: unknown[] = [];
  const released: number[] = [];
  const proposals = [8, 9, 10].map((id) => ({
    id, programId: 1, artistId: id, status: "ACCEPTED", commitmentReleasedAt: null,
    startsAt: new Date(start), endsAt: new Date(end),
    artist: { email: `artist${id}@example.test`, status: "ACTIVE", deletedAt: null },
  }));
  const version = {
    id: 1, programId: 1, version: 3, status: "FINALIZED", reason: "Replace the previous schedule",
    snapshot, createdAt: new Date(start), updatedAt: new Date(start),
    scheduleSlots: [{
      ...slot, kind: "PERFORMANCE", startsAt: new Date(start), endsAt: new Date(end),
      artistAssignments: [{ artistId: 8, invitationId: 8, invitation: proposals[0], status: "PARTICIPATING",
        artist: { stageName: "Retained performer", email: "artist8@example.test" } }],
    }],
  };
  const { url, headers } = await serveScheduleVersion(context, version, 1, {
    newer: { id: 2, version: 4, status: "DRAFT" },
    publicationFixture: {
      $queryRaw: async (query: TemplateStringsArray, ...params: unknown[]) => {
        if (query.join("").includes("FROM artists ")) artistLocks.push(params[0]);
        return [{ id: 1 }];
      },
      systemSetting: { findUnique: async () => ({ value: "22:00" }) },
      artistAssignment: {
        findFirst: async () => null,
        findMany: async ({ where }: { where: {
          invitationId: { notIn: number[] };
          scheduleSlot: { scheduleVersion: { programId: number; id: { not: number }; status: { in: string[] } } };
        } }) => {
          assert.deepEqual(where.scheduleSlot.scheduleVersion, {
            programId: 1, id: { not: 1 }, status: { in: ["FINALIZED", "PUBLISHED"] },
          });
          assert.deepEqual(where.invitationId.notIn, [8]);
          return [9, 10, 9].map((invitationId) => ({ invitationId }));
        },
      },
      artistInvitation: {
        findMany: async ({ where }: { where: { id: { in: number[] } } }) =>
          proposals.filter(({ id }) => where.id.in.includes(id)),
        findFirst: async ({ where }: { where: { id: number | object } }) =>
          proposals.find(({ id }) => id === where.id) ?? null,
        update: async ({ where }: { where: { id: number } }) => {
          assert.ok(artistLocks.includes(where.id));
          released.push(where.id);
        },
      },
      eventScheduleNotification: { createMany: async () => ({ count: 1 }), findMany: async () => [] },
    },
  });
  const response = await fetch(url + "/publish", {
    method: "POST", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ programRevision: 1 }),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.version.status, "PUBLISHED");
  assert.deepEqual(artistLocks, [8, 9, 10]);
  assert.deepEqual(released, [9, 10]);
});

test("draft detail reports pending only when the assignment has an unanswered proposal", async (context) => {
  const artistAssignments = [
    { artistId: 2, invitationId: null, invitation: null, status: "PENDING",
      artist: { stageName: "Legacy performer", email: "legacy@example.test" } },
    { artistId: 3, invitationId: 5, status: "PENDING",
      invitation: { status: "PENDING", responseDeadline: new Date("2027-12-20T11:00:00Z"), commitmentReleasedAt: null },
      artist: { stageName: "Invited performer", email: "invited@example.test" } },
  ];
  const version = {
    id: 1, version: 1, reason: null, snapshot, status: "DRAFT",
    createdAt: new Date(start), updatedAt: new Date(start),
    scheduleSlots: [{ ...slot, kind: "PERFORMANCE", startsAt: new Date(start), endsAt: new Date(end), artistAssignments }],
  };
  const { url, headers } = await serveScheduleVersion(context, version);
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
  const version = {
    id: 1, version: 1, reason: null, snapshot: legacySnapshot, status: "DRAFT",
    createdAt: new Date(start), updatedAt: new Date(start),
    scheduleSlots: [{ ...slot, startsAt: new Date(start), endsAt: new Date(end), artistAssignments: [] }],
  };
  const { url, headers } = await serveScheduleVersion(context, version);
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

test("only draft saves accept large schedules up to their documented body limit", async (context) => {
  const base = await serve(createApp(), context);
  const staffPath = "/api/v1/programs/1/schedule-versions";
  const draftPath = staffPath + "/1/draft";
  const content = "\u0001".repeat(MAX_SCHEDULE_SLOT_CONTENT_LENGTH);
  const body = JSON.stringify({
    programRevision: 1,
    snapshot,
    slots: Array.from({ length: MAX_SCHEDULE_SLOTS }, () => ({ ...slot, content })),
  });
  assert.ok(Buffer.byteLength(body) > 1024 * 1024);
  const send = (path: string, method: string, json: string) => fetch(base + path, {
    method, headers: { "content-type": "application/json" }, body: json,
  });

  const draft = await send(draftPath, "PUT", body);
  assert.equal(draft.status, 401);
  assert.equal((await draft.json()).error.code, "SESSION_REQUIRED");
  const oversized = await send(draftPath, "PUT", body.padEnd(MAX_SCHEDULE_DRAFT_BODY_BYTES + 1));
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, "REQUEST_TOO_LARGE");
  const other = await send(staffPath, "POST", body);
  assert.equal(other.status, 413);
  assert.equal((await other.json()).error.code, "REQUEST_TOO_LARGE");
});

test("draft save binds retained intent to the authenticated account before reading or changing the program", async (context) => {
  const version = { id: 1, status: "DRAFT", snapshot, scheduleSlots: [] };
  const { url, headers } = await serveScheduleVersion(context, version, 2);
  const send = (ownerAccountId?: number, programRevision = 2) => fetch(url + "/draft", {
    method: "PUT", headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ ownerAccountId, programRevision, snapshot, slots: [] }),
  });
  const switched = await send(2);
  assert.equal(switched.status, 409);
  assert.equal((await switched.json()).error.code, "DRAFT_OWNER_CHANGED");
  const missing = await send();
  assert.equal(missing.status, 400);
  const matching = await send(1, 1);
  assert.equal(matching.status, 409);
  assert.equal((await matching.json()).error.code, "STALE_PROGRAM");
});

test("multipart draft saves check ownership before uploading and again before commit", async (context) => {
  let accountId = 1;
  let changeDuringUpload = false;
  let uploaded = 0;
  let removed = 0;
  const employee = {
    status: "ACTIVE", deletedAt: null,
    employeeRoles: [{ role: { name: "EVENT_STAFF", rolePermissions: [{ permission: { code: "events.manage" } }] } }],
  };
  const { url, headers } = await serveScheduleVersion(context, { id: 1, status: "DRAFT" }, 2, {
    publicationFixture: { authSession: {
      findUnique: async () => ({ employee: { ...employee, id: accountId }, expiresAt: new Date(Date.now() + 60_000), updatedAt: new Date() }),
      update: async () => ({}),
    } },
  });
  context.mock.method(cloudinaryStore, "upload", async (publicId: string) => {
    uploaded += 1;
    if (changeDuringUpload) accountId = 2;
    return `https://res.cloudinary.com/test/image/upload/v1/${publicId}.png`;
  });
  context.mock.method(cloudinaryStore, "remove", async () => { removed += 1; });
  Object.defineProperty(getPrisma(), "imageAsset", {
    value: { findUnique: async () => null }, configurable: true,
  });
  const send = (ownerAccountId: number) => {
    const body = new FormData();
    body.set("fields", JSON.stringify({ ownerAccountId, programRevision: 1, snapshot, slots: [] }));
    body.set("image", new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: "image/png" }), "cover.png");
    return fetch(url + "/draft", { method: "PUT", headers, body });
  };
  const mismatched = await send(2);
  assert.equal(mismatched.status, 409);
  assert.equal((await mismatched.json()).error.code, "DRAFT_OWNER_CHANGED");
  assert.deepEqual({ uploaded, removed }, { uploaded: 0, removed: 0 });

  const matching = await send(1);
  assert.equal(matching.status, 409);
  assert.equal((await matching.json()).error.code, "STALE_PROGRAM");
  assert.deepEqual({ uploaded, removed }, { uploaded: 1, removed: 1 });

  changeDuringUpload = true;
  const changed = await send(1);
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error.code, "DRAFT_OWNER_CHANGED");
  assert.deepEqual({ uploaded, removed }, { uploaded: 2, removed: 2 });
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
  const draftRequest = api.paths[route + "/{versionId}/draft"].put.requestBody;
  assert.ok(draftRequest.content["application/json"]);
  assert.ok(draftRequest.content["application/json"].schema.required.includes("ownerAccountId"));
  const multipartFields = draftRequest.content["multipart/form-data"].schema.properties.fields;
  assert.match(multipartFields.description, /required ownerAccountId/);
  assert.match(multipartFields.description, /snapshot\.program\.coverImageUrl/);
  assert.match(draftRequest.description, new RegExp(String(MAX_SCHEDULE_DRAFT_BODY_BYTES)));
  assert.ok(api.paths[route + "/{versionId}/checklist"].get.responses["200"]);
  assert.deepEqual(api.paths["/api/v1/public/programs/{programId}/schedule"].get.security, []);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
