import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/common/api-error.ts";
import type { Transaction } from "../src/database/transaction.ts";
import {
  lockAreas,
  requireAcousticArea,
} from "../src/modules/tables/tables.public.ts";
import {
  assertProgramAvailability,
  lockProgramContext,
} from "../src/modules/programs/programs.public.ts";

function fakeAreaTx(
  row: {
    id: number;
    kind: "ACOUSTIC" | "REGULAR";
    status: "ACTIVE" | "INACTIVE";
    deletedAt: Date | null;
  } | null,
) {
  return {
    serviceArea: {
      findUnique: async () => row,
    },
  } as unknown as Transaction;
}

test("requireAcousticArea allows active non-deleted acoustic areas and rejects missing or unavailable areas", async () => {
  await requireAcousticArea(
    fakeAreaTx({ id: 1, kind: "ACOUSTIC", status: "ACTIVE", deletedAt: null }),
    1,
  );

  await assert.rejects(
    () => requireAcousticArea(fakeAreaTx(null), 99),
    (error) =>
      error instanceof ApiError &&
      error.status === 404 &&
      error.code === "AREA_NOT_FOUND",
  );

  for (const unavailable of [
    { id: 2, kind: "REGULAR", status: "ACTIVE", deletedAt: null } as const,
    { id: 3, kind: "ACOUSTIC", status: "INACTIVE", deletedAt: null } as const,
    {
      id: 4,
      kind: "ACOUSTIC",
      status: "ACTIVE",
      deletedAt: new Date("2026-12-08T00:00:00.000Z"),
    } as const,
  ]) {
    await assert.rejects(
      () => requireAcousticArea(fakeAreaTx(unavailable), unavailable.id),
      (error) =>
        error instanceof ApiError &&
        error.status === 422 &&
        error.code === "AREA_UNAVAILABLE",
    );
  }
});

test("lockAreas locks unique area IDs in ascending numeric order on the caller transaction", async () => {
  const lockedIds: number[][] = [];
  const queries: string[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push(strings.join("?"));
      lockedIds.push((values[0] as { values: number[] }).values);
      return [];
    },
  } as unknown as Transaction;

  await lockAreas(tx, [10, 2, 10, 1]);
  assert.equal(queries.length, 1);
  assert.equal(
    queries[0],
    "SELECT id FROM service_areas WHERE id IN (?) ORDER BY id FOR UPDATE",
  );
  assert.deepEqual(lockedIds[0], [1, 2, 10]);

  lockedIds.length = 0;
  await lockAreas(tx, []);
  assert.deepEqual(lockedIds, []);
});

test("lockProgramContext locks unique areas ascending before locking the program in the caller transaction", async () => {
  const operations: string[] = [];
  const programRow = {
    id: 7,
    areaId: 12,
    specialEvent: null,
  };
  const tx = {
    program: {
      findUnique: async () => {
        operations.push("findProgram:7");
        return programRow;
      },
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes("FROM service_areas")) {
        for (const areaId of (values[0] as { values: number[] }).values) {
          operations.push(`lockArea:${areaId}`);
        }
      } else if (sql.includes("FROM programs")) {
        operations.push(`lockProgram:${values[0]}`);
      }
      return [];
    },
  } as unknown as Transaction;

  const locked = await lockProgramContext(tx, 7, 3);
  assert.equal(locked.id, 7);
  assert.deepEqual(operations, [
    "findProgram:7",
    "lockArea:3",
    "lockArea:12",
    "lockProgram:7",
    "findProgram:7",
  ]);
});

test("assertProgramAvailability delegates acoustic area checks to the tables seam", async () => {
  const tx = fakeAreaTx({
    id: 5,
    kind: "REGULAR",
    status: "ACTIVE",
    deletedAt: null,
  });
  await assert.rejects(
    () =>
      assertProgramAvailability(tx, {
        areaId: 5,
        startsAt: new Date("2026-12-01T12:00:00.000Z"),
        endsAt: new Date("2026-12-01T14:00:00.000Z"),
      }),
    (error) =>
      error instanceof ApiError &&
      error.status === 422 &&
      error.code === "AREA_UNAVAILABLE",
  );
});
