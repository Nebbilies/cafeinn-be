import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { serve } from "./support/http-fixture.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { tablesTestDatabaseUrl } from "./support/tables-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = tablesTestDatabaseUrl(process.env.TABLES_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;

test("service-area directory reads on isolated MySQL", async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);
  // Runner requires a fresh target and never clears arbitrary preexisting data.
  assert.equal(
    await db.employee.count(),
    0,
    "Integration target must be freshly migrated and empty",
  );
  assert.equal(await db.serviceArea.count(), 0);
  assert.equal(await db.diningTable.count(), 0);

  const tablesPermission = await db.permission.create({
    data: { code: "tables.manage" },
  });
  const salesPermission = await db.permission.create({
    data: { code: "sales.manage" },
  });
  const adminRole = await db.role.create({
    data: {
      name: "ADMIN",
      rolePermissions: { create: { permissionId: tablesPermission.id } },
    },
  });
  const eventRole = await db.role.create({ data: { name: "EVENT_STAFF" } });
  const salesRole = await db.role.create({
    data: {
      name: "SALES_STAFF",
      rolePermissions: { create: { permissionId: salesPermission.id } },
    },
  });
  const password = "test-Tables-123";
  const passwordHash = await hashPassword(password);
  const [admin, event, sales] = await Promise.all(
    [
      ["tables-admin", adminRole.id],
      ["tables-event", eventRole.id],
      ["tables-sales", salesRole.id],
    ].map(([username, roleId]) =>
      db.employee.create({
        data: {
          username: String(username),
          fullName: String(username),
          email: `${username}@example.test`,
          passwordHash,
          status: "ACTIVE",
          employeeRoles: { create: { roleId: Number(roleId) } },
        },
      }),
    ),
  );

  const acoustic = await db.serviceArea.create({
    data: { name: "Acoustic Hall", kind: "ACOUSTIC", status: "ACTIVE" },
  });
  const regular = await db.serviceArea.create({
    data: { name: "Regular Corner", kind: "REGULAR", status: "ACTIVE" },
  });
  const inactive = await db.serviceArea.create({
    data: { name: "Closed Room", kind: "REGULAR", status: "INACTIVE" },
  });
  const removed = await db.serviceArea.create({
    data: {
      name: "Removed Zone",
      kind: "ACOUSTIC",
      status: "INACTIVE",
      deletedAt: new Date("2026-12-01T00:00:00.000Z"),
    },
  });

  await db.diningTable.createMany({
    data: [
      { areaId: acoustic.id, code: "A1", seats: 2, status: "ACTIVE", occupancy: "VACANT" },
      { areaId: acoustic.id, code: "A2", seats: 4, status: "ACTIVE", occupancy: "OCCUPIED" },
      { areaId: acoustic.id, code: "A3", seats: 6, status: "INACTIVE", occupancy: "VACANT" },
      { areaId: acoustic.id, code: "A9", seats: 2, status: "INACTIVE", occupancy: "VACANT", deletedAt: new Date("2026-12-01T00:00:00.000Z") },
      { areaId: regular.id, code: "B1", seats: 2, status: "ACTIVE", occupancy: "VACANT" },
      { areaId: regular.id, code: "B2", seats: 4, status: "INACTIVE", occupancy: "OCCUPIED" },
      { areaId: inactive.id, code: "C1", seats: 8, status: "ACTIVE", occupancy: "VACANT" },
    ],
  });

  const base = await serve(createApp(), context);
  async function login(identifier: string) {
    const response = await fetch(base + "/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identifier, password }),
    });
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie")!.split(";")[0];
  }
  const [adminCookie, eventCookie, salesCookie] = await Promise.all([
    login(admin.username),
    login(event.username),
    login(sales.username),
  ]);
  function request(path: string, cookie = adminCookie) {
    return fetch(base + "/api/v1/areas" + path, { headers: { cookie } });
  }
  async function json(response: Response, status: number) {
    if (response.status !== status) {
      assert.fail(
        `Expected HTTP ${status}, received ${response.status}: ${await response.text()}`,
      );
    }
    return response.json();
  }

  await context.test(
    "any authenticated staff member lists and reads areas without tables.manage",
    async () => {
      const page = await json(await request("", eventCookie), 200);
      assert.deepEqual(Object.keys(page).sort(), ["items", "pagination"]);
      assert.equal(page.pagination.totalItems, 3);
      assert.deepEqual(
        page.items.map((area: { id: number }) => area.id),
        [acoustic.id, regular.id, inactive.id],
      );
      const acousticDto = page.items[0];
      assert.deepEqual(Object.keys(acousticDto).sort(), [
        "createdAt",
        "id",
        "kind",
        "name",
        "status",
        "tableCount",
        "updatedAt",
      ]);
      assert.equal(acousticDto.tableCount, 3);
      assert.equal(typeof acousticDto.createdAt, "string");
      assert.equal(typeof acousticDto.updatedAt, "string");
      assert.ok(
        page.items.some((area: { id: number }) => area.id === inactive.id),
        "inactive but non-deleted areas remain visible",
      );
      assert.ok(
        page.items.every((area: { id: number }) => area.id !== removed.id),
        "soft-deleted areas are excluded",
      );

      const detail = await json(await request(`/${acoustic.id}`, eventCookie), 200);
      assert.equal(detail.name, "Acoustic Hall");
      assert.equal(detail.tableCount, 3);
    },
  );

  await context.test(
    "authenticated area reads do not refresh idle activity",
    async () => {
      const before = await db.authSession.findFirstOrThrow({
        where: { employeeId: event.id },
        select: { updatedAt: true },
      });
      await json(await request("", eventCookie), 200);
      await json(await request(`/${regular.id}`, eventCookie), 200);
      const after = await db.authSession.findFirstOrThrow({
        where: { employeeId: event.id },
        select: { updatedAt: true },
      });
      assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());
    },
  );

  await context.test(
    "tableCount includes every live table and excludes soft-deleted tables",
    async () => {
      const corner = await json(await request(`/${regular.id}`), 200);
      assert.equal(corner.tableCount, 2, "inactive and occupied tables still count");
      const closed = await json(await request(`/${inactive.id}`), 200);
      assert.equal(closed.tableCount, 1);
    },
  );

  await context.test(
    "persisted filters, search, pagination and allowlisted sorts",
    async () => {
      const firstPage = await json(await request("?pageSize=2"), 200);
      assert.deepEqual(
        firstPage.items.map((area: { id: number }) => area.id),
        [acoustic.id, regular.id],
      );
      assert.deepEqual(firstPage.pagination, {
        page: 1,
        pageSize: 2,
        totalItems: 3,
        totalPages: 2,
      });

      const secondPage = await json(await request("?pageSize=2&page=2"), 200);
      assert.deepEqual(
        secondPage.items.map((area: { id: number }) => area.id),
        [inactive.id],
      );
      const beyond = await json(await request("?pageSize=2&page=3"), 200);
      assert.deepEqual(beyond.items, []);
      assert.equal(beyond.pagination.totalItems, 3);

      const acousticOnly = await json(await request("?kind=ACOUSTIC"), 200);
      assert.deepEqual(
        acousticOnly.items.map((area: { id: number }) => area.id),
        [acoustic.id],
      );
      const activeOnly = await json(await request("?status=ACTIVE"), 200);
      assert.deepEqual(
        activeOnly.items.map((area: { id: number }) => area.id),
        [acoustic.id, regular.id],
      );
      const searched = await json(await request("?search=hall"), 200);
      assert.deepEqual(
        searched.items.map((area: { id: number }) => area.id),
        [acoustic.id],
      );
      const combined = await json(
        await request("?search=corner&kind=REGULAR&status=ACTIVE"),
        200,
      );
      assert.deepEqual(
        combined.items.map((area: { id: number }) => area.id),
        [regular.id],
      );

      const byName = await json(await request("?sort=name.asc"), 200);
      assert.deepEqual(
        byName.items.map((area: { name: string }) => area.name),
        ["Acoustic Hall", "Closed Room", "Regular Corner"],
      );
      const byNameDesc = await json(await request("?sort=name.desc"), 200);
      assert.deepEqual(
        byNameDesc.items.map((area: { name: string }) => area.name),
        ["Regular Corner", "Closed Room", "Acoustic Hall"],
      );
    },
  );

  await context.test("detail treats a soft-deleted area as absent", async () => {
    const missing = await json(await request(`/${removed.id}`), 404);
    assert.equal(missing.error.code, "AREA_NOT_FOUND");
    const absent = await json(await request("/2147483647"), 404);
    assert.equal(absent.error.code, "AREA_NOT_FOUND");
  });

  function tableRequest(path: string, cookie = adminCookie) {
    return fetch(base + "/api/v1/tables" + path, { headers: { cookie } });
  }

  await context.test(
    "table reads accept tables.manage or sales.manage and return flat directory DTOs",
    async () => {
      for (const cookie of [adminCookie, salesCookie]) {
        const page = await json(await tableRequest("", cookie), 200);
        assert.deepEqual(Object.keys(page).sort(), ["items", "pagination"]);
        assert.equal(page.pagination.totalItems, 6);
        assert.deepEqual(
          page.items.map((table: { code: string }) => table.code),
          ["A1", "A2", "A3", "B1", "B2", "C1"],
        );

        const first = page.items[0];
        assert.deepEqual(Object.keys(first), [
          "id",
          "areaId",
          "areaName",
          "areaStatus",
          "code",
          "seats",
          "status",
          "occupancy",
          "createdAt",
          "updatedAt",
        ]);
        assert.equal(first.areaName, "Acoustic Hall");
        assert.equal(first.areaStatus, "ACTIVE");
        assert.equal(first.seats, 2);
        assert.equal(first.status, "ACTIVE");
        assert.equal(first.occupancy, "VACANT");
        assert.equal(typeof first.createdAt, "string");
        assert.equal(typeof first.updatedAt, "string");
        assert.equal("area" in first, false);
        assert.equal("deletedAt" in first, false);

        const byCode = new Map(
          page.items.map((table: { code: string }) => [table.code, table]),
        );
        assert.deepEqual(
          (byCode.get("A2") as { occupancy: string }).occupancy,
          "OCCUPIED",
        );
        assert.equal((byCode.get("A3") as { status: string }).status, "INACTIVE");
        assert.equal(
          (byCode.get("C1") as { areaStatus: string }).areaStatus,
          "INACTIVE",
        );
        assert.ok(
          page.items.every((table: { code: string }) => table.code !== "A9"),
          "soft-deleted tables are excluded",
        );
      }

      const detail = await json(
        await tableRequest(`/${(await db.diningTable.findFirstOrThrow({
          where: { code: "A2" },
        })).id}`, salesCookie),
        200,
      );
      assert.equal(detail.code, "A2");
      assert.equal(detail.occupancy, "OCCUPIED");
      assert.equal(detail.areaName, "Acoustic Hall");
    },
  );

  await context.test(
    "authenticated staff without tables.manage or sales.manage are forbidden",
    async () => {
      const list = await json(await tableRequest("", eventCookie), 403);
      assert.equal(list.error.code, "FORBIDDEN");
      const detail = await json(await tableRequest("/1", eventCookie), 403);
      assert.equal(detail.error.code, "FORBIDDEN");
    },
  );

  await context.test(
    "table reads refresh idle activity only after a successful permission check",
    async () => {
      const recent = new Date(Date.now() - 60000);
      await db.authSession.updateMany({
        where: { employeeId: sales.id },
        data: { updatedAt: recent },
      });
      await json(await tableRequest("", salesCookie), 200);
      const refreshed = await db.authSession.findFirstOrThrow({
        where: { employeeId: sales.id },
        select: { updatedAt: true },
      });
      assert.ok(refreshed.updatedAt.getTime() > recent.getTime());

      await db.authSession.updateMany({
        where: { employeeId: event.id },
        data: { updatedAt: recent },
      });
      await json(await tableRequest("", eventCookie), 403);
      const rejected = await db.authSession.findFirstOrThrow({
        where: { employeeId: event.id },
        select: { updatedAt: true },
      });
      assert.equal(rejected.updatedAt.getTime(), recent.getTime());
    },
  );

  await context.test(
    "persisted table filters, search, pagination, and allowlisted sorts",
    async () => {
      const codes = (page: { items: { code: string }[] }) =>
        page.items.map((table) => table.code);

      const inAcoustic = await json(
        await tableRequest(`?areaId=${acoustic.id}`),
        200,
      );
      assert.deepEqual(codes(inAcoustic), ["A1", "A2", "A3"]);
      assert.equal(inAcoustic.pagination.totalItems, 3);

      const inactive = await json(await tableRequest("?status=INACTIVE"), 200);
      assert.deepEqual(codes(inactive), ["A3", "B2"]);

      const occupied = await json(await tableRequest("?occupancy=OCCUPIED"), 200);
      assert.deepEqual(codes(occupied), ["A2", "B2"]);

      const searched = await json(await tableRequest("?search=a"), 200);
      assert.deepEqual(codes(searched), ["A1", "A2", "A3"]);

      const combined = await json(
        await tableRequest(`?areaId=${regular.id}&occupancy=VACANT`),
        200,
      );
      assert.deepEqual(codes(combined), ["B1"]);

      const firstPage = await json(await tableRequest("?pageSize=2"), 200);
      assert.deepEqual(codes(firstPage), ["A1", "A2"]);
      assert.deepEqual(firstPage.pagination, {
        page: 1,
        pageSize: 2,
        totalItems: 6,
        totalPages: 3,
      });
      const lastPage = await json(await tableRequest("?pageSize=2&page=3"), 200);
      assert.deepEqual(codes(lastPage), ["B2", "C1"]);
      const beyond = await json(await tableRequest("?pageSize=2&page=4"), 200);
      assert.deepEqual(beyond.items, []);
      assert.equal(beyond.pagination.totalItems, 6);

      const byCodeDesc = await json(await tableRequest("?sort=code.desc"), 200);
      assert.deepEqual(codes(byCodeDesc), ["C1", "B2", "B1", "A3", "A2", "A1"]);

      const fewestSeats = await json(await tableRequest("?sort=seats.asc"), 200);
      assert.deepEqual(codes(fewestSeats), ["A1", "B1", "A2", "B2", "A3", "C1"]);
      const mostSeats = await json(await tableRequest("?sort=seats.desc"), 200);
      assert.deepEqual(codes(mostSeats), ["C1", "A3", "A2", "B2", "A1", "B1"]);

      const maxPageSize = await json(await tableRequest("?pageSize=50"), 200);
      assert.equal(maxPageSize.pagination.pageSize, 50);
      assert.equal(maxPageSize.pagination.totalItems, 6);
    },
  );

  await context.test(
    "table detail treats a soft-deleted or missing table as absent",
    async () => {
      const softDeleted = await db.diningTable.findFirstOrThrow({
        where: { code: "A9" },
      });
      const removedTable = await json(
        await tableRequest(`/${softDeleted.id}`),
        404,
      );
      assert.equal(removedTable.error.code, "TABLE_NOT_FOUND");
      const absent = await json(await tableRequest("/2147483647"), 404);
      assert.equal(absent.error.code, "TABLE_NOT_FOUND");
    },
  );
});
