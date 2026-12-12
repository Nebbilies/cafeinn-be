import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { programSnapshot, type DraftSlot } from "../src/modules/event-schedules/event-schedules.schema.ts";
import { scheduleChecks } from "../src/modules/event-schedules/utils/schedule-checklist.ts";
import { bookingAllowedFor } from "../src/modules/programs/programs.public.ts";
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

test("schedule routes enforce session, origin and input boundaries and publish their contracts", async (context) => {
  const base = await serve(createApp(), context);
  const staffPath = base + "/api/v1/programs/1/schedule-versions";
  const anonymous = await fetch(staffPath);
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), {
    error: { code: "SESSION_REQUIRED", message: "Sign in with an active staff account to continue." },
  });
  const foreign = await fetch(staffPath, { method: "POST", headers: { origin: "https://example.test" } });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).error.code, "ORIGIN_REJECTED");
  const invalid = await fetch(staffPath + "/0/checklist", {
    headers: { cookie: "cafeinn_session=" + "a".repeat(64) },
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: { code: "INVALID_INPUT", message: "Check the schedule request fields and try again." } });
  const invalidPublic = await fetch(base + "/api/v1/public/programs/0/schedule");
  assert.equal(invalidPublic.status, 400);
  const malformed = await fetch(staffPath, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: { code: "INVALID_INPUT", message: "Send a valid JSON request body." } });

  const api = await (await fetch(base + "/api-docs.json")).json();
  const route = "/api/v1/programs/{programId}/schedule-versions";
  assert.deepEqual(api.paths[route].get.parameters.map((param: { name: string }) => param.name), ["programId", "page", "pageSize"]);
  assert.ok(api.paths[route + "/{versionId}/draft"].put.requestBody.content["application/json"]);
  assert.ok(api.paths[route + "/{versionId}/checklist"].get.responses["200"]);
  assert.deepEqual(api.paths["/api/v1/public/programs/{programId}/schedule"].get.security, []);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
