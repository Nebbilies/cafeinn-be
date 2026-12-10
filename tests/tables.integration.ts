import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { ApiError } from "../src/common/api-error.ts";
import { serve } from "./support/http-fixture.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import type { Transaction } from "../src/database/transaction.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { auditDetail } from "../src/modules/audit-logs/audit-logs.presenter.ts";
import {
  assertTableServiceable,
  lockTableContext,
  occupyTable,
} from "../src/modules/tables/tables.public.ts";
import { tablesTestDatabaseUrl } from "./support/tables-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = tablesTestDatabaseUrl(process.env.TABLES_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;

/** A `Prisma.join` interpolation arrives as one value wrapping the joined list. */
function lockIds(value: unknown): unknown[] {
  const joined = value as { values?: unknown[] } | undefined;
  return Array.isArray(joined?.values) ? joined.values : [value];
}

function isLockQuery(sql: string) {
  return /\bFOR\s+UPDATE\b/i.test(sql);
}

function matchesLock(
  strings: TemplateStringsArray,
  values: unknown[],
  clause: string,
  id: number,
) {
  const sql = strings.join("?");
  return isLockQuery(sql) && sql.includes(clause) && lockIds(values[0]).includes(id);
}

function signalOnLockQuery(
  tx: Transaction,
  clause: string,
  id: number,
  signal: () => void,
) {
  return new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop !== "$queryRaw") return Reflect.get(target, prop, receiver);
      return (strings: TemplateStringsArray, ...values: unknown[]) => {
        const query = target.$queryRaw(strings, ...values);
        if (matchesLock(strings, values, clause, id)) signal();
        return query;
      };
    },
  });
}

