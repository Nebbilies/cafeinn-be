import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import mariadb from "mariadb";
import { buildDemoData } from "../prisma/seed/demo-data.ts";
import { DemoSeedPasswordError, populate } from "../prisma/seed/populate.ts";
import { upgradeDemoProfitReports } from "../prisma/seed/upgrade-profit.ts";
import { createApp } from "../src/app.ts";
import { formatDatabaseDate } from "../src/common/utils/calendar-date.ts";
import { createDatabaseOptions } from "../src/database/connection-options.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { lockPeriodExpenseRevisions } from "../src/modules/expenses/expenses.public.ts";
import { expenseOutput } from "../src/modules/expenses/expenses.schema.ts";
import { MAX_REPORT_EXPENSES } from "../src/modules/profit-reports/constants/profit-reports.constants.ts";
import {
  expenseSummaryOutput,
  reportOutput,
} from "../src/modules/profit-reports/profit-reports.schema.ts";
import { serve } from "./support/http-fixture.ts";

const target = process.env.PROFIT_TEST_DATABASE_URL;
const url = URL.parse(target ?? "");
if (
  !target ||
  !url ||
  url.protocol !== "mysql:" ||
  !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
  !/^\/cafeinn_profit_test_[a-z0-9_]+$/.test(url.pathname) ||
  url.search ||
  url.hash
) {
  throw new Error(
    "PROFIT_TEST_DATABASE_URL must select a fresh migrated loopback profit report test database.",
  );
}
process.env.DATABASE_URL = target;
const scenario = process.env.PROFIT_TEST_FIXTURE;
if (scenario !== "legacy" && scenario !== "current")
  throw new Error("Choose PROFIT_TEST_FIXTURE current or legacy.");

const referenceDate = "2026-12-05";
const path = "/api/v1/profit-reports";

