import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { expenseOutput } from "../src/modules/expenses/expenses.schema.ts";
import { serve } from "./support/http-fixture.ts";

function isolatedDatabaseUrl(value: string | undefined) {
  const url = URL.parse(value ?? "");
  if (
    !value ||
    !url ||
    url.protocol !== "mysql:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !/^\/cafeinn_expense_test_[a-z0-9_]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "EXPENSE_TEST_DATABASE_URL must point to a fresh migrated loopback expense test database.",
    );
  }
  return value;
}

// The ordinary offline suite does not run this file.
process.env.DATABASE_URL = isolatedDatabaseUrl(
  process.env.EXPENSE_TEST_DATABASE_URL,
);

test("expense dates, unique source keys and concurrent revisions through HTTP and MySQL", async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);
  assert.equal(
    await db.employee.count(),
    0,
    "Test database must be freshly migrated and empty",
  );
  assert.equal(await db.expenseEntry.count(), 0);
  const permission = await db.permission.create({
    data: { code: "expenses.manage" },
  });
  const admin = await db.role.create({
    data: {
      name: "ADMIN",
      rolePermissions: { create: { permissionId: permission.id } },
    },
  });
  const sales = await db.role.create({ data: { name: "SALES_STAFF" } });
  const password = "test-expenses-123";
  const passwordHash = await hashPassword(password);
  for (const [username, roleId] of [
    ["admin1", admin.id],
    ["admin2", admin.id],
    ["sales1", sales.id],
  ] as const) {
    await db.employee.create({
      data: {
        username,
        email: `${username}@example.test`,
        fullName: username,
        status: "ACTIVE",
        passwordHash,
        employeeRoles: { create: { roleId } },
      },
    });
  }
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
  const [firstCookie, secondCookie, salesCookie] = await Promise.all([
    login("admin1"),
    login("admin2"),
    login("sales1"),
  ]);

  function request(
    method: string,
    path = "",
    body?: unknown,
    cookie = firstCookie,
  ) {
    return fetch(base + "/api/v1/expenses" + path, {
      method,
      headers: { cookie, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  assert.equal((await request("GET", "", undefined, salesCookie)).status, 403);
  const input = {
    sourceCode: "UTILITY/2026-11",
    category: "H4",
    amount: 500_000,
    allocationEndsOn: "2026-11-30",
    monthlyStatementReceivedOn: "2026-12-02",
    allocationBasis: "November electricity statement",
    description: "Electricity",
  };
  const created = await Promise.all([
    request("POST", "", input),
    request("POST", "", input, secondCookie),
  ]);
  assert.deepEqual(
    created.map(({ status }) => status).sort((a, b) => a - b),
    [201, 409],
  );
  const expense = expenseOutput.parse(
    await created.find(({ status }) => status === 201)!.json(),
  );
  assert.equal(
    (await created.find(({ status }) => status === 409)!.json()).error.code,
    "EXPENSE_SOURCE_CONFLICT",
  );
  assert.equal(expense.occurredOn, "2026-12-31");
  assert.equal(expense.allocationEndsOn, "2026-11-30");
  assert.equal(expense.monthlyStatementReceivedOn, "2026-12-02");
  assert.deepEqual(
    await (await request("GET", `/${expense.id}`)).json(),
    expense,
  );
  const november = await (
    await request("GET", "?fromDate=2026-11-01&toDate=2026-11-30")
  ).json();
  assert.equal(november.pagination.totalItems, 0);
  const december = await (
    await request("GET", "?fromDate=2026-12-01&toDate=2026-12-31")
  ).json();
  assert.deepEqual(december.items, [expense]);

  const patch = { revision: 1, reason: "Document correction", amount: 600_000 };
  const updated = await Promise.all([
    request("PATCH", `/${expense.id}`, patch),
    request("PATCH", `/${expense.id}`, patch, secondCookie),
  ]);
  assert.deepEqual(
    updated.map(({ status }) => status).sort((a, b) => a - b),
    [200, 409],
  );
  const corrected = expenseOutput.parse(
    await (await request("GET", `/${expense.id}`)).json(),
  );
  assert.equal(corrected.revision, 2);
  assert.equal(corrected.amount, 600_000);
  assert.equal(corrected.monthlyStatementReceivedOn, "2026-12-02");

  const originalTransaction = db.$transaction;
  const instrumented = db.$extends({
    query: {
      expenseEntry: {
        async updateMany({ args, query }) {
          if (args.data.voidedAt) {
            // Advance the row to the submitted future revision if cancel reaches its write.
            const intervening = await request(
              "PATCH",
              `/${expense.id}`,
              {
                revision: corrected.revision,
                amount: corrected.amount + 1,
                reason: "Concurrent statement correction",
              },
              secondCookie,
            );
            assert.equal(intervening.status, 200);
          }
          return query(args);
        },
      },
    },
  });
  db.$transaction = instrumented.$transaction.bind(
    instrumented,
  ) as typeof originalTransaction;
  try {
    const futureCancel = await request("POST", `/${expense.id}/cancel`, {
      revision: corrected.revision + 1,
      reason: "Cancellation based on a future revision",
    });
    assert.equal(futureCancel.status, 409);
    assert.equal(
      (await futureCancel.json()).error.code,
      "EXPENSE_STATE_CONFLICT",
    );
    assert.deepEqual(
      await (await request("GET", `/${expense.id}`)).json(),
      corrected,
    );
  } finally {
    db.$transaction = originalTransaction;
  }

  const voidResponse = await request("POST", `/${expense.id}/cancel`, {
    revision: 2,
    reason: "Duplicate original statement",
  });
  assert.equal(voidResponse.status, 200);
  const canceled = expenseOutput.parse(await voidResponse.json());
  assert.ok(canceled.voidedAt);
  assert.deepEqual(
    await (await request("GET", `/${expense.id}`)).json(),
    canceled,
  );
  assert.equal((await request("POST", "", input)).status, 409);
  assert.equal((await (await request("GET")).json()).pagination.totalItems, 0);
  const pastEnd = await (
    await request("GET", "?status=voided&page=2&pageSize=1")
  ).json();
  assert.deepEqual(pastEnd, {
    items: [],
    pagination: { page: 2, pageSize: 1, totalItems: 1, totalPages: 1 },
  });

  const audits = await db.auditLog.findMany({
    where: { entityType: "ExpenseEntry" },
    orderBy: { id: "asc" },
  });
  assert.deepEqual(
    audits.map(({ action }) => action),
    ["RECORD_CREATED", "RECORD_UPDATED", "RECORD_DELETED"],
  );
  assert.ok(audits.every(({ employeeId }) => employeeId !== null));
  assert.deepEqual(
    (audits[2].details as { before: unknown; after: unknown }).before,
    corrected,
  );
  assert.deepEqual(
    (audits[2].details as { before: unknown; after: unknown }).after,
    canceled,
  );
});