function recordLockOrder(tx: Transaction, lockOrder: string[]) {
  return new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop !== "$queryRaw") return Reflect.get(target, prop, receiver);
      return async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (!isLockQuery(sql)) return target.$queryRaw(strings, ...values);
        if (sql.includes("JOIN employees")) {
          const rows = (await target.$queryRaw(strings, ...values)) as {
            id: number;
          }[];
          if (rows[0]) lockOrder.push(`employee:${rows[0].id}`);
          return rows;
        }
        if (sql.includes("FROM employees")) {
          lockOrder.push(`employee:${values[0]}`);
        } else if (sql.includes("FROM service_areas")) {
          for (const areaId of lockIds(values[0])) lockOrder.push(`area:${areaId}`);
        } else if (sql.includes("FROM dining_tables") && sql.includes("area_id")) {
          lockOrder.push(`tableArea:${values[0]}`);
        } else if (sql.includes("FROM dining_tables")) {
          for (const tableId of lockIds(values[0])) lockOrder.push(`table:${tableId}`);
        }
        return target.$queryRaw(strings, ...values);
      };
    },
  });
}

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
      assert.deepEqual(
        Object.keys(page).sort((left, right) => left.localeCompare(right)),
        ["items", "pagination"],
      );
      assert.equal(page.pagination.totalItems, 3);
      assert.deepEqual(
        page.items.map((area: { id: number }) => area.id),
        [acoustic.id, regular.id, inactive.id],
      );
      const acousticDto = page.items[0];
      assert.deepEqual(
        Object.keys(acousticDto).sort((left, right) => left.localeCompare(right)),
        [
          "createdAt",
          "id",
          "kind",
          "name",
          "status",
          "tableCount",
          "updatedAt",
        ],
      );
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
      await Promise.all([adminCookie, salesCookie].map(async (cookie) => {
        const page = await json(await tableRequest("", cookie), 200);
        assert.deepEqual(
          Object.keys(page).sort((left, right) => left.localeCompare(right)),
          ["items", "pagination"],
        );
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
      }));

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
    "table pages read the count and rows from one snapshot",
    async () => {
      const codes = (page: { items: { code: string }[] }) =>
        page.items.map((table) => table.code);
      const a1 = await db.diningTable.findFirstOrThrow({
        where: { code: "A1" },
      });
      let countRead = false;
      await withWrappedTransaction(
        (work, tx) =>
          work(
            new Proxy(tx, {
              get(target, prop, receiver) {
                if (prop !== "diningTable") {
                  return Reflect.get(target, prop, receiver);
                }
                return new Proxy(target.diningTable, {
                  get(modelTarget, modelProp, modelReceiver) {
                    if (modelProp !== "count") {
                      return Reflect.get(modelTarget, modelProp, modelReceiver);
                    }
                    return async (
                      args: Parameters<typeof target.diningTable.count>[0],
                    ) => {
                      const totalItems = await modelTarget.count(args);
                      if (!countRead) {
                        countRead = true;
                        await db.diningTable.update({
                          where: { id: a1.id },
                          data: { occupancy: "OCCUPIED" },
                        });
                      }
                      return totalItems;
                    };
                  },
                });
              },
            }),
          ),
        async () => {
          const page = await json(
            await tableRequest(`?areaId=${acoustic.id}&occupancy=VACANT`),
            200,
          );
          assert.deepEqual(codes(page), ["A1", "A3"]);
          assert.equal(page.pagination.totalItems, 2);
        },
      );
      assert.equal(countRead, true);
      await db.diningTable.update({
        where: { id: a1.id },
        data: { occupancy: "VACANT" },
      });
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

  const eventsPermission = await db.permission.create({
    data: { code: "events.manage" },
  });
  await db.rolePermission.create({
    data: { roleId: eventRole.id, permissionId: eventsPermission.id },
  });
  const secondAdmin = await db.employee.create({
    data: {
      username: "tables-admin-2",
      fullName: "tables-admin-2",
      email: "tables-admin-2@example.test",
      passwordHash,
      status: "ACTIVE",
      employeeRoles: { create: { roleId: adminRole.id } },
    },
  });
  const secondAdminCookie = await login(secondAdmin.username);

  function mutate(
    path: string,
    method: "POST" | "PATCH" | "DELETE",
    body?: unknown,
    cookie = adminCookie,
  ) {
    return fetch(base + "/api/v1/areas" + path, {
      method,
      headers: {
        cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function withWrappedTransaction<T>(
    wrap: (
      work: (tx: Transaction) => Promise<unknown>,
      tx: Transaction,
    ) => Promise<unknown>,
    run: () => Promise<T>,
  ) {
    const originalTransaction = db.$transaction;
    db.$transaction = ((
      work: (tx: Transaction) => Promise<unknown>,
      options?: unknown,
    ) =>
      originalTransaction.call(
        db,
        (tx) => wrap(work, tx),
        options as Parameters<typeof originalTransaction>[1],
      )) as unknown as typeof db.$transaction;
    try {
      return await run();
    } finally {
      db.$transaction = originalTransaction;
    }
  }

  /**
   * Wait for a coordination signal, but fail fast when the worker settles first or
   * never signals. Without a bound, a failed worker leaves the test waiting until
   * the runner gives up instead of reporting the underlying error.
   */
  async function awaitSignal(
    signal: Promise<void>,
    worker: Promise<unknown>,
    label: string,
  ) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        signal,
        worker.then(
          () => {
            throw new Error(`${label} finished before reaching its lock point`);
          },
          (error: unknown) => {
            throw error;
          },
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(`${label} did not reach its lock point within 5000 ms`),
              ),
            5_000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function requestAfterLock(
    request: Promise<Response>,
    reachedLock: Promise<void>,
    releaseLock: () => void,
    label: string,
  ) {
    try {
      await awaitSignal(reachedLock, request, label);
    } finally {
      releaseLock();
      await request.catch(() => {});
    }
    return request;
  }

  async function withPrecheckRace(
    model: "serviceArea" | "diningTable",
    matches: (where: Record<string, unknown> | undefined) => boolean,
    insertWinner: () => Promise<void>,
    runLoser: () => Promise<void>,
  ) {
    let raced = false;
    await withWrappedTransaction(
      (work, tx) => {
        const delegate = tx[model] as unknown as {
          findUnique: (args: { where?: Record<string, unknown> }) => Promise<unknown>;
        };
        const proxiedTx = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop !== model) return Reflect.get(target, prop, receiver);
            return new Proxy(delegate, {
              get(modelTarget, modelProp, modelReceiver) {
                if (modelProp !== "findUnique") {
                  return Reflect.get(modelTarget, modelProp, modelReceiver);
                }
                return async (args: { where?: Record<string, unknown> }) => {
                  const found = await delegate.findUnique(args);
                  if (!raced && matches(args.where)) {
                    raced = true;
                    await insertWinner();
                  }
                  return found;
                };
              },
            });
          },
        });
        return work(proxiedTx);
      },
      async () => {
        await runLoser();
        assert.equal(raced, true);
      },
    );
  }

  async function assertSessionRefreshed(employeeId: number, pastIdle: Date) {
    const session = await db.authSession.findFirstOrThrow({
      where: { employeeId },
      select: { updatedAt: true },
    });
    assert.ok(session.updatedAt.getTime() > pastIdle.getTime());
  }

  function findCreatedAudit(entityType: string, recordId: number) {
    return db.auditLog.findFirstOrThrow({
      where: {
        entityType,
        action: "RECORD_CREATED",
        entityKey: { path: "$.id", equals: recordId },
      },
      include: { employee: { select: { id: true, fullName: true } } },
    });
  }

  await context.test(
    "area mutations require tables.manage without an implicit role bypass and refresh session activity",
    async () => {
      await Promise.all(
        [eventCookie, salesCookie].map(async (unauthorizedCookie) => {
        assert.equal(
          (
            await json(
              await mutate(
                "",
                "POST",
                { name: "Denied", kind: "REGULAR" },
                unauthorizedCookie,
              ),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
        assert.equal(
          (
            await json(
              await mutate(
                `/${acoustic.id}`,
                "PATCH",
                { name: "Denied" },
                unauthorizedCookie,
              ),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
        assert.equal(
          (
            await json(
              await mutate(`/${acoustic.id}`, "DELETE", undefined, unauthorizedCookie),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
      }));

      // Remove tables.manage from ADMIN role temporarily to verify there is no implicit role bypass.
      await db.rolePermission.delete({
        where: {
          roleId_permissionId: {
            roleId: adminRole.id,
            permissionId: tablesPermission.id,
          },
        },
      });
      try {
        assert.equal(
          (
            await json(
              await mutate("", "POST", { name: "No Bypass", kind: "REGULAR" }),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
        assert.equal(
          (
            await json(
              await mutate(`/${acoustic.id}`, "PATCH", { name: "No Bypass" }),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
        assert.equal(
          (await json(await mutate(`/${acoustic.id}`, "DELETE"), 403)).error.code,
          "FORBIDDEN",
        );
      } finally {
        await db.rolePermission.create({
          data: { roleId: adminRole.id, permissionId: tablesPermission.id },
        });
      }

      const pastIdle = new Date(Date.now() - 5 * 60 * 1000);
      await db.authSession.updateMany({
        where: { employeeId: admin.id },
        data: { updatedAt: pastIdle },
      });
      const created = await json(
        await mutate("", "POST", { name: "  Garden Patio  ", kind: "REGULAR" }),
        201,
      );
      assert.equal(created.name, "Garden Patio");
      assert.equal(created.kind, "REGULAR");
      assert.equal(created.status, "ACTIVE");
      assert.equal(created.tableCount, 0);
      assert.equal("deletedAt" in created, false);

      await assertSessionRefreshed(admin.id, pastIdle);

      const createdAudit = await findCreatedAudit("service_areas", created.id);
      assert.equal(createdAudit.employeeId, admin.id);
      assert.deepEqual(createdAudit.details, {
        after: { name: "Garden Patio", kind: "REGULAR", status: "ACTIVE" },
      });
      assert.deepEqual(auditDetail(createdAudit).details, createdAudit.details);
    },
  );

  await context.test(
    "area creation handles trimming, explicit status, duplicate prechecks, and DB unique races",
    async () => {
      const maxName = "M".repeat(100);
      const inactiveStage = await json(
        await mutate("", "POST", {
          name: `  ${maxName}  `,
          kind: "ACOUSTIC",
          status: "INACTIVE",
        }),
        201,
      );
      assert.equal(inactiveStage.name, maxName);
      assert.equal(inactiveStage.kind, "ACOUSTIC");
      assert.equal(inactiveStage.status, "INACTIVE");

      await Promise.all(
        [
          "Garden Patio",
          "garden patio",
          "Removed Zone",
          "removed zone",
        ].map(async (duplicateName) => {
          const dup = await json(
            await mutate("", "POST", { name: duplicateName, kind: "REGULAR" }),
            409,
          );
          assert.equal(dup.error.code, "AREA_NAME_EXISTS", duplicateName);
        }),
      );

      // Deterministic uniqueness race against real MariaDB: second admin inserts after first precheck passes.
      await withPrecheckRace(
        "serviceArea",
        (where) => where?.name === "Race Loft",
        async () => {
          const winner = await json(
            await mutate(
              "",
              "POST",
              { name: "race loft", kind: "ACOUSTIC" },
              secondAdminCookie,
            ),
            201,
          );
          assert.equal(winner.name, "race loft");
        },
        async () => {
          const loser = await json(
            await mutate("", "POST", { name: "Race Loft", kind: "REGULAR" }),
            409,
          );
          assert.equal(loser.error.code, "AREA_NAME_EXISTS");
        },
      );
    },
  );

  await context.test(
    "area updates validate existence, unique renames, kind-change guards, deactivation guards, non-cascade, and audits",
    async () => {
      assert.equal(
        (
          await json(
            await mutate("/2147483647", "PATCH", { name: "Missing" }),
            404,
          )
        ).error.code,
        "AREA_NOT_FOUND",
      );
      assert.equal(
        (
          await json(
            await mutate(`/${removed.id}`, "PATCH", { name: "Deleted" }),
            404,
          )
        ).error.code,
        "AREA_NOT_FOUND",
      );

      const zone = await json(
        await mutate("", "POST", { name: "Updatable Zone", kind: "REGULAR" }),
        201,
      );
      const renamedCase = await json(
        await mutate(`/${zone.id}`, "PATCH", { name: "updatable zone" }),
        200,
      );
      assert.equal(renamedCase.name, "updatable zone");

      const converted = await json(
        await mutate(`/${zone.id}`, "PATCH", {
          name: "Updatable Acoustic",
          kind: "ACOUSTIC",
        }),
        200,
      );
      assert.equal(converted.kind, "ACOUSTIC");

      // Duplicate rename precheck (live + soft-deleted) and DB race on PATCH.
      await Promise.all(
        ["acoustic hall", "Removed Zone"].map(async (takenName) => {
          assert.equal(
            (
              await json(
                await mutate(`/${zone.id}`, "PATCH", { name: takenName }),
                409,
              )
            ).error.code,
            "AREA_NAME_EXISTS",
          );
        }),
      );
      await withPrecheckRace(
        "serviceArea",
        (where) => where?.name === "Patch Race Target",
        async () => {
          await json(
            await mutate(
              "",
              "POST",
              { name: "patch race target", kind: "REGULAR" },
              secondAdminCookie,
            ),
            201,
          );
        },
        async () => {
          const patchConflict = await json(
            await mutate(`/${zone.id}`, "PATCH", { name: "Patch Race Target" }),
            409,
          );
          assert.equal(patchConflict.error.code, "AREA_NAME_EXISTS");
        },
      );

      // Kind change away from ACOUSTIC succeeds with 0 programs, but fails when ANY program exists (cancelled or historical).
      const backToRegular = await json(
        await mutate(`/${zone.id}`, "PATCH", { kind: "REGULAR" }),
        200,
      );
      assert.equal(backToRegular.kind, "REGULAR");
      await json(await mutate(`/${zone.id}`, "PATCH", { kind: "ACOUSTIC" }), 200);

      const pastStart = new Date(Date.now() - 4 * 3600 * 1000);
      const pastEnd = new Date(Date.now() - 2 * 3600 * 1000);
      const futureStart = new Date(Date.now() + 24 * 3600 * 1000);
      const futureEnd = new Date(Date.now() + 26 * 3600 * 1000);

      const cancelledProgram = await db.program.create({
        data: {
          areaId: zone.id,
          name: "Cancelled Show",
          kind: "RECURRING",
          status: "CANCELLED",
          startsAt: futureStart,
          endsAt: futureEnd,
        },
      });
      assert.equal(
        (
          await json(
            await mutate(`/${zone.id}`, "PATCH", { kind: "REGULAR" }),
            409,
          )
        ).error.code,
        "AREA_HAS_PROGRAMS",
      );

      // Historical past non-cancelled program also blocks kind change away from ACOUSTIC, but allows deactivation!
      await db.program.update({
        where: { id: cancelledProgram.id },
        data: { status: "PUBLISHED", startsAt: pastStart, endsAt: pastEnd },
      });
      assert.equal(
        (
          await json(
            await mutate(`/${zone.id}`, "PATCH", { kind: "REGULAR" }),
            409,
          )
        ).error.code,
        "AREA_HAS_PROGRAMS",
      );

      const vacantActiveTable = await db.diningTable.create({
        data: {
          areaId: zone.id,
          code: "Z1",
          seats: 4,
          status: "ACTIVE",
          occupancy: "VACANT",
        },
      });
      const occupiedInactiveTable = await db.diningTable.create({
        data: {
          areaId: zone.id,
          code: "Z2",
          seats: 2,
          status: "INACTIVE",
          occupancy: "OCCUPIED",
        },
      });
      const futureDraftProgram = await db.program.create({
        data: {
          areaId: zone.id,
          name: "Future Draft",
          kind: "RECURRING",
          status: "DRAFT",
          startsAt: futureStart,
          endsAt: futureEnd,
        },
      });

      // Precedence: occupied live table beats future non-cancelled program.
      assert.equal(
        (
          await json(
            await mutate(`/${zone.id}`, "PATCH", { status: "INACTIVE" }),
            409,
          )
        ).error.code,
        "AREA_HAS_OCCUPIED_TABLES",
      );

      await db.diningTable.update({
        where: { id: occupiedInactiveTable.id },
        data: { occupancy: "VACANT" },
      });
      assert.equal(
        (
          await json(
            await mutate(`/${zone.id}`, "PATCH", { status: "INACTIVE" }),
            409,
          )
        ).error.code,
        "AREA_HAS_ACTIVE_PROGRAMS",
      );

      await db.program.update({
        where: { id: futureDraftProgram.id },
        data: { status: "CANCELLED" },
      });
      // Soft-deleted occupied table (historical anomaly) does not block deactivation.
      await db.diningTable.create({
        data: {
          areaId: zone.id,
          code: "Z9",
          seats: 2,
          status: "INACTIVE",
          occupancy: "OCCUPIED",
          deletedAt: new Date("2026-12-01T00:00:00.000Z"),
        },
      });

      const deactivated = await json(
        await mutate(`/${zone.id}`, "PATCH", { status: "INACTIVE" }),
        200,
      );
      assert.equal(deactivated.status, "INACTIVE");
      assert.equal(deactivated.tableCount, 2);

      // Deactivation does not cascade table status.
      const tableAfterDeactivate = await db.diningTable.findUniqueOrThrow({
        where: { id: vacantActiveTable.id },
      });
      assert.equal(tableAfterDeactivate.status, "ACTIVE");

      const updateAudits = await db.auditLog.findMany({
        where: {
          entityType: "service_areas",
          action: "RECORD_UPDATED",
          entityKey: { path: "$.id", equals: zone.id },
        },
        include: { employee: { select: { id: true, fullName: true } } },
        orderBy: { id: "asc" },
      });
      const lastAudit = updateAudits.at(-1)!;
      assert.equal(lastAudit.employeeId, admin.id);
      assert.deepEqual(lastAudit.details, {
        before: { name: "Updatable Acoustic", kind: "ACOUSTIC", status: "ACTIVE" },
        after: { name: "Updatable Acoustic", kind: "ACOUSTIC", status: "INACTIVE" },
      });
      assert.deepEqual(auditDetail(lastAudit).details, lastAudit.details);

      const reactivated = await json(
        await mutate(`/${zone.id}`, "PATCH", { status: "ACTIVE" }),
        200,
      );
      assert.equal(reactivated.status, "ACTIVE");
    },
  );

  await context.test(
    "area soft deletion guards live tables, active programs, and booking history",
    async () => {
      assert.equal(
        (await json(await mutate("/2147483647", "DELETE"), 404)).error.code,
        "AREA_NOT_FOUND",
      );
      assert.equal(
        (await json(await mutate(`/${removed.id}`, "DELETE"), 404)).error.code,
        "AREA_NOT_FOUND",
      );

      const deletable = await json(
        await mutate("", "POST", {
          name: "Deletable Stage",
          kind: "ACOUSTIC",
        }),
        201,
      );
      const liveTable = await db.diningTable.create({
        data: {
          areaId: deletable.id,
          code: "D1",
          seats: 4,
          status: "INACTIVE",
          occupancy: "VACANT",
        },
      });
      const futurePublished = await db.program.create({
        data: {
          areaId: deletable.id,
          name: "Future Published",
          kind: "RECURRING",
          status: "PUBLISHED",
          startsAt: new Date(Date.now() + 30 * 3600 * 1000),
          endsAt: new Date(Date.now() + 32 * 3600 * 1000),
        },
      });

      // Precedence: live table beats active program.
      assert.equal(
        (await json(await mutate(`/${deletable.id}`, "DELETE"), 409)).error.code,
        "AREA_HAS_TABLES",
      );

      await db.diningTable.update({
        where: { id: liveTable.id },
        data: { status: "INACTIVE", deletedAt: new Date() },
      });
      assert.equal(
        (await json(await mutate(`/${deletable.id}`, "DELETE"), 409)).error.code,
        "AREA_HAS_ACTIVE_PROGRAMS",
      );

      // A historical program without bookings does not block deletion.
      await db.program.update({
        where: { id: futurePublished.id },
        data: {
          startsAt: new Date(Date.now() - 4 * 3600 * 1000),
          endsAt: new Date(Date.now() - 1 * 3600 * 1000),
        },
      });
      await db.program.create({
        data: {
          areaId: deletable.id,
          name: "Future Cancelled",
          kind: "RECURRING",
          status: "CANCELLED",
          startsAt: new Date(Date.now() + 34 * 3600 * 1000),
          endsAt: new Date(Date.now() + 36 * 3600 * 1000),
        },
      });

      const deleted = await mutate(`/${deletable.id}`, "DELETE");
      assert.equal(deleted.status, 204);
      assert.equal(await deleted.text(), "");

      const stored = await db.serviceArea.findUniqueOrThrow({
        where: { id: deletable.id },
      });
      assert.equal(stored.status, "INACTIVE");
      assert.equal(stored.name, "Deletable Stage");
      assert.ok(stored.deletedAt instanceof Date);

      const retainedProgram = await db.program.findUniqueOrThrow({
        where: { id: futurePublished.id },
      });
      assert.equal(retainedProgram.areaId, deletable.id);

      // Hidden from directory, absent on detail/patch/delete, name stays reserved, and no restore endpoint.
      const listed = await json(await request("?search=Deletable+Stage"), 200);
      assert.equal(listed.items.length, 0);
      assert.equal(
        (await json(await request(`/${deletable.id}`), 404)).error.code,
        "AREA_NOT_FOUND",
      );
      assert.equal(
        (
          await json(
            await mutate(`/${deletable.id}`, "PATCH", { name: "Still Gone" }),
            404,
          )
        ).error.code,
        "AREA_NOT_FOUND",
      );
      assert.equal(
        (await json(await mutate(`/${deletable.id}`, "DELETE"), 404)).error
          .code,
        "AREA_NOT_FOUND",
      );
      assert.equal(
        (
          await json(
            await mutate("", "POST", { name: "deletable stage", kind: "REGULAR" }),
            409,
          )
        ).error.code,
        "AREA_NAME_EXISTS",
      );
      const restore = await fetch(
        base + `/api/v1/areas/${deletable.id}/restore`,
        { method: "POST", headers: { cookie: adminCookie } },
      );
      assert.equal(restore.status, 404);
      assert.equal((await restore.json()).error.code, "NOT_FOUND");

      const deleteAudit = await db.auditLog.findFirstOrThrow({
        where: {
          entityType: "service_areas",
          action: "RECORD_SOFT_DELETED",
          entityKey: { path: "$.id", equals: deletable.id },
        },
        include: { employee: { select: { id: true, fullName: true } } },
      });
      assert.equal(deleteAudit.employeeId, admin.id);
      assert.deepEqual(deleteAudit.details, {
        before: {
          name: "Deletable Stage",
          kind: "ACOUSTIC",
          status: "ACTIVE",
          deleted_at: null,
        },
        after: {
          name: "Deletable Stage",
          kind: "ACOUSTIC",
          status: "INACTIVE",
          deleted_at: stored.deletedAt!.toISOString(),
        },
      });
      assert.deepEqual(auditDetail(deleteAudit).details, deleteAudit.details);

      const bookedArea = await json(
        await mutate("", "POST", { name: "Booked Stage", kind: "ACOUSTIC" }),
        201,
      );
      const startsAt = new Date(Date.now() - 4 * 3600 * 1000);
      const endsAt = new Date(Date.now() - 2 * 3600 * 1000);
      const deadline = new Date(Date.now() - 5 * 3600 * 1000);
      await db.program.create({
        data: {
          areaId: bookedArea.id,
          name: "Past Booked Show",
          kind: "SPECIAL",
          status: "PUBLISHED",
          startsAt,
          endsAt,
          specialEvent: {
            create: {
              capacityLimit: 20,
              surchargePerPerson: 0,
              registrationDeadline: deadline,
              cancellationDeadline: deadline,
              holdMinutes: 15,
              eventBookings: {
                create: {
                  contactName: "Test Guest",
                  channel: "ONLINE",
                  guestCount: 2,
                  holdUntil: startsAt,
                  status: "CANCELLED",
                },
              },
            },
          },
        },
      });

      const bookedAreaPath = `/${bookedArea.id}`;
      assert.equal(
        (await json(await mutate(bookedAreaPath, "DELETE"), 409)).error.code,
        "AREA_HAS_BOOKINGS",
      );
      const visibleArea = await json(await request(bookedAreaPath), 200);
      assert.equal(visibleArea.status, "ACTIVE");
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "service_areas",
            action: "RECORD_SOFT_DELETED",
            entityKey: { path: "$.id", equals: bookedArea.id },
          },
        }),
        0,
      );
      const deactivated = await json(
        await mutate(bookedAreaPath, "PATCH", { status: "INACTIVE" }),
        200,
      );
      assert.equal(deactivated.status, "INACTIVE");
    },
  );

  await context.test(
    "area locks follow employee-first and ascending-ID ordering without nested transactions and serialize concurrent operations",
    async () => {
      const lockArea = await json(
        await mutate("", "POST", { name: "Lock Order Area", kind: "ACOUSTIC" }),
        201,
      );
      const t1 = await db.diningTable.create({
        data: {
          areaId: lockArea.id,
          code: "L1",
          seats: 2,
          status: "ACTIVE",
          occupancy: "VACANT",
        },
      });
      await db.diningTable.create({
        data: {
          areaId: lockArea.id,
          code: "L2",
          seats: 4,
          status: "ACTIVE",
          occupancy: "VACANT",
        },
      });

      let txCount = 0;
      const lockOrder: string[] = [];
      await withWrappedTransaction(
        (work, tx) => {
          txCount += 1;
          return work(recordLockOrder(tx, lockOrder));
        },
        async () => {
          const deactivated = await json(
            await mutate(`/${lockArea.id}`, "PATCH", { status: "INACTIVE" }),
            200,
          );
          assert.equal(deactivated.status, "INACTIVE");
        },
      );

      assert.equal(txCount, 1);
      assert.deepEqual(lockOrder, [
        `employee:${admin.id}`,
        `area:${lockArea.id}`,
        `tableArea:${lockArea.id}`,
      ]);

      await json(
        await mutate(`/${lockArea.id}`, "PATCH", { status: "ACTIVE" }),
        200,
      );

      // Concurrent occupy holding table lock before PATCH deactivation commits prevents write skew.
      let releaseOccupyTx!: () => void;
      const occupyHoldsLock = new Promise<void>((resolve) => {
        releaseOccupyTx = resolve;
      });
      let notifyPatchWaiting!: () => void;
      const patchWaitHook = new Promise<void>((resolve) => {
        notifyPatchWaiting = resolve;
      });
      const occupyPromise = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM dining_tables WHERE id = ${t1.id} FOR UPDATE`;
          const areaRow = await tx.serviceArea.findUniqueOrThrow({
            where: { id: lockArea.id },
          });
          assert.equal(areaRow.status, "ACTIVE");
          notifyPatchWaiting();
          await occupyHoldsLock;
          await tx.diningTable.update({
            where: { id: t1.id },
            data: { occupancy: "OCCUPIED" },
          });
        },
        { isolationLevel: "ReadCommitted", timeout: 15000 },
      );

      let signalDeactivationReachedLock!: () => void;
      const deactivationReachedLock = new Promise<void>((resolve) => {
        signalDeactivationReachedLock = resolve;
      });
      try {
        await awaitSignal(patchWaitHook, occupyPromise, "occupy transaction");
        const response = await withWrappedTransaction(
          (work, tx) =>
            work(signalOnLockQuery(
              tx,
              "FROM dining_tables WHERE area_id =",
              lockArea.id,
              signalDeactivationReachedLock,
            )),
          () =>
            requestAfterLock(
              mutate(`/${lockArea.id}`, "PATCH", { status: "INACTIVE" }, secondAdminCookie),
              deactivationReachedLock,
              releaseOccupyTx,
              "area deactivation request",
            ),
        );
        await occupyPromise;

        const deactivateResult = await json(response, 409);
        assert.equal(deactivateResult.error.code, "AREA_HAS_OCCUPIED_TABLES");
      } finally {
        releaseOccupyTx();
        await occupyPromise.catch(() => {});
      }

      await db.diningTable.update({
        where: { id: t1.id },
        data: { occupancy: "VACANT" },
      });

      // Reverse overlap: PATCH holds area+table locks first; concurrent occupy must observe INACTIVE after commit.
      let occupyAfterPatchPromise!: Promise<string>;
      let hookedOccupy = false;
      const baseTransaction = db.$transaction;
      await withWrappedTransaction(
        async (work, tx) => {
          const result = await work(tx);
          if (!hookedOccupy) {
            hookedOccupy = true;
            occupyAfterPatchPromise = baseTransaction.call(
              db,
              async (innerTx) => {
                await innerTx.$queryRaw`SELECT id FROM dining_tables WHERE id = ${t1.id} FOR UPDATE`;
                const areaRow = await innerTx.serviceArea.findUniqueOrThrow({
                  where: { id: lockArea.id },
                });
                return areaRow.status;
              },
              { isolationLevel: "ReadCommitted", timeout: 15000 },
            ) as Promise<string>;
          }
          return result;
        },
        async () => {
          const deactivatedAgain = await json(
            await mutate(
              `/${lockArea.id}`,
              "PATCH",
              { status: "INACTIVE" },
              secondAdminCookie,
            ),
            200,
          );
          assert.equal(deactivatedAgain.status, "INACTIVE");
        },
      );
      assert.equal(await occupyAfterPatchPromise, "INACTIVE");

      await json(
        await mutate(`/${lockArea.id}`, "PATCH", { status: "ACTIVE" }),
        200,
      );

      // Concurrent deactivation vs program creation cannot both succeed.
      const programPayload = {
        areaId: lockArea.id,
        name: "Concurrent Acoustic Show",
        description: "Live music",
        kind: "SPECIAL",
        startsAt: "2027-01-15T19:00:00+07:00",
        endsAt: "2027-01-15T21:00:00+07:00",
        specialEvent: {
          capacityLimit: 40,
          surchargePerPerson: 0,
          registrationDeadline: "2027-01-15T18:00:00+07:00",
          cancellationDeadline: "2027-01-15T17:00:00+07:00",
        },
      };
      const [deactivateRace, programRace] = await Promise.all([
        mutate(`/${lockArea.id}`, "PATCH", { status: "INACTIVE" }),
        fetch(base + "/api/v1/programs", {
          method: "POST",
          headers: {
            cookie: eventCookie,
            "content-type": "application/json",
          },
          body: JSON.stringify(programPayload),
        }),
      ]);
      assert.ok(
        (deactivateRace.status === 200 && programRace.status === 422) ||
          (deactivateRace.status === 409 && programRace.status === 201),
        `Unexpected deactivate/program pair: ${deactivateRace.status}, ${programRace.status}`,
      );

      // Concurrent kind change (ACOUSTIC -> REGULAR) vs program creation cannot both succeed.
      const kindArea = await json(
        await mutate("", "POST", { name: "Kind Race Area", kind: "ACOUSTIC" }),
        201,
      );
      const [kindRace, kindProgramRace] = await Promise.all([
        mutate(`/${kindArea.id}`, "PATCH", { kind: "REGULAR" }),
        fetch(base + "/api/v1/programs", {
          method: "POST",
          headers: {
            cookie: eventCookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...programPayload, areaId: kindArea.id }),
        }),
      ]);
      assert.ok(
        (kindRace.status === 200 && kindProgramRace.status === 422) ||
          (kindRace.status === 409 && kindProgramRace.status === 201),
        `Unexpected kind/program pair: ${kindRace.status}, ${kindProgramRace.status}`,
      );
    },
  );

  function mutateTable(
    path: string,
    method: "POST" | "PATCH" | "DELETE",
    body?: unknown,
    cookie = adminCookie,
  ) {
    return fetch(base + "/api/v1/tables" + path, {
      method,
      headers: {
        cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  await context.test(
    "table mutations require tables.manage (not sales.manage, no implicit role bypass), refresh session activity, and audit creation",
    async () => {
      await Promise.all(
        [eventCookie, salesCookie].map(async (unauthorizedCookie) => {
        assert.equal(
          (
            await json(
              await mutateTable(
                "",
                "POST",
                { areaId: acoustic.id, code: "DENY", seats: 2 },
                unauthorizedCookie,
              ),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
        assert.equal(
          (
            await json(
              await mutateTable(
                "/1",
                "PATCH",
                { seats: 6 },
                unauthorizedCookie,
              ),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
        assert.equal(
          (
            await json(
              await mutateTable("/1", "DELETE", undefined, unauthorizedCookie),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
      }));

      // Remove tables.manage from ADMIN role temporarily to verify there is no implicit role bypass.
      await db.rolePermission.delete({
        where: {
          roleId_permissionId: {
            roleId: adminRole.id,
            permissionId: tablesPermission.id,
          },
        },
      });
      try {
        assert.equal(
          (
            await json(
              await mutateTable("", "POST", {
                areaId: acoustic.id,
                code: "NOBYP",
                seats: 2,
              }),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
        assert.equal(
          (
            await json(
              await mutateTable("/1", "PATCH", { seats: 6 }),
              403,
            )
          ).error.code,
          "FORBIDDEN",
        );
        assert.equal(
          (await json(await mutateTable("/1", "DELETE"), 403)).error.code,
          "FORBIDDEN",
        );
      } finally {
        await db.rolePermission.create({
          data: { roleId: adminRole.id, permissionId: tablesPermission.id },
        });
      }

      const pastIdle = new Date(Date.now() - 5 * 60 * 1000);
      await db.authSession.updateMany({
        where: { employeeId: admin.id },
        data: { updatedAt: pastIdle },
      });
      const created = await json(
        await mutateTable("", "POST", {
          areaId: acoustic.id,
          code: "  t05-a1  ",
          seats: 1,
        }),
        201,
      );
      assert.equal(created.areaId, acoustic.id);
      assert.equal(created.areaName, "Acoustic Hall");
      assert.equal(created.areaStatus, "ACTIVE");
      assert.equal(created.code, "T05-A1");
      assert.equal(created.seats, 1);
      assert.equal(created.status, "ACTIVE");
      assert.equal(created.occupancy, "VACANT");
      assert.equal("deletedAt" in created, false);

      await assertSessionRefreshed(admin.id, pastIdle);

      const createdAudit = await findCreatedAudit("dining_tables", created.id);
      assert.equal(createdAudit.employeeId, admin.id);
      assert.deepEqual(createdAudit.details, {
        after: {
          areaId: acoustic.id,
          code: "T05-A1",
          seats: 1,
          status: "ACTIVE",
          occupancy: "VACANT",
        },
      });
      assert.deepEqual(auditDetail(createdAudit).details, createdAudit.details);
    },
  );

  await context.test(
    "table creation enforces area availability, code normalization, duplicate prechecks, and DB unique races",
    async () => {
      const maxCode = "x".repeat(10);
      const inactiveTable = await json(
        await mutateTable("", "POST", {
          areaId: regular.id,
          code: `  ${maxCode}  `,
          seats: 255,
          status: "INACTIVE",
        }),
        201,
      );
      assert.equal(inactiveTable.code, maxCode.toUpperCase());
      assert.equal(inactiveTable.seats, 255);
      assert.equal(inactiveTable.status, "INACTIVE");
      assert.equal(inactiveTable.occupancy, "VACANT");

      await Promise.all(
        [inactive.id, removed.id, 2147483647].map(async (badAreaId, index) => {
          await Promise.all(
            (["ACTIVE", "INACTIVE"] as const).map(async (status) => {
              const unavailable = await json(
                await mutateTable("", "POST", {
                  areaId: badAreaId,
                  code: `BAD${index}${status[0]}`,
                  seats: 2,
                  status,
                }),
                422,
              );
              assert.equal(
                unavailable.error.code,
                "AREA_UNAVAILABLE",
                `${badAreaId} ${status}`,
              );
            }),
          );
        }),
      );

      await Promise.all(
        ["t05-a1", "  A1  ", "A9", "  a9  "].map(async (duplicateCode) => {
          const dup = await json(
            await mutateTable("", "POST", {
              areaId: acoustic.id,
              code: duplicateCode,
              seats: 4,
            }),
            409,
          );
          assert.equal(dup.error.code, "TABLE_CODE_EXISTS", duplicateCode);
        }),
      );

      await withPrecheckRace(
        "diningTable",
        (where) => where?.code === "RACE1",
        async () => {
          const winner = await json(
            await mutateTable(
              "",
              "POST",
              { areaId: regular.id, code: "race1", seats: 4 },
              secondAdminCookie,
            ),
            201,
          );
          assert.equal(winner.code, "RACE1");
        },
        async () => {
          const loser = await json(
            await mutateTable("", "POST", {
              areaId: acoustic.id,
              code: "Race1",
              seats: 2,
            }),
            409,
          );
          assert.equal(loser.error.code, "TABLE_CODE_EXISTS");
        },
      );
    },
  );

  const shift = await db.cashierShift.create({
    data: { employeeId: admin.id, openedAt: new Date() },
  });

  await context.test(
    "table updates enforce existence, vacancy, open-order precedence, target area availability, duplicate code races, and audits",
    async () => {
      const softDeletedTable = await db.diningTable.findFirstOrThrow({
        where: { code: "A9" },
      });
      assert.equal(
        (
          await json(
            await mutateTable("/2147483647", "PATCH", { seats: 4 }),
            404,
          )
        ).error.code,
        "TABLE_NOT_FOUND",
      );
      assert.equal(
        (
          await json(
            await mutateTable(`/${softDeletedTable.id}`, "PATCH", { seats: 4 }),
            404,
          )
        ).error.code,
        "TABLE_NOT_FOUND",
      );

      const editable = await json(
        await mutateTable("", "POST", {
          areaId: acoustic.id,
          code: "T05U1",
          seats: 4,
        }),
        201,
      );
      const renamed = await json(
        await mutateTable(`/${editable.id}`, "PATCH", {
          code: "  t05u2  ",
          seats: 8,
        }),
        200,
      );
      assert.equal(renamed.code, "T05U2");
      assert.equal(renamed.seats, 8);

      const selfCode = await json(
        await mutateTable(`/${editable.id}`, "PATCH", { code: "t05u2" }),
        200,
      );
      assert.equal(selfCode.code, "T05U2");

      await Promise.all(
        ["a1", "A9"].map(async (takenCode) => {
          assert.equal(
            (
              await json(
                await mutateTable(`/${editable.id}`, "PATCH", {
                  code: takenCode,
                }),
                409,
              )
            ).error.code,
            "TABLE_CODE_EXISTS",
          );
        }),
      );

      await withPrecheckRace(
        "diningTable",
        (where) => where?.code === "PATCHRC",
        async () => {
          await json(
            await mutateTable(
              "",
              "POST",
              { areaId: regular.id, code: "patchrc", seats: 2 },
              secondAdminCookie,
            ),
            201,
          );
        },
        async () => {
          const patchConflict = await json(
            await mutateTable(`/${editable.id}`, "PATCH", {
              code: "patchrc",
            }),
            409,
          );
          assert.equal(patchConflict.error.code, "TABLE_CODE_EXISTS");
        },
      );

      // Occupied beats open order; open order blocks vacant edits; PAID/CANCELLED do not block.
      const openOrder = await db.order.create({
        data: {
          createdInShiftId: shift.id,
          serviceType: "DINE_IN",
          diningTableId: editable.id,
          status: "OPEN",
          totalAmount: 50000,
        },
      });
      await db.diningTable.update({
        where: { id: editable.id },
        data: { occupancy: "OCCUPIED" },
      });
      await Promise.all(
        [
          { seats: 10 },
          { areaId: regular.id },
          { status: "INACTIVE" },
        ].map(async (patchBody) => {
          assert.equal(
            (
              await json(
                await mutateTable(`/${editable.id}`, "PATCH", patchBody),
                409,
              )
            ).error.code,
            "TABLE_OCCUPIED",
          );
        }),
      );

      await db.diningTable.update({
        where: { id: editable.id },
        data: { occupancy: "VACANT" },
      });
      await Promise.all(
        [
          { seats: 10 },
          { areaId: regular.id },
          { status: "INACTIVE" },
        ].map(async (patchBody) => {
          assert.equal(
            (
              await json(
                await mutateTable(`/${editable.id}`, "PATCH", patchBody),
                409,
              )
            ).error.code,
            "TABLE_HAS_OPEN_ORDER",
          );
        }),
      );

      await db.order.update({
        where: { id: openOrder.id },
        data: { status: "PAID" },
      });
      await db.order.create({
        data: {
          createdInShiftId: shift.id,
          serviceType: "DINE_IN",
          diningTableId: editable.id,
          status: "CANCELLED",
          totalAmount: 25000,
        },
      });
      const deactivated = await json(
        await mutateTable(`/${editable.id}`, "PATCH", { status: "INACTIVE" }),
        200,
      );
      assert.equal(deactivated.status, "INACTIVE");

      const updateAudits = await db.auditLog.findMany({
        where: {
          entityType: "dining_tables",
          action: "RECORD_UPDATED",
          entityKey: { path: "$.id", equals: editable.id },
        },
        include: { employee: { select: { id: true, fullName: true } } },
        orderBy: { id: "asc" },
      });
      const lastUpdateAudit = updateAudits.at(-1)!;
      assert.equal(lastUpdateAudit.employeeId, admin.id);
      assert.deepEqual(lastUpdateAudit.details, {
        before: {
          areaId: acoustic.id,
          code: "T05U2",
          seats: 8,
          status: "ACTIVE",
          occupancy: "VACANT",
        },
        after: {
          areaId: acoustic.id,
          code: "T05U2",
          seats: 8,
          status: "INACTIVE",
          occupancy: "VACANT",
        },
      });
      assert.deepEqual(
        auditDetail(lastUpdateAudit).details,
        lastUpdateAudit.details,
      );

      // Target area availability on moves and activations.
      await Promise.all(
        [inactive.id, removed.id, 2147483647].map(async (badAreaId) => {
          assert.equal(
            (
              await json(
                await mutateTable(`/${editable.id}`, "PATCH", {
                  areaId: badAreaId,
                }),
                422,
              )
            ).error.code,
            "AREA_UNAVAILABLE",
          );
        }),
      );

      const tempArea = await json(
        await mutate("", "POST", { name: "Temp Active Area", kind: "REGULAR" }),
        201,
      );
      const tableInTemp = await json(
        await mutateTable("", "POST", {
          areaId: tempArea.id,
          code: "T05M1",
          seats: 4,
          status: "INACTIVE",
        }),
        201,
      );
      const activeTableInTemp = await json(
        await mutateTable("", "POST", {
          areaId: tempArea.id,
          code: "T05M2",
          seats: 2,
          status: "ACTIVE",
        }),
        201,
      );
      await json(
        await mutate(`/${tempArea.id}`, "PATCH", { status: "INACTIVE" }),
        200,
      );

      // Activating inside an inactive area fails, while seat edits, deactivating, or moving to an active area succeed.
      assert.equal(
        (
          await json(
            await mutateTable(`/${tableInTemp.id}`, "PATCH", {
              status: "ACTIVE",
            }),
            422,
          )
        ).error.code,
        "AREA_UNAVAILABLE",
      );
      const resizedInInactiveArea = await json(
        await mutateTable(`/${tableInTemp.id}`, "PATCH", { seats: 6 }),
        200,
      );
      assert.equal(resizedInInactiveArea.seats, 6);

      const deactivatedInInactiveArea = await json(
        await mutateTable(`/${activeTableInTemp.id}`, "PATCH", {
          status: "INACTIVE",
        }),
        200,
      );
      assert.equal(deactivatedInInactiveArea.status, "INACTIVE");

      const movedAndActivated = await json(
        await mutateTable(`/${tableInTemp.id}`, "PATCH", {
          areaId: regular.id,
          status: "ACTIVE",
        }),
        200,
      );
      assert.equal(movedAndActivated.areaId, regular.id);
      assert.equal(movedAndActivated.areaName, "Regular Corner");
      assert.equal(movedAndActivated.areaStatus, "ACTIVE");
      assert.equal(movedAndActivated.status, "ACTIVE");

      const tempAfterMove = await json(await request(`/${tempArea.id}`), 200);
      assert.equal(tempAfterMove.tableCount, 1);

      const sameAreaSeatUpdate = await json(
        await mutateTable(`/${activeTableInTemp.id}`, "PATCH", {
          areaId: tempArea.id,
          seats: 7,
        }),
        200,
      );
      assert.equal(sameAreaSeatUpdate.seats, 7);
    },
  );

  await context.test(
    "table soft deletion enforces vacancy and open-order guards, allows PAID/CANCELLED orders, hides table, preserves code and history, audits deleted_at, and exposes no restore",
    async () => {
      const softDeletedTable = await db.diningTable.findFirstOrThrow({
        where: { code: "A9" },
      });
      assert.equal(
        (await json(await mutateTable("/2147483647", "DELETE"), 404)).error
          .code,
        "TABLE_NOT_FOUND",
      );
      assert.equal(
        (await json(await mutateTable(`/${softDeletedTable.id}`, "DELETE"), 404))
          .error.code,
        "TABLE_NOT_FOUND",
      );

      const deleteArea = await json(
        await mutate("", "POST", {
          name: "Table Delete Zone",
          kind: "REGULAR",
        }),
        201,
      );
      const targetTable = await json(
        await mutateTable("", "POST", {
          areaId: deleteArea.id,
          code: "T05DEL",
          seats: 4,
        }),
        201,
      );
      const paidOrder = await db.order.create({
        data: {
          createdInShiftId: shift.id,
          serviceType: "DINE_IN",
          diningTableId: targetTable.id,
          status: "PAID",
          totalAmount: 40000,
        },
      });
      const openOrder = await db.order.create({
        data: {
          createdInShiftId: shift.id,
          serviceType: "DINE_IN",
          diningTableId: targetTable.id,
          status: "OPEN",
          totalAmount: 15000,
        },
      });

      await db.diningTable.update({
        where: { id: targetTable.id },
        data: { occupancy: "OCCUPIED" },
      });
      assert.equal(
        (
          await json(
            await mutateTable(`/${targetTable.id}`, "DELETE"),
            409,
          )
        ).error.code,
        "TABLE_OCCUPIED",
      );

      await db.diningTable.update({
        where: { id: targetTable.id },
        data: { occupancy: "VACANT" },
      });
      assert.equal(
        (
          await json(
            await mutateTable(`/${targetTable.id}`, "DELETE"),
            409,
          )
        ).error.code,
        "TABLE_HAS_OPEN_ORDER",
      );

      await db.order.update({
        where: { id: openOrder.id },
        data: { status: "CANCELLED" },
      });

      const deleted = await mutateTable(`/${targetTable.id}`, "DELETE");
      assert.equal(deleted.status, 204);
      assert.equal(await deleted.text(), "");

      const stored = await db.diningTable.findUniqueOrThrow({
        where: { id: targetTable.id },
      });
      assert.equal(stored.status, "INACTIVE");
      assert.equal(stored.code, "T05DEL");
      assert.ok(stored.deletedAt instanceof Date);

      const retainedOrders = await db.order.findMany({
        where: { diningTableId: targetTable.id },
        orderBy: { id: "asc" },
      });
      assert.deepEqual(
        retainedOrders.map((order) => [order.id, order.status]),
        [
          [paidOrder.id, "PAID"],
          [openOrder.id, "CANCELLED"],
        ],
      );

      // Hidden from directory, absent on detail/patch/delete, code stays reserved, parent area loses tableCount, and no restore endpoint.
      const listed = await json(await tableRequest("?search=T05DEL"), 200);
      assert.equal(listed.items.length, 0);
      assert.equal(
        (await json(await tableRequest(`/${targetTable.id}`), 404)).error.code,
        "TABLE_NOT_FOUND",
      );
      assert.equal(
        (
          await json(
            await mutateTable(`/${targetTable.id}`, "PATCH", { seats: 6 }),
            404,
          )
        ).error.code,
        "TABLE_NOT_FOUND",
      );
      assert.equal(
        (await json(await mutateTable(`/${targetTable.id}`, "DELETE"), 404))
          .error.code,
        "TABLE_NOT_FOUND",
      );
      assert.equal(
        (
          await json(
            await mutateTable("", "POST", {
              areaId: regular.id,
              code: "t05del",
              seats: 2,
            }),
            409,
          )
        ).error.code,
        "TABLE_CODE_EXISTS",
      );
      const areaAfterDelete = await json(
        await request(`/${deleteArea.id}`),
        200,
      );
      assert.equal(areaAfterDelete.tableCount, 0);
      assert.equal((await mutate(`/${deleteArea.id}`, "DELETE")).status, 204);

      const restore = await fetch(
        base + `/api/v1/tables/${targetTable.id}/restore`,
        { method: "POST", headers: { cookie: adminCookie } },
      );
      assert.equal(restore.status, 404);
      assert.equal((await restore.json()).error.code, "NOT_FOUND");

      const deleteAudit = await db.auditLog.findFirstOrThrow({
        where: {
          entityType: "dining_tables",
          action: "RECORD_SOFT_DELETED",
          entityKey: { path: "$.id", equals: targetTable.id },
        },
        include: { employee: { select: { id: true, fullName: true } } },
      });
      assert.equal(deleteAudit.employeeId, admin.id);
      assert.deepEqual(deleteAudit.details, {
        before: {
          areaId: deleteArea.id,
          code: "T05DEL",
          seats: 4,
          status: "ACTIVE",
          occupancy: "VACANT",
          deleted_at: null,
        },
        after: {
          areaId: deleteArea.id,
          code: "T05DEL",
          seats: 4,
          status: "INACTIVE",
          occupancy: "VACANT",
          deleted_at: stored.deletedAt!.toISOString(),
        },
      });
      assert.deepEqual(auditDetail(deleteAudit).details, deleteAudit.details);
    },
  );

  await context.test(
    "table moves lock source and target areas in ascending ID order before the table without nested transactions and coordinate with area writes",
    async () => {
      const lowArea = await json(
        await mutate("", "POST", { name: "Move Low Area", kind: "REGULAR" }),
        201,
      );
      const highArea = await json(
        await mutate("", "POST", { name: "Move High Area", kind: "REGULAR" }),
        201,
      );
      assert.ok(lowArea.id < highArea.id);

      const moverA = await json(
        await mutateTable("", "POST", {
          areaId: lowArea.id,
          code: "MV1",
          seats: 4,
        }),
        201,
      );
      const moverB = await json(
        await mutateTable("", "POST", {
          areaId: highArea.id,
          code: "MV2",
          seats: 4,
        }),
        201,
      );

      async function measureMoveLocks(tableId: number, targetAreaId: number) {
        let txCount = 0;
        const lockOrder: string[] = [];
        await withWrappedTransaction(
          (work, tx) => {
            txCount += 1;
            return work(recordLockOrder(tx, lockOrder));
          },
          async () => {
            const moved = await json(
              await mutateTable(`/${tableId}`, "PATCH", {
                areaId: targetAreaId,
              }),
              200,
            );
            assert.equal(moved.areaId, targetAreaId);
          },
        );
        return { txCount, lockOrder };
      }

      // Low -> High
      const forward = await measureMoveLocks(moverA.id, highArea.id);
      assert.equal(forward.txCount, 1);
      assert.deepEqual(forward.lockOrder, [
        `employee:${admin.id}`,
        `area:${lowArea.id}`,
        `area:${highArea.id}`,
        `table:${moverA.id}`,
      ]);

      // High -> Low still locks areas in ascending ID order before the table.
      const backward = await measureMoveLocks(moverA.id, lowArea.id);
      assert.equal(backward.txCount, 1);
      assert.deepEqual(backward.lockOrder, [
        `employee:${admin.id}`,
        `area:${lowArea.id}`,
        `area:${highArea.id}`,
        `table:${moverA.id}`,
      ]);

      // Concurrent opposite-direction moves serialize without deadlocking.
      const [swapA, swapB] = await Promise.all([
        mutateTable(
          `/${moverA.id}`,
          "PATCH",
          { areaId: highArea.id },
          adminCookie,
        ),
        mutateTable(
          `/${moverB.id}`,
          "PATCH",
          { areaId: lowArea.id },
          secondAdminCookie,
        ),
      ]);
      assert.equal(swapA.status, 200);
      assert.equal(swapB.status, 200);

      // Concurrent move into an area vs area deletion cannot both succeed.
      const raceArea = await json(
        await mutate("", "POST", { name: "Move Delete Race", kind: "REGULAR" }),
        201,
      );
      const [moveIntoRace, deleteRaceArea] = await Promise.all([
        mutateTable(
          `/${moverA.id}`,
          "PATCH",
          { areaId: raceArea.id },
          adminCookie,
        ),
        mutate(`/${raceArea.id}`, "DELETE", undefined, secondAdminCookie),
      ]);
      assert.ok(
        (moveIntoRace.status === 200 && deleteRaceArea.status === 409) ||
          (moveIntoRace.status === 422 && deleteRaceArea.status === 204),
        `Unexpected move/area-delete pair: ${moveIntoRace.status}, ${deleteRaceArea.status}`,
      );

      // Deterministic coordination: area deactivation holds area lock first, forcing concurrent move into it to observe INACTIVE.
      const deactivatingArea = await json(
        await mutate("", "POST", {
          name: "Deactivate Move Target",
          kind: "REGULAR",
        }),
        201,
      );
      let releaseAreaTx!: () => void;
      const areaHoldsLock = new Promise<void>((resolve) => {
        releaseAreaTx = resolve;
      });
      let notifyMoveReady!: () => void;
      const moveReady = new Promise<void>((resolve) => {
        notifyMoveReady = resolve;
      });
      const deactivatePromise = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM service_areas WHERE id = ${deactivatingArea.id} FOR UPDATE`;
          notifyMoveReady();
          await areaHoldsLock;
          await tx.serviceArea.update({
            where: { id: deactivatingArea.id },
            data: { status: "INACTIVE" },
          });
        },
        { isolationLevel: "ReadCommitted", timeout: 15000 },
      );
      let signalMoveReachedLock!: () => void;
      const moveReachedLock = new Promise<void>((resolve) => {
        signalMoveReachedLock = resolve;
      });
      try {
        await awaitSignal(
          moveReady,
          deactivatePromise,
          "area deactivation transaction",
        );
        const response = await withWrappedTransaction(
          (work, tx) =>
            work(signalOnLockQuery(
              tx,
              "FROM service_areas WHERE id IN",
              deactivatingArea.id,
              signalMoveReachedLock,
            )),
          () =>
            requestAfterLock(
              mutateTable(`/${moverB.id}`, "PATCH", { areaId: deactivatingArea.id }, secondAdminCookie),
              moveReachedLock,
              releaseAreaTx,
              "table move request",
            ),
        );
        await deactivatePromise;

        const blockedMove = await json(response, 422);
        assert.equal(blockedMove.error.code, "AREA_UNAVAILABLE");
      } finally {
        releaseAreaTx();
        await deactivatePromise.catch(() => {});
      }

      // Concurrent table creation vs area deletion on the same target area cannot both succeed.
      const createRaceArea = await json(
        await mutate("", "POST", { name: "Create Delete Race", kind: "REGULAR" }),
        201,
      );
      const [createIntoRace, deleteCreateRaceArea] = await Promise.all([
        mutateTable(
          "",
          "POST",
          { areaId: createRaceArea.id, code: "CRACE1", seats: 2 },
          adminCookie,
        ),
        mutate(`/${createRaceArea.id}`, "DELETE", undefined, secondAdminCookie),
      ]);
      assert.ok(
        (createIntoRace.status === 201 && deleteCreateRaceArea.status === 409) ||
          (createIntoRace.status === 422 && deleteCreateRaceArea.status === 204),
        `Unexpected create/area-delete pair: ${createIntoRace.status}, ${deleteCreateRaceArea.status}`,
      );

      // If another move commits between snapshot and area lock, update retries and locks the updated source+target areas ascending.
      const thirdArea = await json(
        await mutate("", "POST", { name: "Move Third Area", kind: "REGULAR" }),
        201,
      );
      let movedBetweenSnapshotAndLock = false;
      const retryLockOrder: string[] = [];
      let retryTxCount = 0;
      await withWrappedTransaction(
        (work, tx) => {
          retryTxCount += 1;
          const proxiedTx = new Proxy(recordLockOrder(tx, retryLockOrder), {
            get(target, prop, receiver) {
              if (prop === "diningTable") {
                return new Proxy(target.diningTable, {
                  get(modelTarget, modelProp, modelReceiver) {
                    if (modelProp === "findFirst") {
                      return async (
                        args: Parameters<typeof target.diningTable.findFirst>[0],
                      ) => {
                        const row = await target.diningTable.findFirst(args);
                        if (
                          !movedBetweenSnapshotAndLock &&
                          args?.where?.id === moverB.id &&
                          args?.select &&
                          "areaId" in args.select &&
                          Object.keys(args.select).length === 1
                        ) {
                          movedBetweenSnapshotAndLock = true;
                          const prep = await mutateTable(
                            `/${moverB.id}`,
                            "PATCH",
                            { areaId: highArea.id },
                            secondAdminCookie,
                          );
                          assert.equal(prep.status, 200);
                        }
                        return row;
                      };
                    }
                    return Reflect.get(modelTarget, modelProp, modelReceiver);
                  },
                });
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return work(proxiedTx);
        },
        async () => {
          const moved = await json(
            await mutateTable(`/${moverB.id}`, "PATCH", {
              areaId: thirdArea.id,
            }),
            200,
          );
          assert.equal(moved.areaId, thirdArea.id);
        },
      );
      assert.equal(movedBetweenSnapshotAndLock, true);
      assert.equal(retryTxCount, 3);
      assert.deepEqual(retryLockOrder.slice(-4), [
        `employee:${admin.id}`,
        `area:${highArea.id}`,
        `area:${thirdArea.id}`,
        `table:${moverB.id}`,
      ]);
    },
  );

  await context.test(
    "table moves return 409 TABLE_AREA_CHANGED after exhausting stale area snapshots",
    async () => {
      const area = await json(
        await mutate("", "POST", { name: "Stale Snapshot Area", kind: "REGULAR" }),
        201,
      );
      const table = await json(
        await mutateTable("", "POST", {
          areaId: area.id,
          code: "TSTALE1",
          seats: 2,
        }),
        201,
      );

      let attempts = 0;
      await withWrappedTransaction(
        (work, tx) =>
          work(
            new Proxy(tx, {
              get(target, prop, receiver) {
                if (prop !== "diningTable") {
                  return Reflect.get(target, prop, receiver);
                }
                return new Proxy(target.diningTable, {
                  get(modelTarget, modelProp, modelReceiver) {
                    if (modelProp !== "findFirst") {
                      return Reflect.get(modelTarget, modelProp, modelReceiver);
                    }
                    return (
                      args: Parameters<typeof target.diningTable.findFirst>[0],
                    ) => {
                      if (
                        args?.where?.id === table.id &&
                        args?.select &&
                        "areaId" in args.select &&
                        Object.keys(args.select).length === 1
                      ) {
                        attempts += 1;
                        return { areaId: -1 };
                      }
                      return modelTarget.findFirst(args);
                    };
                  },
                });
              },
            }),
          ),
        async () => {
          const body = await json(
            await mutateTable(`/${table.id}`, "PATCH", { seats: 3 }),
            409,
          );
          assert.equal(body.error.code, "TABLE_AREA_CHANGED");
        },
      );
      assert.equal(attempts, 5);
    },
  );

  await context.test(
    "table occupy enforces permissions, lock order, strict error precedence, audits, and concurrent conflicts",
    async () => {
      const activeArea = await json(
        await mutate("", "POST", { name: "Occupy Active Area", kind: "REGULAR" }),
        201,
      );
      const inactiveArea = await json(
        await mutate("", "POST", {
          name: "Occupy Inactive Area",
          kind: "REGULAR",
          status: "INACTIVE",
        }),
        201,
      );
      const deletedArea = await db.serviceArea.create({
        data: {
          name: "Occupy Deleted Area",
          kind: "REGULAR",
          status: "INACTIVE",
          deletedAt: new Date("2026-12-01T00:00:00.000Z"),
        },
      });

      const salesTarget = await json(
        await mutateTable("", "POST", {
          areaId: activeArea.id,
          code: "T06S1",
          seats: 4,
        }),
        201,
      );
      const adminTarget = await json(
        await mutateTable("", "POST", {
          areaId: activeArea.id,
          code: "T06A1",
          seats: 2,
        }),
        201,
      );
      const inactiveTable = await json(
        await mutateTable("", "POST", {
          areaId: activeArea.id,
          code: "T06I1",
          seats: 4,
          status: "INACTIVE",
        }),
        201,
      );
      const deletedTable = await json(
        await mutateTable("", "POST", {
          areaId: activeArea.id,
          code: "T06D1",
          seats: 4,
        }),
        201,
      );
      assert.equal((await mutateTable(`/${deletedTable.id}`, "DELETE")).status, 204);

      const vacantInInactiveArea = await db.diningTable.create({
        data: {
          areaId: inactiveArea.id,
          code: "T06IA",
          seats: 4,
          status: "ACTIVE",
          occupancy: "VACANT",
        },
      });
      const vacantInDeletedArea = await db.diningTable.create({
        data: {
          areaId: deletedArea.id,
          code: "T06DA",
          seats: 4,
          status: "ACTIVE",
          occupancy: "VACANT",
        },
      });
      const occupiedInactiveTable = await db.diningTable.create({
        data: {
          areaId: activeArea.id,
          code: "T06OI",
          seats: 4,
          status: "INACTIVE",
          occupancy: "OCCUPIED",
        },
      });
      const occupiedInInactiveArea = await db.diningTable.create({
        data: {
          areaId: inactiveArea.id,
          code: "T06OIA",
          seats: 4,
          status: "ACTIVE",
          occupancy: "OCCUPIED",
        },
      });
      const occupiedInDeletedArea = await db.diningTable.create({
        data: {
          areaId: deletedArea.id,
          code: "T06ODA",
          seats: 4,
          status: "INACTIVE",
          occupancy: "OCCUPIED",
        },
      });

      // Authorization: EVENT_STAFF without tables.manage or sales.manage is rejected.
      assert.equal(
        (
          await json(
            await mutateTable(`/${salesTarget.id}/occupy`, "POST", undefined, eventCookie),
            403,
          )
        ).error.code,
        "FORBIDDEN",
      );

      // Missing and soft-deleted tables return 404 TABLE_NOT_FOUND.
      await Promise.all(
        [2147483647, deletedTable.id].map(async (missingId) => {
          assert.equal(
            (
              await json(
                await mutateTable(`/${missingId}/occupy`, "POST", undefined, salesCookie),
                404,
              )
            ).error.code,
            "TABLE_NOT_FOUND",
          );
        }),
      );

      // Already OCCUPIED live tables always return 409 TABLE_OCCUPIED regardless of table or area status and write no audit.
      await Promise.all(
        [
          occupiedInactiveTable.id,
          occupiedInInactiveArea.id,
          occupiedInDeletedArea.id,
        ].map(async (occupiedId) => {
          const beforeAudits = await db.auditLog.count({
            where: {
              entityType: "dining_tables",
              action: "RECORD_UPDATED",
              entityKey: { path: "$.id", equals: occupiedId },
            },
          });
          assert.equal(
            (
              await json(
                await mutateTable(`/${occupiedId}/occupy`, "POST", undefined, salesCookie),
                409,
              )
            ).error.code,
            "TABLE_OCCUPIED",
          );
          const afterAudits = await db.auditLog.count({
            where: {
              entityType: "dining_tables",
              action: "RECORD_UPDATED",
              entityKey: { path: "$.id", equals: occupiedId },
            },
          });
          assert.equal(afterAudits, beforeAudits);
        }),
      );

      // Unserviceable vacant tables return 422 TABLE_UNAVAILABLE or 422 AREA_UNAVAILABLE without changing occupancy or auditing.
      assert.equal(
        (
          await json(
            await mutateTable(`/${inactiveTable.id}/occupy`, "POST", undefined, salesCookie),
            422,
          )
        ).error.code,
        "TABLE_UNAVAILABLE",
      );
      await Promise.all(
        [vacantInInactiveArea, vacantInDeletedArea].map(async (areaBlockedTable) => {
          assert.equal(
            (
              await json(
                await mutateTable(
                  `/${areaBlockedTable.id}/occupy`,
                  "POST",
                  undefined,
                  salesCookie,
                ),
                422,
              )
            ).error.code,
            "AREA_UNAVAILABLE",
          );
        }),
      );

      // Happy path with sales.manage: locks only employee then dining table, returns 204, updates occupancy, and writes RECORD_UPDATED audit.
      const occupyLockOrder: string[] = [];
      let occupyTxCount = 0;
      await withWrappedTransaction(
        (work, tx) => {
          occupyTxCount += 1;
          return work(recordLockOrder(tx, occupyLockOrder));
        },
        async () => {
          const response = await mutateTable(
            `/${salesTarget.id}/occupy`,
            "POST",
            undefined,
            salesCookie,
          );
          assert.equal(response.status, 204);
          assert.equal(await response.text(), "");
        },
      );
      assert.equal(occupyTxCount, 1);
      assert.deepEqual(occupyLockOrder, [
        `employee:${sales.id}`,
        `table:${salesTarget.id}`,
      ]);

      const salesDetail = await json(
        await tableRequest(`/${salesTarget.id}`, salesCookie),
        200,
      );
      assert.equal(salesDetail.occupancy, "OCCUPIED");

      const salesAudit = await db.auditLog.findFirstOrThrow({
        where: {
          entityType: "dining_tables",
          action: "RECORD_UPDATED",
          entityKey: { path: "$.id", equals: salesTarget.id },
        },
        include: { employee: { select: { id: true, fullName: true } } },
      });
      assert.equal(salesAudit.employeeId, sales.id);
      assert.deepEqual(salesAudit.details, {
        before: { occupancy: "VACANT" },
        after: { occupancy: "OCCUPIED" },
      });
      assert.deepEqual(auditDetail(salesAudit).details, salesAudit.details);

      // Duplicate occupy on now-OCCUPIED table returns 409 TABLE_OCCUPIED and writes no additional audit.
      assert.equal(
        (
          await json(
            await mutateTable(`/${salesTarget.id}/occupy`, "POST", undefined, adminCookie),
            409,
          )
        ).error.code,
        "TABLE_OCCUPIED",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "RECORD_UPDATED",
            entityKey: { path: "$.id", equals: salesTarget.id },
          },
        }),
        1,
      );

      // Happy path with tables.manage (ADMIN).
      const adminOccupy = await mutateTable(
        `/${adminTarget.id}/occupy`,
        "POST",
        undefined,
        adminCookie,
      );
      assert.equal(adminOccupy.status, 204);
      const adminAudit = await db.auditLog.findFirstOrThrow({
        where: {
          entityType: "dining_tables",
          action: "RECORD_UPDATED",
          entityKey: { path: "$.id", equals: adminTarget.id },
        },
      });
      assert.equal(adminAudit.employeeId, admin.id);

      // Concurrent occupy attempts produce one 204 and one 409 TABLE_OCCUPIED, with only one occupancy audit.
      const raceTable = await json(
        await mutateTable("", "POST", {
          areaId: activeArea.id,
          code: "T06RC1",
          seats: 4,
        }),
        201,
      );
      const [occupyA, occupyB] = await Promise.all([
        mutateTable(`/${raceTable.id}/occupy`, "POST", undefined, salesCookie),
        mutateTable(`/${raceTable.id}/occupy`, "POST", undefined, adminCookie),
      ]);
      const pair = [occupyA, occupyB].sort((a, b) => a.status - b.status);
      assert.equal(pair[0].status, 204);
      assert.equal(pair[1].status, 409);
      assert.equal((await pair[1].json()).error.code, "TABLE_OCCUPIED");
      assert.equal(
        (
          await db.diningTable.findUniqueOrThrow({
            where: { id: raceTable.id },
          })
        ).occupancy,
        "OCCUPIED",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "RECORD_UPDATED",
            entityKey: { path: "$.id", equals: raceTable.id },
          },
        }),
        1,
      );

      // Concurrent occupy vs table deactivation serialize on the table lock.
      const patchRaceTable = await json(
        await mutateTable("", "POST", {
          areaId: activeArea.id,
          code: "T06RC2",
          seats: 4,
        }),
        201,
      );
      const [concurrentOccupy, concurrentDeactivate] = await Promise.all([
        mutateTable(`/${patchRaceTable.id}/occupy`, "POST", undefined, salesCookie),
        mutateTable(
          `/${patchRaceTable.id}`,
          "PATCH",
          { status: "INACTIVE" },
          adminCookie,
        ),
      ]);
      assert.ok(
        (concurrentOccupy.status === 204 &&
          concurrentDeactivate.status === 409 &&
          (await concurrentDeactivate.json()).error.code === "TABLE_OCCUPIED") ||
          (concurrentDeactivate.status === 200 &&
            concurrentOccupy.status === 422 &&
            (await concurrentOccupy.json()).error.code === "TABLE_UNAVAILABLE"),
        `Unexpected occupy/patch pair: ${concurrentOccupy.status}, ${concurrentDeactivate.status}`,
      );
    },
  );

  await context.test(
    "tables public order-creation seam locks, validates serviceability, and occupies idempotently without writing occupancy audits on MySQL",
    async () => {
      const seamArea = await json(
        await mutate("", "POST", { name: "Seam Active Area", kind: "REGULAR" }),
        201,
      );
      const seamTable = await json(
        await mutateTable("", "POST", {
          areaId: seamArea.id,
          code: "T06SM1",
          seats: 4,
        }),
        201,
      );
      const seamInactiveTable = await json(
        await mutateTable("", "POST", {
          areaId: seamArea.id,
          code: "T06SM2",
          seats: 4,
          status: "INACTIVE",
        }),
        201,
      );
      const seamDeletedTable = await json(
        await mutateTable("", "POST", {
          areaId: seamArea.id,
          code: "T06SM3",
          seats: 4,
        }),
        201,
      );
      assert.equal((await mutateTable(`/${seamDeletedTable.id}`, "DELETE")).status, 204);

      const seamInactiveArea = await json(
        await mutate("", "POST", {
          name: "Seam Inactive Area",
          kind: "REGULAR",
          status: "INACTIVE",
        }),
        201,
      );
      const tableInInactiveSeamArea = await db.diningTable.create({
        data: {
          areaId: seamInactiveArea.id,
          code: "T06SM4",
          seats: 4,
          status: "ACTIVE",
          occupancy: "VACANT",
        },
      });

      const auditsBefore = await db.auditLog.count({
        where: {
          entityType: "dining_tables",
          entityKey: { path: "$.id", equals: seamTable.id },
        },
      });

      // First order-creation call transitions VACANT -> OCCUPIED with no occupancy audit.
      await db.$transaction(
        async (tx) => {
          const locked = await lockTableContext(tx, seamTable.id);
          assert.equal(locked.id, seamTable.id);
          assert.equal(locked.area.status, "ACTIVE");
          assert.equal(locked.area.deletedAt, null);
          assertTableServiceable(locked);
          await occupyTable(tx, seamTable.id);
        },
        { isolationLevel: "ReadCommitted", timeout: 15000 },
      );

      assert.equal(
        (
          await db.diningTable.findUniqueOrThrow({
            where: { id: seamTable.id },
          })
        ).occupancy,
        "OCCUPIED",
      );

      // Repeated order-creation seam call on already OCCUPIED table is idempotent and writes no occupancy audit.
      await db.$transaction(
        async (tx) => {
          const locked = await lockTableContext(tx, seamTable.id);
          assertTableServiceable(locked);
          await occupyTable(tx, seamTable.id);
        },
        { isolationLevel: "ReadCommitted", timeout: 15000 },
      );

      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            entityKey: { path: "$.id", equals: seamTable.id },
          },
        }),
        auditsBefore,
      );

      // Missing and soft-deleted tables fail lockTableContext with 404 TABLE_NOT_FOUND.
      await Promise.all(
        [2147483647, seamDeletedTable.id].map(async (badId) => {
          await db.$transaction(
            async (tx) => {
              await assert.rejects(
                () => lockTableContext(tx, badId),
                (error) =>
                  error instanceof ApiError &&
                  error.status === 404 &&
                  error.code === "TABLE_NOT_FOUND",
              );
            },
            { isolationLevel: "ReadCommitted", timeout: 15000 },
          );
        }),
      );

      // Unserviceable table/area fail assertTableServiceable with 422.
      await db.$transaction(
        async (tx) => {
          const inactiveCtx = await lockTableContext(tx, seamInactiveTable.id);
          assert.throws(
            () => assertTableServiceable(inactiveCtx),
            (error) =>
              error instanceof ApiError &&
              error.status === 422 &&
              error.code === "TABLE_UNAVAILABLE",
          );

          const inactiveAreaCtx = await lockTableContext(
            tx,
            tableInInactiveSeamArea.id,
          );
          assert.throws(
            () => assertTableServiceable(inactiveAreaCtx),
            (error) =>
              error instanceof ApiError &&
              error.status === 422 &&
              error.code === "AREA_UNAVAILABLE",
          );
        },
        { isolationLevel: "ReadCommitted", timeout: 15000 },
      );
    },
  );

  await context.test(
    "table release enforces permissions, locking, strict error precedence, inactive-state release, audits, payment independence, and order-seam serialization",
    async () => {
      const releaseArea = await json(
        await mutate("", "POST", { name: "Release Active Area", kind: "REGULAR" }),
        201,
      );
      const releaseInactiveArea = await json(
        await mutate("", "POST", {
          name: "Release Inactive Area",
          kind: "REGULAR",
          status: "INACTIVE",
        }),
        201,
      );
      const releaseDeletedArea = await db.serviceArea.create({
        data: {
          name: "Release Deleted Area",
          kind: "REGULAR",
          status: "INACTIVE",
          deletedAt: new Date("2026-12-01T00:00:00.000Z"),
        },
      });

      const category = await db.menuCategory.create({
        data: { name: "Release Coffee" },
      });
      const menuItem = await db.menuItem.create({
        data: {
          categoryId: category.id,
          name: "House Espresso",
          unitPrice: 45000,
          status: "AVAILABLE",
        },
      });

      const walkInTable = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07W1",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${walkInTable.id}/occupy`, "POST", undefined, salesCookie))
          .status,
        204,
      );

      const deletedTable = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07D1",
          seats: 2,
        }),
        201,
      );
      assert.equal((await mutateTable(`/${deletedTable.id}`, "DELETE")).status, 204);

      // Authorization: EVENT_STAFF without tables.manage or sales.manage is rejected without refreshing idle activity.
      const beforeForbiddenIdle = new Date(Date.now() - 120_000);
      await db.authSession.updateMany({
        where: { employeeId: event.id },
        data: { updatedAt: beforeForbiddenIdle },
      });
      assert.equal(
        (
          await json(
            await mutateTable(`/${walkInTable.id}/release`, "POST", undefined, eventCookie),
            403,
          )
        ).error.code,
        "FORBIDDEN",
      );
      const afterForbiddenIdle = await db.authSession.findFirstOrThrow({
        where: { employeeId: event.id },
        select: { updatedAt: true },
      });
      assert.equal(afterForbiddenIdle.updatedAt.getTime(), beforeForbiddenIdle.getTime());

      // Missing and soft-deleted tables return 404 TABLE_NOT_FOUND.
      await Promise.all(
        [2147483647, deletedTable.id].map(async (missingId) => {
          assert.equal(
            (
              await json(
                await mutateTable(`/${missingId}/release`, "POST", undefined, salesCookie),
                404,
              )
            ).error.code,
            "TABLE_NOT_FOUND",
          );
        }),
      );

      // Vacant table without orders returns 409 TABLE_NOT_OCCUPIED.
      const plainVacant = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07V1",
          seats: 2,
        }),
        201,
      );
      assert.equal(
        (
          await json(
            await mutateTable(`/${plainVacant.id}/release`, "POST", undefined, salesCookie),
            409,
          )
        ).error.code,
        "TABLE_NOT_OCCUPIED",
      );

      // Precedence: vacant table that ALSO has an OPEN order and an unserved item returns 409 TABLE_NOT_OCCUPIED first.
      const vacantWithBlockers = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07V2",
          seats: 4,
        }),
        201,
      );
      await db.order.create({
        data: {
          createdInShiftId: shift.id,
          serviceType: "DINE_IN",
          diningTableId: vacantWithBlockers.id,
          status: "OPEN",
          totalAmount: 90000,
          orderItems: {
            create: {
              menuItemId: menuItem.id,
              quantity: 2,
              preparedQuantity: 0,
              cancelledQuantity: 0,
              unitPrice: 45000,
            },
          },
        },
      });
      assert.equal(
        (
          await json(
            await mutateTable(
              `/${vacantWithBlockers.id}/release`,
              "POST",
              undefined,
              salesCookie,
            ),
            409,
          )
        ).error.code,
        "TABLE_NOT_OCCUPIED",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: vacantWithBlockers.id },
          },
        }),
        0,
      );

      // Precedence: occupied table with an OPEN order (even with unserved items) returns 409 TABLE_HAS_OPEN_ORDER.
      const openOrderTable = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07O1",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${openOrderTable.id}/occupy`, "POST", undefined, salesCookie))
          .status,
        204,
      );
      await db.order.create({
        data: {
          createdInShiftId: shift.id,
          serviceType: "DINE_IN",
          diningTableId: openOrderTable.id,
          status: "OPEN",
          totalAmount: 45000,
          orderItems: {
            create: {
              menuItemId: menuItem.id,
              quantity: 1,
              preparedQuantity: 0,
              cancelledQuantity: 0,
              unitPrice: 45000,
            },
          },
        },
      });
      assert.equal(
        (
          await json(
            await mutateTable(
              `/${openOrderTable.id}/release`,
              "POST",
              undefined,
              salesCookie,
            ),
            409,
          )
        ).error.code,
        "TABLE_HAS_OPEN_ORDER",
      );
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: openOrderTable.id } }))
          .occupancy,
        "OCCUPIED",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: openOrderTable.id },
          },
        }),
        0,
      );

      // Occupied table with a PAID order containing an unserved item (prepared + cancelled < quantity) returns 409 TABLE_HAS_UNSERVED_ITEMS.
      const unservedTable = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07U1",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${unservedTable.id}/occupy`, "POST", undefined, salesCookie))
          .status,
        204,
      );
      await db.order.create({
        data: {
          createdInShiftId: shift.id,
          serviceType: "DINE_IN",
          diningTableId: unservedTable.id,
          status: "PAID",
          totalAmount: 135000,
          orderItems: {
            create: [
              {
                menuItemId: menuItem.id,
                quantity: 2,
                preparedQuantity: 2,
                cancelledQuantity: 0,
                unitPrice: 45000,
              },
              {
                menuItemId: menuItem.id,
                quantity: 3,
                preparedQuantity: 1,
                cancelledQuantity: 1,
                unitPrice: 45000,
              },
            ],
          },
        },
      });
      assert.equal(
        (
          await json(
            await mutateTable(
              `/${unservedTable.id}/release`,
              "POST",
              undefined,
              salesCookie,
            ),
            409,
          )
        ).error.code,
        "TABLE_HAS_UNSERVED_ITEMS",
      );
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: unservedTable.id } }))
          .occupancy,
        "OCCUPIED",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: unservedTable.id },
          },
        }),
        0,
      );

      // Happy path with sales.manage on occupied table with no orders (walk-in):
      // locks only employee then dining table, refreshes idle, returns 204, sets VACANT, writes TABLE_RELEASED audit.
      const beforeSalesReleaseIdle = new Date(Date.now() - 120_000);
      await db.authSession.updateMany({
        where: { employeeId: sales.id },
        data: { updatedAt: beforeSalesReleaseIdle },
      });
      const releaseLockOrder: string[] = [];
      let releaseTxCount = 0;
      await withWrappedTransaction(
        (work, tx) => {
          releaseTxCount += 1;
          return work(recordLockOrder(tx, releaseLockOrder));
        },
        async () => {
          const response = await mutateTable(
            `/${walkInTable.id}/release`,
            "POST",
            undefined,
            salesCookie,
          );
          assert.equal(response.status, 204);
          assert.equal(await response.text(), "");
        },
      );
      assert.equal(releaseTxCount, 1);
      assert.deepEqual(releaseLockOrder, [
        `employee:${sales.id}`,
        `table:${walkInTable.id}`,
      ]);
      const afterSalesReleaseIdle = await db.authSession.findFirstOrThrow({
        where: { employeeId: sales.id },
        select: { updatedAt: true },
      });
      assert.ok(afterSalesReleaseIdle.updatedAt.getTime() > beforeSalesReleaseIdle.getTime());

      const releasedDetail = await json(
        await tableRequest(`/${walkInTable.id}`, salesCookie),
        200,
      );
      assert.equal(releasedDetail.occupancy, "VACANT");

      const releaseAudit = await db.auditLog.findFirstOrThrow({
        where: {
          entityType: "dining_tables",
          action: "TABLE_RELEASED",
          entityKey: { path: "$.id", equals: walkInTable.id },
        },
        include: { employee: { select: { id: true, fullName: true } } },
      });
      assert.equal(releaseAudit.employeeId, sales.id);
      assert.deepEqual(releaseAudit.details, {
        tableId: walkInTable.id,
        areaId: releaseArea.id,
        code: "T07W1",
        before: { occupancy: "OCCUPIED" },
        after: { occupancy: "VACANT" },
      });
      assert.deepEqual(auditDetail(releaseAudit).details, releaseAudit.details);

      // Double release on now-VACANT table returns 409 TABLE_NOT_OCCUPIED and writes no additional audit.
      assert.equal(
        (
          await json(
            await mutateTable(`/${walkInTable.id}/release`, "POST", undefined, adminCookie),
            409,
          )
        ).error.code,
        "TABLE_NOT_OCCUPIED",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: walkInTable.id },
          },
        }),
        1,
      );

      // Cancelled orders and their remaining unserved items do not block release.
      const cancelledOrderTable = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07C1",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${cancelledOrderTable.id}/occupy`, "POST", undefined, salesCookie))
          .status,
        204,
      );
      await db.order.create({
        data: {
          createdInShiftId: shift.id,
          serviceType: "DINE_IN",
          diningTableId: cancelledOrderTable.id,
          status: "CANCELLED",
          totalAmount: 90000,
          orderItems: {
            create: {
              menuItemId: menuItem.id,
              quantity: 2,
              preparedQuantity: 0,
              cancelledQuantity: 0,
              unitPrice: 45000,
            },
          },
        },
      });
      assert.equal(
        (
          await mutateTable(
            `/${cancelledOrderTable.id}/release`,
            "POST",
            undefined,
            adminCookie,
          )
        ).status,
        204,
      );
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: cancelledOrderTable.id } }))
          .occupancy,
        "VACANT",
      );
      const adminReleaseAudit = await db.auditLog.findFirstOrThrow({
        where: {
          entityType: "dining_tables",
          action: "TABLE_RELEASED",
          entityKey: { path: "$.id", equals: cancelledOrderTable.id },
        },
      });
      assert.equal(adminReleaseAudit.employeeId, admin.id);

      // Payment independence (direct DB fixtures): persisted PAID order (all items prepared or cancelled),
      // SUCCEEDED PaymentTransaction, and PaymentAllocation leave the table OCCUPIED until explicit release.
      const paidTable = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07P1",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${paidTable.id}/occupy`, "POST", undefined, salesCookie)).status,
        204,
      );
      const paidShift = await db.cashierShift.create({
        data: { employeeId: admin.id, openedAt: new Date(Date.now() - 3_600_000) },
      });
      const paidOrder = await db.order.create({
        data: {
          createdInShiftId: paidShift.id,
          serviceType: "DINE_IN",
          diningTableId: paidTable.id,
          status: "PAID",
          totalAmount: 225000,
          orderItems: {
            create: [
              {
                menuItemId: menuItem.id,
                quantity: 2,
                preparedQuantity: 2,
                cancelledQuantity: 0,
                unitPrice: 45000,
              },
              {
                menuItemId: menuItem.id,
                quantity: 1,
                preparedQuantity: 0,
                cancelledQuantity: 1,
                unitPrice: 45000,
              },
              {
                menuItemId: menuItem.id,
                quantity: 3,
                preparedQuantity: 2,
                cancelledQuantity: 1,
                unitPrice: 45000,
              },
            ],
          },
        },
      });
      const cancelledSibling = await db.order.create({
        data: {
          createdInShiftId: paidShift.id,
          serviceType: "DINE_IN",
          diningTableId: paidTable.id,
          status: "OPEN",
          totalAmount: 45000,
        },
      });
      await db.order.update({
        where: { id: cancelledSibling.id },
        data: { status: "CANCELLED" },
      });
      const paymentTx = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: paidShift.id,
          kind: "COLLECTION",
          method: "CASH",
          amount: 225000,
          status: "SUCCEEDED",
          cashTendered: 250000,
        },
      });
      await db.paymentAllocation.create({
        data: {
          transactionId: paymentTx.id,
          amount: 225000,
          orderId: paidOrder.id,
        },
      });
      await db.cashierShift.update({
        where: { id: paidShift.id },
        data: { closedAt: new Date() },
      });

      // Persisted payment records, order cancellation, and shift closing never change occupancy automatically.
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: paidTable.id } })).occupancy,
        "OCCUPIED",
      );
      const paidBeforeRelease = await json(
        await tableRequest(`/${paidTable.id}`, salesCookie),
        200,
      );
      assert.equal(paidBeforeRelease.occupancy, "OCCUPIED");
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: paidTable.id },
          },
        }),
        0,
      );

      // Explicit release now succeeds (all items prepared or cancelled) and writes TABLE_RELEASED.
      assert.equal(
        (await mutateTable(`/${paidTable.id}/release`, "POST", undefined, salesCookie))
          .status,
        204,
      );
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: paidTable.id } })).occupancy,
        "VACANT",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: paidTable.id },
          },
        }),
        1,
      );

      // Release does not require active table or area status (inconsistent occupied tables can become VACANT).
      const inactiveOccupied = await db.diningTable.create({
        data: {
          areaId: releaseArea.id,
          code: "T07OI1",
          seats: 4,
          status: "INACTIVE",
          occupancy: "OCCUPIED",
        },
      });
      const occupiedInInactiveArea = await db.diningTable.create({
        data: {
          areaId: releaseInactiveArea.id,
          code: "T07OI2",
          seats: 4,
          status: "ACTIVE",
          occupancy: "OCCUPIED",
        },
      });
      const occupiedInDeletedArea = await db.diningTable.create({
        data: {
          areaId: releaseDeletedArea.id,
          code: "T07OI3",
          seats: 4,
          status: "INACTIVE",
          occupancy: "OCCUPIED",
        },
      });
      await Promise.all(
        [
          inactiveOccupied,
          occupiedInInactiveArea,
          occupiedInDeletedArea,
        ].map(async (inconsistent) => {
          assert.equal(
            (await mutateTable(`/${inconsistent.id}/release`, "POST", undefined, salesCookie))
              .status,
            204,
          );
          assert.equal(
            (await db.diningTable.findUniqueOrThrow({ where: { id: inconsistent.id } }))
              .occupancy,
            "VACANT",
          );
        }),
      );

      // Transaction atomicity: if writing the TABLE_RELEASED audit fails, occupancy rolls back to OCCUPIED.
      const rollbackTable = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07RB1",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${rollbackTable.id}/occupy`, "POST", undefined, salesCookie))
          .status,
        204,
      );
      await withWrappedTransaction(
        (work, tx) => {
          const proxiedTx = new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop === "auditLog") {
                return new Proxy(target.auditLog, {
                  get(modelTarget, modelProp, modelReceiver) {
                    if (modelProp === "create") {
                      return () => {
                        throw new Error("Simulated audit failure");
                      };
                    }
                    return Reflect.get(modelTarget, modelProp, modelReceiver);
                  },
                });
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return work(proxiedTx);
        },
        async () => {
          const failed = await mutateTable(
            `/${rollbackTable.id}/release`,
            "POST",
            undefined,
            salesCookie,
          );
          assert.equal(failed.status, 500);
        },
      );
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: rollbackTable.id } }))
          .occupancy,
        "OCCUPIED",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: rollbackTable.id },
          },
        }),
        0,
      );

      // Concurrent double release produces one 204 and one 409 TABLE_NOT_OCCUPIED, with only one TABLE_RELEASED audit.
      const doubleReleaseTable = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07RC1",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (
          await mutateTable(
            `/${doubleReleaseTable.id}/occupy`,
            "POST",
            undefined,
            salesCookie,
          )
        ).status,
        204,
      );
      const [relA, relB] = await Promise.all([
        mutateTable(`/${doubleReleaseTable.id}/release`, "POST", undefined, salesCookie),
        mutateTable(`/${doubleReleaseTable.id}/release`, "POST", undefined, adminCookie),
      ]);
      const releasePair = [relA, relB].sort((a, b) => a.status - b.status);
      assert.equal(releasePair[0].status, 204);
      assert.equal(releasePair[1].status, 409);
      assert.equal((await releasePair[1].json()).error.code, "TABLE_NOT_OCCUPIED");
      assert.equal(
        (
          await db.diningTable.findUniqueOrThrow({
            where: { id: doubleReleaseTable.id },
          })
        ).occupancy,
        "VACANT",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: doubleReleaseTable.id },
          },
        }),
        1,
      );

      // Simulated future order creation through tables.public.ts serializes with release:
      // Case A: order creation acquires lockTableContext first, holds lock while HTTP release starts,
      // then inserts OPEN order and commits -> release unblocks and rejects with 409 TABLE_HAS_OPEN_ORDER.
      const seamRaceA = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07SR1",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${seamRaceA.id}/occupy`, "POST", undefined, salesCookie)).status,
        204,
      );
      let signalLockHeld!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        signalLockHeld = resolve;
      });
      let allowOrderCommit!: () => void;
      const canCommitOrder = new Promise<void>((resolve) => {
        allowOrderCommit = resolve;
      });

      const orderFirstPromise = db.$transaction(
        async (tx) => {
          const ctx = await lockTableContext(tx, seamRaceA.id);
          signalLockHeld();
          await canCommitOrder;
          assertTableServiceable(ctx);
          await occupyTable(tx, seamRaceA.id);
          return tx.order.create({
            data: {
              createdInShiftId: shift.id,
              serviceType: "DINE_IN",
              diningTableId: seamRaceA.id,
              status: "OPEN",
              totalAmount: 45000,
            },
          });
        },
        { isolationLevel: "ReadCommitted", timeout: 15000 },
      );

      let signalReleaseReachedLock!: () => void;
      const releaseReachedLock = new Promise<void>((resolve) => {
        signalReleaseReachedLock = resolve;
      });
      let blockedReleasePromise: Promise<Response> | undefined;
      try {
        await awaitSignal(lockHeld, orderFirstPromise, "order transaction");
        await withWrappedTransaction(
          (work, tx) =>
            work(signalOnLockQuery(
              tx,
              "FROM dining_tables WHERE id =",
              seamRaceA.id,
              signalReleaseReachedLock,
            )),
          async () => {
            const releasePromise = mutateTable(
              `/${seamRaceA.id}/release`,
              "POST",
              undefined,
              salesCookie,
            );
            blockedReleasePromise = releasePromise;
            await awaitSignal(
              releaseReachedLock,
              releasePromise,
              "release request",
            );
            allowOrderCommit();
          },
        );

        if (!blockedReleasePromise) {
          throw new Error("release request was not started");
        }
        const [createdOrderA, releaseAfterOrderA] = await Promise.all([
          orderFirstPromise,
          blockedReleasePromise,
        ]);
        assert.equal(createdOrderA.status, "OPEN");
        assert.equal(releaseAfterOrderA.status, 409);
        assert.equal(
          (await releaseAfterOrderA.json()).error.code,
          "TABLE_HAS_OPEN_ORDER",
        );
        assert.equal(
          (await db.diningTable.findUniqueOrThrow({ where: { id: seamRaceA.id } }))
            .occupancy,
          "OCCUPIED",
        );
        assert.equal(
          await db.auditLog.count({
            where: {
              entityType: "dining_tables",
              action: "TABLE_RELEASED",
              entityKey: { path: "$.id", equals: seamRaceA.id },
            },
          }),
          0,
        );
      } finally {
        allowOrderCommit();
        await orderFirstPromise.catch(() => {});
        await blockedReleasePromise?.catch(() => {});
      }

      // Case B: release acquires the table row lock first and commits VACANT while simulated order creation
      // waits on lockTableContext; once unblocked, the order seam re-occupies the table and inserts the OPEN order,
      // leaving the table OCCUPIED (never VACANT with an OPEN order).
      const seamRaceBFirst = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07SR2",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${seamRaceBFirst.id}/occupy`, "POST", undefined, salesCookie))
          .status,
        204,
      );
      let signalReleaseLocked!: () => void;
      const releaseLocked = new Promise<void>((resolve) => {
        signalReleaseLocked = resolve;
      });
      let allowReleaseFinish!: () => void;
      const canFinishRelease = new Promise<void>((resolve) => {
        allowReleaseFinish = resolve;
      });
      let pausedRelease = false;

      let orderAfterReleasePromise:
        | Promise<{ id: number; status: string }>
        | undefined;
      await withWrappedTransaction(
        (work, tx) => {
          const proxiedTx = new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop === "$queryRaw") {
                return async (strings: TemplateStringsArray, ...values: unknown[]) => {
                  const result = await target.$queryRaw(strings, ...values);
                  if (
                    !pausedRelease &&
                    matchesLock(strings, values, "FROM dining_tables WHERE id =", seamRaceBFirst.id)
                  ) {
                    pausedRelease = true;
                    signalReleaseLocked();
                    await canFinishRelease;
                  }
                  return result;
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return work(proxiedTx);
        },
        async () => {
          const releaseFirstPromise = mutateTable(
            `/${seamRaceBFirst.id}/release`,
            "POST",
            undefined,
            salesCookie,
          );
          try {
            await awaitSignal(releaseLocked, releaseFirstPromise, "release request");
            let signalOrderReachedLock!: () => void;
            const orderReachedLock = new Promise<void>((resolve) => {
              signalOrderReachedLock = resolve;
            });
            orderAfterReleasePromise = db.$transaction(
              async (rawTx) => {
                const tx = signalOnLockQuery(
                  rawTx,
                  "FROM dining_tables WHERE id =",
                  seamRaceBFirst.id,
                  signalOrderReachedLock,
                );
                const ctx = await lockTableContext(tx, seamRaceBFirst.id);
                assertTableServiceable(ctx);
                await occupyTable(tx, seamRaceBFirst.id);
                return tx.order.create({
                  data: {
                    createdInShiftId: shift.id,
                    serviceType: "DINE_IN",
                    diningTableId: seamRaceBFirst.id,
                    status: "OPEN",
                    totalAmount: 45000,
                  },
                });
              },
              { isolationLevel: "ReadCommitted", timeout: 15000 },
            );
            await awaitSignal(
              orderReachedLock,
              orderAfterReleasePromise,
              "order transaction",
            );
          } finally {
            allowReleaseFinish();
            await releaseFirstPromise.catch(() => {});
            await orderAfterReleasePromise?.catch(() => {});
          }
          const releaseFirstRes = await releaseFirstPromise;
          assert.equal(releaseFirstRes.status, 204);
        },
      );
      if (!orderAfterReleasePromise) {
        throw new Error("order transaction was not started");
      }
      const createdOrderBFirst = await orderAfterReleasePromise;
      assert.equal(createdOrderBFirst.status, "OPEN");
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: seamRaceBFirst.id } }))
          .occupancy,
        "OCCUPIED",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            entityType: "dining_tables",
            action: "TABLE_RELEASED",
            entityKey: { path: "$.id", equals: seamRaceBFirst.id },
          },
        }),
        1,
      );

      // Case C: concurrent race (Promise.all) between simulated order creation via tables.public.ts
      // and HTTP release can NEVER leave an OPEN order on a VACANT table.
      const seamRaceB = await json(
        await mutateTable("", "POST", {
          areaId: releaseArea.id,
          code: "T07SR3",
          seats: 4,
        }),
        201,
      );
      assert.equal(
        (await mutateTable(`/${seamRaceB.id}/occupy`, "POST", undefined, salesCookie)).status,
        204,
      );
      const [raceOrderB, raceReleaseB] = await Promise.all([
        db.$transaction(
          async (tx) => {
            const ctx = await lockTableContext(tx, seamRaceB.id);
            assertTableServiceable(ctx);
            await occupyTable(tx, seamRaceB.id);
            return tx.order.create({
              data: {
                createdInShiftId: shift.id,
                serviceType: "DINE_IN",
                diningTableId: seamRaceB.id,
                status: "OPEN",
                totalAmount: 45000,
              },
            });
          },
          { isolationLevel: "ReadCommitted", timeout: 15000 },
        ),
        mutateTable(`/${seamRaceB.id}/release`, "POST", undefined, salesCookie),
      ]);
      assert.equal(raceOrderB.status, "OPEN");
      const finalRaceBTable = await db.diningTable.findUniqueOrThrow({
        where: { id: seamRaceB.id },
      });
      const finalRaceBOpenOrders = await db.order.count({
        where: { diningTableId: seamRaceB.id, status: "OPEN" },
      });
      assert.equal(finalRaceBOpenOrders, 1);
      // Invariant: an OPEN order can never remain on a VACANT table.
      assert.equal(finalRaceBTable.occupancy, "OCCUPIED");
      assert.ok(
        raceReleaseB.status === 204 ||
          (raceReleaseB.status === 409 &&
            (await raceReleaseB.json()).error.code === "TABLE_HAS_OPEN_ORDER"),
        `Unexpected concurrent release/order-seam outcome: ${raceReleaseB.status}`,
      );
    },
  );
});