test(`profit reports use the real MySQL schema with the ${scenario} seed`, async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);
  assert.equal(
    await db.employee.count(),
    0,
    "Test database must be freshly migrated and empty",
  );
  assert.equal(await db.profitReport.count(), 0);

  const fixture = buildDemoData(referenceDate, scenario);
  const password = randomBytes(128).toString("hex");
  await assert.rejects(
    populate(db, fixture, referenceDate, undefined),
    DemoSeedPasswordError,
  );
  await assert.rejects(populate(db, fixture, referenceDate, password + "a"), {
    message: "DEMO_SEED_PASSWORD must be at most 256 characters.",
  });
  assert.equal(await db.employee.count(), 0);
  assert.equal(await populate(db, fixture, referenceDate, password), "created");
  assert.equal(
    await populate(db, fixture, referenceDate, undefined),
    "unchanged",
  );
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
  const cookie = await login("admin");
  const request = (
    method: string,
    resource: string,
    body?: unknown,
    session = cookie,
  ) =>
    fetch(base + resource, {
      method,
      headers: { cookie: session, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  if (scenario === "legacy") {
    assert.equal((await request("GET", `${path}/1`)).status, 409);
    const before = await db.profitReport.findMany({ orderBy: { id: "asc" } });
    const sourceCounts = await Promise.all([
      db.order.count(),
      db.expenseEntry.count(),
      db.paymentTransaction.count(),
    ]);
    const auditCount = await db.auditLog.count({
      where: { entityType: "ProfitReport" },
    });
    assert.deepEqual(await upgradeDemoProfitReports(db, false), {
      referenceDate,
      reportIds: [1, 2, 3],
      state: "ready",
    });
    assert.deepEqual(
      await db.profitReport.findMany({ orderBy: { id: "asc" } }),
      before,
    );
    assert.equal((await upgradeDemoProfitReports(db, true)).state, "upgraded");
    assert.equal((await upgradeDemoProfitReports(db, true)).state, "unchanged");
    assert.equal(
      await db.auditLog.count({ where: { entityType: "ProfitReport" } }),
      auditCount + 3,
    );
    assert.deepEqual(
      await Promise.all([
        db.order.count(),
        db.expenseEntry.count(),
        db.paymentTransaction.count(),
      ]),
      sourceCounts,
    );
    const after = await db.profitReport.findMany({ orderBy: { id: "asc" } });
    const identity = ({
      id,
      fromDate,
      toDate,
      version,
    }: (typeof after)[number]) => ({ id, fromDate, toDate, version });
    assert.deepEqual(after.map(identity), before.map(identity));
    const upgraded = reportOutput.parse(
      await (await request("GET", `${path}/1`)).json(),
    );
    assert.equal(upgraded.status, "PROVISIONAL");
    assert.equal(upgraded.createdById, 1);
    for (const code of ["A", "D"])
      assert.equal(
        upgraded.lines.find((line) => line.code === code)?.dataStatus,
        "MISSING_DATA",
      );
    assert.equal(
      upgraded.lines.find(({ code }) => code === "B")?.amount,
      2_050_000,
    );
    assert.equal((await request("POST", `${path}/1/check`)).status, 409);
    return;
  }

  assert.equal((await upgradeDemoProfitReports(db, false)).state, "unchanged");
  const initial = reportOutput.parse(
    await (await request("GET", `${path}/1`)).json(),
  );
  assert.equal(initial.status, "CHECKED");
  assert.equal(
    initial.lines.find(({ code }) => code === "B")?.amount,
    2_050_000,
  );
  const otherCookie = await login("admin.sales");
  let releaseExpenseReads!: () => void;
  const expenseReadsReady = new Promise<void>((resolve) => {
    releaseExpenseReads = resolve;
  });
  let expenseReads = 0;
  let lateExpenseId: number | undefined;
  const reader = db.$extends({
    query: {
      expenseEntry: {
        async findMany({ args, query }) {
          expenseReads++;
          if (expenseReads === 2) {
            // Both reviews have read revenue. Commit before either can read expenses.
            try {
              const lateExpense = await db.expenseEntry.create({
                data: {
                  occurredOn: fixture.profitReport[2].fromDate,
                  category: "H4",
                  amount: 10_000,
                  description: "Committed after the review snapshot began",
                },
              });
              lateExpenseId = lateExpense.id;
            } finally {
              releaseExpenseReads();
            }
          }
          await expenseReadsReady;
          return query(args);
        },
      },
    },
  });
  const originalTransaction = db.$transaction;
  db.$transaction = reader.$transaction.bind(
    reader,
  ) as typeof originalTransaction;
  const gateTimeout = setTimeout(releaseExpenseReads, 5_000);
  let checkResponses: Response[];
  try {
    checkResponses = await Promise.all([
      request("POST", `${path}/3/check`),
      request("POST", `${path}/3/check`, undefined, otherCookie),
    ]);
  } finally {
    clearTimeout(gateTimeout);
    db.$transaction = originalTransaction;
  }
  assert.equal(expenseReads, 2);
  assert.ok(
    lateExpenseId,
    "the expense write must occur between both reviews' source reads",
  );
  for (const response of checkResponses) {
    const body = await response.json();
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal(body.error.code, "REPORT_EXPENSES_CHANGED");
  }
  assert.equal(
    (await db.profitReport.findUniqueOrThrow({ where: { id: 3 } })).status,
    "PROVISIONAL",
  );
  await db.expenseEntry.delete({ where: { id: lateExpenseId } });

  const [checked, concurrent] = await Promise.all(
    [
      request("POST", `${path}/3/check`),
      request("POST", `${path}/3/check`, undefined, otherCookie),
    ].map(async (pending) => {
      const response = await pending;
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return reportOutput.parse(body);
    }),
  );
  assert.deepEqual(concurrent, checked);
  assert.equal(checked.status, "CHECKED");
  assert.ok(checked.checkedAt);
  assert.deepEqual(
    await (await request("POST", `${path}/3/check`)).json(),
    checked,
  );
  assert.equal(
    await db.auditLog.count({
      where: {
        entityType: "ProfitReport",
        entityKey: { path: "$.id", equals: 3 },
        action: "REPORT_CHECKED",
      },
    }),
    1,
  );

  const writer = await mariadb.createConnection(createDatabaseOptions(target));
  try {
    await writer.query("SET SESSION innodb_lock_wait_timeout = 1");
    await db.$transaction(
      async (tx) => {
        const outside = fixture.expenseEntry.at(-1)!;
        const inside = fixture.expenseEntry[0];
        const occupiedDay = formatDatabaseDate(inside.occurredOn);
        const limit = MAX_REPORT_EXPENSES + 1;
        const locked = await lockPeriodExpenseRevisions(
          tx,
          occupiedDay,
          occupiedDay,
          limit,
        );
        assert.deepEqual(
          locked.find(({ id }) => id === inside.id),
          { id: inside.id, revision: 1 },
        );
        assert.deepEqual(
          await lockPeriodExpenseRevisions(
            tx,
            checked.fromDate,
            checked.toDate,
            limit,
          ),
          [],
        );

        const moveExpense =
          "UPDATE expense_entries SET occurred_on = ?, revision = revision + 1 WHERE id = ?";
        const writes: [string, (number | string)[]][] = [
          [
            "UPDATE expense_entries SET amount = amount + 1, revision = revision + 1 WHERE id = ?",
            [inside.id],
          ],
          [
            "UPDATE expense_entries SET voided_at = CURRENT_TIMESTAMP(3), revision = revision + 1 WHERE id = ?",
            [inside.id],
          ],
          [moveExpense, ["2026-12-31", inside.id]],
          [moveExpense, [checked.fromDate, outside.id]],
          [
            `INSERT INTO expense_entries (category, amount, occurred_on, description, updated_at)
              VALUES ('H4', 1, ?, 'Lock fixture', CURRENT_TIMESTAMP(3))`,
            [checked.fromDate],
          ],
        ];
        for (const [sql, args] of writes) {
          await assert.rejects(writer.query(sql, args), {
            code: "ER_LOCK_WAIT_TIMEOUT",
          });
        }
      },
      { isolationLevel: "RepeatableRead", timeout: 10_000 },
    );
  } finally {
    await writer.end();
  }

  const period = { fromDate: "2026-12-31", toDate: "2026-12-31" };
  const expenseResponse = await request("POST", "/api/v1/expenses", {
    sourceCode: "TEST/DEC2026/H4",
    category: "H4",
    amount: 1000,
    allocationEndsOn: period.toDate,
    description: "December utility test",
  });
  assert.equal(expenseResponse.status, 201);
  const expense = expenseOutput.parse(await expenseResponse.json());
  const summary = expenseSummaryOutput.parse(
    await (
      await request(
        "GET",
        path + "/expense-summary?" + new URLSearchParams(period),
      )
    ).json(),
  );
  const h4 = summary.categories.find(({ code }) => code === "H4")!;
  assert.equal(h4.recordedAmount, 1000);
  const input = {
    ...period,
    expenseConfirmations: [
      { code: "H4", digest: h4.digest, note: "Verified utility statement" },
    ],
  };
  const response = await request("POST", path, input);
  assert.equal(response.status, 201);
  const snapshot = reportOutput.parse(await response.json());
  assert.equal(snapshot.lines.find(({ code }) => code === "H4")?.amount, 1000);
  assert.equal(
    snapshot.lines.find(({ code }) => code === "A")?.dataStatus,
    "MISSING_DATA",
  );
  assert.equal(
    (await request("POST", `${path}/${snapshot.id}/check`)).status,
    409,
  );
  const second = reportOutput.parse(
    await (await request("POST", path, input)).json(),
  );
  assert.equal(second.version, snapshot.version + 1);
  await assert.rejects(
    db.profitReport.create({
      data: {
        fromDate: new Date(period.fromDate),
        toDate: new Date(period.toDate),
        version: snapshot.version,
        status: "PROVISIONAL",
        dataCompleteness: "MISSING_DATA",
      },
    }),
    { code: "P2002" },
  );

  const simultaneous = await Promise.all([
    request("POST", path, input),
    request("POST", path, input, otherCookie),
  ]);
  const statuses = simultaneous
    .map(({ status }) => status)
    .sort((a, b) => a - b);
  assert.ok(
    statuses[0] === 201 && (statuses[1] === 201 || statuses[1] === 409),
  );
  for (const result of simultaneous) {
    if (result.status === 409)
      assert.equal((await result.json()).error.code, "REPORT_VERSION_CONFLICT");
  }
  const versions = await db.profitReport.findMany({
    where: {
      fromDate: new Date(period.fromDate),
      toDate: new Date(period.toDate),
    },
    orderBy: { version: "asc" },
    select: { version: true },
  });
  assert.deepEqual(
    versions.map(({ version }) => version),
    statuses[1] === 201 ? [1, 2, 3, 4] : [1, 2, 3],
  );

  assert.equal(
    (
      await request("PATCH", `/api/v1/expenses/${expense.id}`, {
        revision: expense.revision,
        amount: 2000,
        reason: "Updated utility document",
      })
    ).status,
    200,
  );
  const stale = await request("POST", path, input);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, "REPORT_EXPENSES_CHANGED");
  assert.deepEqual(
    await (await request("GET", `${path}/${snapshot.id}`)).json(),
    snapshot,
  );
  const csv = await request("GET", `${path}/${snapshot.id}/export`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type") ?? "", /^text\/csv/);
  assert.match(await csv.text(), /"H4",1000,/);
});
