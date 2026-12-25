import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import test from "node:test";
import mariadb from "mariadb";
import { confirmDemoRevenue } from "../prisma/seed/confirm-demo-revenue.ts";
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
  reportSnapshotAudit,
  revenueSummaryOutput,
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

  async function revenueSummary(period: { fromDate: string; toDate: string }) {
    const query = new URLSearchParams({ fromDate: period.fromDate, toDate: period.toDate });
    const response = await request("GET", `${path}/revenue-summary?${query}`);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return revenueSummaryOutput.parse(body);
  }

  async function reconciliation({ fromDate, toDate }: { fromDate: string; toDate: string }) {
    const query = new URLSearchParams({ fromDate, toDate });
    const expenses = expenseSummaryOutput.parse(await (
      await request("GET", `${path}/expense-summary?${query}`)
    ).json());
    const revenue = await revenueSummary({ fromDate, toDate });
    assert.ok(expenses.categories.every(({ canConfirm }) => canConfirm));
    assert.ok(revenue.lines.every(({ canConfirm }) => canConfirm), JSON.stringify(revenue));
    return {
      fromDate, toDate,
      expenseConfirmations: expenses.categories.map(({ code, digest }) => ({ code, digest, note: "Expense source reconciled" })),
      revenueConfirmations: revenue.lines.map(({ code, digest }) => ({ code, digest, note: "Revenue source reconciled" })),
    };
  }

  async function create(input: Awaited<ReturnType<typeof reconciliation>>) {
    const response = await request("POST", path, input);
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    return reportOutput.parse(body);
  }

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
    const sources = await revenueSummary(upgraded);
    assert.equal(sources.lines.find(({ code }) => code === "A")?.canConfirm, false);
    assert.equal(sources.lines.find(({ code }) => code === "D")?.canConfirm, false);
    await assert.rejects(confirmDemoRevenue(db, false), /differ from the current fixture/);
    return;
  }

  assert.equal((await upgradeDemoProfitReports(db, false)).state, "unchanged");
  const initialResponse = await request("GET", `${path}/1`);
  assert.equal(initialResponse.status, 200);
  const initial = reportOutput.parse(await initialResponse.json());
  assert.equal(initial.status, "CHECKED");
  assert.equal(
    initial.lines.find(({ code }) => code === "B")?.amount,
    2_050_000,
  );
  const creation = await db.auditLog.findFirstOrThrow({
    where: {
      action: "REPORT_CREATED",
      entityType: "ProfitReport",
      entityKey: { path: "$.id", equals: initial.id },
    },
    orderBy: { id: "desc" },
    select: { details: true },
  });
  const { revenueEvidence } = reportSnapshotAudit.parse(creation.details);
  assert.ok(revenueEvidence);
  for (const { code, entries } of revenueEvidence) {
    assert.ok(entries.length > 0);
    const line = initial.lines.find((entry) => entry.code === code);
    assert.deepEqual(line?.revenueEvidence?.entries, entries);
    assert.equal(line?.amount, entries.reduce((total, entry) => total + entry.amount, 0));
    if (code === "D") assert.ok(entries.every(({ reference }) => /PaymentTransaction:\d+/.test(reference ?? "")));
  }
  assert.equal((await confirmDemoRevenue(db, false)).state, "unchanged");
  for (const { id } of fixture.profitReport.filter(({ dataCompleteness }) => dataCompleteness === "COMPLETE")) {
    const saved = await db.auditLog.findFirstOrThrow({ where: {
      action: "REPORT_CREATED", entityType: "ProfitReport", entityKey: { path: "$.id", equals: id },
    } });
    const evidence = reportSnapshotAudit.parse(saved.details);
    const row = fixture.profitReport.find((report) => report.id === id)!;
    const summary = await revenueSummary({
      fromDate: formatDatabaseDate(row.fromDate), toDate: formatDatabaseDate(row.toDate),
    });
    for (const line of summary.lines) {
      const confirmed = evidence.revenueEvidence?.find(({ code }) => code === line.code);
      assert.equal(confirmed?.confirmedById, 1);
      assert.equal(confirmed?.revenueDigest, line.digest);
    }
    await db.auditLog.update({ where: { id: saved.id }, data: { details: {
      expenseEvidence: evidence.expenseEvidence,
      revenueEvidence: evidence.revenueEvidence!.map(({ code, entries }) => ({ code, entries: entries.map(
        ({ sourceId, amount, occurredOn }) => ({ sourceId: sourceId.split(":")[1], amount, occurredOn }),
      ) })),
    } } });
  }
  const refundAudits = fixture.auditLog.filter(({ action }) => action === "REFUND_COMPLETED");
  for (const saved of refundAudits) {
    const { transactionId, amount } = saved.details as { transactionId: number; amount: number };
    await db.auditLog.update({ where: { id: saved.id }, data: { details: { transactionId, amount } } });
  }
  const beforeConfirm = await db.auditLog.count();
  assert.equal((await request("POST", `${path}/3/check`)).status, 409);
  const preview = spawnSync(process.execPath, [
    "prisma/upgrade-demo-profit.ts", "--confirm-revenue", "--dry-run",
  ], { encoding: "utf8" });
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout), {
    referenceDate, reportIds: [1, 3], refundAudits: refundAudits.length, state: "ready",
  });
  assert.equal(await db.auditLog.count(), beforeConfirm);
  const oldRefundAudit = await db.auditLog.findUniqueOrThrow({ where: { id: refundAudits[0].id } });
  assert.ok(!Object.hasOwn(oldRefundAudit.details as object, "revenueImpact"));
  const source = fixture.eventSurcharge[0];
  await db.eventSurcharge.update({ where: { id: source.id }, data: { amount: { increment: 1 } } });
  await assert.rejects(confirmDemoRevenue(db, false), /differ from the current fixture/);
  await assert.rejects(confirmDemoRevenue(db, true), /differ from the current fixture/);
  assert.equal(await db.auditLog.count(), beforeConfirm);
  await db.eventSurcharge.update({ where: { id: source.id }, data: { amount: source.amount } });
  assert.equal((await confirmDemoRevenue(db, true)).state, "upgraded");
  assert.equal(await db.auditLog.count(), beforeConfirm + 2);
  assert.equal((await confirmDemoRevenue(db, true)).state, "unchanged");
  assert.equal((await request("POST", `${path}/3/check`)).status, 200);
  const incomplete = reportOutput.parse(await (await request("GET", `${path}/2`)).json());
  assert.equal(incomplete.dataCompleteness, "MISSING_DATA");
  assert.ok(incomplete.lines.every(({ revenueEvidence }) => !revenueEvidence?.confirmedById));
  const populatedInput = await reconciliation(initial);
  const populated = await create(populatedInput);
  assert.equal(populated.status, "PROVISIONAL");
  assert.deepEqual(populated.totals, initial.totals);
  for (const code of ["A", "B", "C", "D"]) {
    const line = populated.lines.find((row) => row.code === code)!;
    assert.equal(line.dataStatus, "AVAILABLE");
    assert.equal(line.revenueEvidence?.confirmedById, 1);
  }
  const surcharge = fixture.eventSurcharge[0];
  await db.eventSurcharge.update({ where: { id: surcharge.id }, data: { amount: { increment: 1 } } });
  const staleReview = await request("POST", `${path}/${populated.id}/check`);
  assert.equal(staleReview.status, 409);
  assert.equal((await staleReview.json()).error.code, "REPORT_REVENUE_CHANGED");
  assert.deepEqual(await (await request("GET", `${path}/${populated.id}`)).json(), populated);
  const staleCreate = await request("POST", path, populatedInput);
  assert.equal(staleCreate.status, 409);
  assert.equal((await staleCreate.json()).error.code, "REPORT_REVENUE_CHANGED");
  const corrected = await create(await reconciliation(initial));
  assert.equal(corrected.version, populated.version + 1);
  const correctedReview = await request("POST", `${path}/${corrected.id}/check`);
  assert.equal(correctedReview.status, 200);
  assert.equal(reportOutput.parse(await correctedReview.json()).status, "CHECKED");
  await db.eventSurcharge.update({ where: { id: surcharge.id }, data: { amount: surcharge.amount } });

  const empty = await create(await reconciliation({
    fromDate: formatDatabaseDate(fixture.profitReport[2].fromDate),
    toDate: formatDatabaseDate(fixture.profitReport[2].toDate),
  }));
  assert.ok(empty.lines.every(({ amount, dataStatus }) => amount === 0 && dataStatus === "NO_ACTIVITY"));
  assert.deepEqual(empty.totals, { E: 0, G: 0, H: 0, I: 0, J: null, outcome: "BREAK_EVEN" });
  const emptyCheck = `${path}/${empty.id}/check`;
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
      request("POST", emptyCheck),
      request("POST", emptyCheck, undefined, otherCookie),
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
    (await db.profitReport.findUniqueOrThrow({ where: { id: empty.id } })).status,
    "PROVISIONAL",
  );
  await db.expenseEntry.delete({ where: { id: lateExpenseId } });

  const [checked, concurrent] = await Promise.all(
    [
      request("POST", emptyCheck),
      request("POST", emptyCheck, undefined, otherCookie),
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
    await (await request("POST", emptyCheck)).json(),
    checked,
  );
  assert.equal(
    await db.auditLog.count({
      where: {
        entityType: "ProfitReport",
        entityKey: { path: "$.id", equals: empty.id },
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

  const lastInstant = new Date("2026-12-31T16:59:59.999Z");
  const midnight = new Date("2026-12-31T17:00:00.000Z");
  const item = await db.orderItem.create({
    data: {
      orderId: fixture.order[0].id, menuItemId: fixture.menuItem[0].id,
      createdAt: lastInstant, updatedAt: midnight, quantity: 2,
      preparedQuantity: 2, unitPrice: 10_000,
    },
  });
  await db.auditLog.createMany({
    data: [lastInstant, midnight].map((createdAt) => ({
      action: "ITEM_PREPARED", entityType: "OrderItem", entityKey: { id: item.id },
      createdAt, details: { quantity: 1, unitPrice: item.unitPrice },
    })),
  });

  const january = { fromDate: "2027-01-01", toDate: "2027-01-01" };
  const deduction = {
    action: "RECORD_CREATED" as const,
    entityType: "RevenueDeduction",
    entityKey: { id: "effective-jan-2027" },
    createdAt: new Date("2027-01-03T02:00:00.000Z"),
    details: { effectiveOn: january.fromDate, amount: 3000, sourceReference: `OrderItem:${item.id}` },
  };
  await db.auditLog.create({ data: deduction });
  const decemberTotals = await revenueSummary(period);
  const januaryTotals = await revenueSummary(january);
  assert.equal(decemberTotals.lines.find(({ code }) => code === "A")?.recordedAmount, 10_000);
  assert.equal(januaryTotals.lines.find(({ code }) => code === "A")?.recordedAmount, 10_000);
  assert.equal(januaryTotals.lines.find(({ code }) => code === "D")?.recordedAmount, 3000);
  const januaryInput = await reconciliation(january);
  const januaryReport = await create(januaryInput);
  assert.equal(januaryReport.totals.E, 7000);

  await db.auditLog.create({ data: { ...deduction, details: { ...deduction.details, effectiveOn: period.fromDate } } });
  const duplicate = (await revenueSummary(january)).lines.find(({ code }) => code === "D")!;
  assert.equal(duplicate.canConfirm, false);
  assert.match(duplicate.issues.join(" "), /more than once/);
  const duplicateReview = await request("POST", `${path}/${januaryReport.id}/check`);
  assert.equal(duplicateReview.status, 409);
  assert.equal((await duplicateReview.json()).error.code, "REPORT_REVENUE_CHANGED");
  const unsupported = await request("POST", path, {
    ...januaryInput,
    revenueConfirmations: [{ code: "D", digest: duplicate.digest, note: "Attempt to override duplicate evidence" }],
  });
  assert.equal(unsupported.status, 409);
  assert.equal((await unsupported.json()).error.code, "REPORT_REVENUE_UNVERIFIED");

  const refund = fixture.refundRequest.find(({ status }) => status === "COMPLETED")!;
  const refundEvent = fixture.auditLog.find(({ action, entityKey }) =>
    action === "REFUND_COMPLETED" && JSON.stringify(entityKey) === JSON.stringify({ id: refund.id }),
  )!;
  await db.auditLog.update({
    where: { id: refundEvent.id },
    data: { details: { transactionId: refund.refundTransactionId, amount: refund.amount, revenueImpact: { kind: "EXCLUDED" } } },
  });
  const afterExclusion = (await revenueSummary(initial)).lines.find(({ code }) => code === "D")!;
  assert.equal(afterExclusion.canConfirm, true);
  assert.equal(afterExclusion.recordedAmount, initial.lines.find(({ code }) => code === "D")!.amount! - refund.amount);

  const originalRefundTransaction = fixture.paymentTransaction.find(({ id }) => id === refund.refundTransactionId)!;
  const relinked = await db.paymentTransaction.create({ data: { ...originalRefundTransaction, id: undefined, bankReference: null } });
  await db.paymentTransaction.update({ where: { id: originalRefundTransaction.id }, data: { status: "PENDING" } });
  await db.refundRequest.update({ where: { id: refund.id }, data: { refundTransactionId: relinked.id } });
  await db.auditLog.update({ where: { id: refundEvent.id }, data: { details: {
    transactionId: relinked.id, amount: refund.amount, revenueImpact: { kind: "EXCLUDED" },
  } } });
  const rebound = (await revenueSummary(initial)).lines.find(({ code }) => code === "D")!;
  assert.equal(rebound.canConfirm, true);
  assert.equal(rebound.recordedAmount, afterExclusion.recordedAmount);
  assert.notEqual(rebound.digest, afterExclusion.digest);

  const allocation = fixture.paymentAllocation.find(({ id }) => id === refund.allocationId)!;
  const excess = await db.paymentTransaction.create({ data: {
    ...originalRefundTransaction, id: undefined, bankReference: null, amount: allocation.amount,
  } });
  const extraRefund = await db.refundRequest.create({ data: {
    ...refund,
    id: undefined,
    amount: allocation.amount,
    refundTransactionId: excess.id,
    returnedItems: refund.returnedItems ?? undefined,
  } });
  await db.auditLog.create({ data: {
    action: "REFUND_COMPLETED", entityType: "RefundRequest", entityKey: { id: extraRefund.id },
    createdAt: refundEvent.createdAt, details: {
      transactionId: excess.id, amount: extraRefund.amount, revenueImpact: { kind: "DEDUCTION", key: "excess-refund" },
    },
  } });
  const overRefunded = (await revenueSummary(initial)).lines.find(({ code }) => code === "D")!;
  assert.equal(overRefunded.canConfirm, false);
  assert.match(overRefunded.issues.join(" "), /exceed the original allocation/);

  const february = { fromDate: "2027-02-03", toDate: "2027-02-03" };
  const nextDay = { fromDate: "2027-02-04", toDate: "2027-02-04" };
  const inFebruary = new Date("2027-02-03T02:00:00.000Z");
  await db.refundRequest.update({ where: { id: refund.id }, data: { updatedAt: inFebruary } });
  await db.auditLog.update({ where: { id: refundEvent.id }, data: {
    createdAt: new Date("2027-02-04T02:00:00.000Z"),
    details: { transactionId: relinked.id, amount: refund.amount },
  } });
  await db.auditLog.create({ data: {
    action: "RECORD_CREATED", entityType: "RevenueDeduction", createdAt: inFebruary,
    details: { effectiveOn: nextDay.fromDate, amount: "invalid" },
  } });
  const outside = (await revenueSummary(february)).lines.find(({ code }) => code === "D")!;
  assert.equal(outside.canConfirm, true);
  assert.equal(outside.recordedAmount, 0);
  const inside = (await revenueSummary(nextDay)).lines.find(({ code }) => code === "D")!;
  assert.equal(inside.canConfirm, false);
  assert.match(inside.issues.join(" "), /completed refund lacks verified completion or revenue impact/);
  assert.match(inside.issues.join(" "), /effective deduction lacks valid/);

  const orphanDay = { fromDate: "2027-03-01", toDate: "2027-03-01" };
  const orphanTime = new Date("2027-03-01T02:00:00.000Z");
  await db.paymentTransaction.create({ data: {
    ...originalRefundTransaction, id: undefined, bankReference: null, createdAt: orphanTime, updatedAt: orphanTime,
  } });
  const orphan = (await revenueSummary(orphanDay)).lines.find(({ code }) => code === "D")!;
  assert.equal(orphan.canConfirm, false);
  assert.match(orphan.issues.join(" "), /no completed refund request/);
  assert.equal(orphan.recordedAmount, 0);
});
