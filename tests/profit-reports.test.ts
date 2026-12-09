import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildDemoData } from "../prisma/seed/demo-data.ts";
import { DEMO_MARKER, DEMO_VERSION } from "../prisma/seed/demo-seed.constants.ts";
import { assertLegacyProfitSnapshot } from "../prisma/seed/legacy-profit-snapshot.ts";
import { upgradeDemoProfitReports } from "../prisma/seed/upgrade-profit.ts";
import { validateDemoData } from "../prisma/seed/validate-data.ts";
import { createApp } from "../src/app.ts";
import type { Prisma, PrismaClient } from "../src/generated/prisma/client.ts";
import { reportSnapshotAudit } from "../src/modules/profit-reports/profit-reports.schema.ts";
import { serve } from "./support/http-fixture.ts";

const reports = "/api/v1/profit-reports";
const referenceDate = "2026-12-05";

test("profit reports protect their HTTP routes and publish JSON and CSV contracts", async (context) => {
  const base = await serve(createApp(), context);
  for (const [method, path] of [
    ["GET", reports],
    ["POST", reports],
    ["GET", reports + "/expense-summary"],
    ["GET", reports + "/revenue-summary"],
    ["GET", reports + "/1"],
    ["POST", reports + "/1/check"],
    ["GET", reports + "/1/export"],
  ]) {
    const response = await fetch(base + path, { method });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
  const origin = await fetch(base + reports, {
    method: "POST",
    headers: { Origin: "https://outside.example" },
  });
  assert.equal(origin.status, 403);
  const invalid = await fetch(
    base + reports + "/expense-summary?fromDate=2026-12-03&toDate=2026-12-01",
    {
      headers: { cookie: "cafeinn_session=" + "a".repeat(64) },
    },
  );
  assert.equal(invalid.status, 400);
  const spec = await (await fetch(base + "/api-docs.json")).json();
  assert.deepEqual(spec.paths[reports].post.security, [{ staffCookie: [] }]);
  assert.ok(
    spec.paths[reports].post.responses[201].content["application/json"],
  );
  assert.ok(spec.paths[reports].post.requestBody.content["application/json"].schema.properties.revenueConfirmations);
  assert.match(spec.paths[reports + "/revenue-summary"].get.description, /reports\.manage/);
  const detail = spec.paths[reports + "/{id}"].get.responses[200]
    .content["application/json"].schema;
  const revenueEntry = detail.properties.lines.items.properties.revenueEvidence
    .properties.entries.items;
  assert.deepEqual(new Set(revenueEntry.required), new Set(["sourceId", "amount", "occurredOn"]));
  assert.equal(revenueEntry.properties.amount.type, "integer");
  assert.equal(revenueEntry.properties.occurredOn.format, "date");
  assert.match(
    spec.paths[reports + "/{id}/check"].post.description,
    /reports\.manage/,
  );
  assert.ok(
    spec.paths[reports + "/{id}/export"].get.responses[200].content["text/csv"],
  );
});

test("new seed uses the BM28 mapping and preserves per-period evidence", () => {
  const fixture = buildDemoData(referenceDate);
  const line = (reportId: number, code: string) =>
    fixture.profitReportLine.find(
      (row) => row.reportId === reportId && row.id === code,
    );
  const total = (entries: { amount: number | null }[]) =>
    entries.reduce((sum, { amount }) => sum + (amount ?? 0), 0);
  assert.equal(line(1, "B")?.amount, total(fixture.eventSurcharge));
  assert.equal(line(1, "C")?.amount, total(fixture.roomRental));
  assert.equal(
    line(1, "D")?.amount,
    total(fixture.refundRequest.filter((row) => row.status === "COMPLETED")),
  );
  assert.equal(line(2, "F")?.amount, null);
  assert.equal(line(3, "A")?.dataStatus, "NO_ACTIVITY");
  assert.equal(fixture.profitReport[0].status, "CHECKED");
  const creation = fixture.auditLog.find(
    ({ action }) => action === "REPORT_CREATED",
  )!;
  const evidence = reportSnapshotAudit.parse(creation.details);
  assert.equal(
    total(evidence.revenueEvidence!.find(({ code }) => code === "A")!.entries),
    line(1, "A")?.amount,
  );
  assert.equal(
    evidence.expenseEvidence.find(({ code }) => code === "H4")!.evidence.entries
      .length,
    4,
  );
  assert.equal(
    fixture.expenseEntry.filter(({ sourceCode }) => sourceCode).length,
    fixture.expenseEntry.length,
  );
  const currentCost = evidence.expenseEvidence.find(
    ({ code }) => code === "F",
  )!.evidence;
  assert.equal(currentCost.confirmedById, 1);
  assert.equal(total(currentCost.entries), line(1, "F")?.amount);

  const upgradeCreation = buildDemoData(referenceDate, "upgrade").auditLog.find(
    ({ action }) => action === "REPORT_CREATED",
  )!;
  const upgradeEvidence = reportSnapshotAudit.parse(upgradeCreation.details);
  const legacyCost = upgradeEvidence.expenseEvidence.find(
    ({ code }) => code === "F",
  )!.evidence;
  assert.equal(legacyCost.confirmedById, null);
  assert.equal(total(legacyCost.entries), total(currentCost.entries));
});

test("demo validation caps completed and reserved refunds per original allocation", () => {
  const target = buildDemoData(referenceDate);
  const completed = target.refundRequest.filter(({ status }) => status === "COMPLETED");
  const fullyRefunded = completed.at(-1)!;
  const allocationId = fullyRefunded.allocationId;
  const reservation = target.refundRequest.find(({ status }) => status === "APPROVED")!;
  Object.assign(reservation, { allocationId, amount: 1 });
  assert.throws(() => validateDemoData(target), /refunds and reservations exceed allocation/);
  reservation.status = "REJECTED";
  assert.doesNotThrow(() => validateDemoData(target));
  Object.assign(completed[0], { allocationId, amount: 1 });
  assert.throws(() => validateDemoData(target), /refunds and reservations exceed allocation/);
});

test("legacy profit reports match the original captured snapshot and reject drift", () => {
  for (const date of [
    "1971-01-01",
    "2026-11-24",
    referenceDate,
    "2037-12-01",
  ]) {
    assertLegacyProfitSnapshot(buildDemoData(date, "legacy"), date);
  }
  const variations = [
    (fixture: ReturnType<typeof buildDemoData>) => {
      fixture.profitReport[0].version++;
    },
    (fixture: ReturnType<typeof buildDemoData>) => {
      fixture.profitReportLine[0].amount = 1;
    },
    (fixture: ReturnType<typeof buildDemoData>) => {
      fixture.auditLog.find(
        ({ action }) => action === "REPORT_CREATED",
      )!.employeeId = null;
    },
  ];
  for (const change of variations) {
    const fixture = buildDemoData(referenceDate, "legacy");
    change(fixture);
    assert.throws(
      () => assertLegacyProfitSnapshot(fixture, referenceDate),
      /captured original seed/,
    );
  }
});

test("demo upgrade CLI explains conflicting flags and sanitizes database failures", () => {
  const script = fileURLToPath(
    new URL("../prisma/upgrade-demo-profit.ts", import.meta.url),
  );
  const env = { ...process.env, DATABASE_URL: "invalid-test-url" };
  const conflicting = spawnSync(
    process.execPath,
    [script, "--apply", "--dry-run"],
    { env, encoding: "utf8" },
  );
  assert.equal(conflicting.status, 1);
  assert.equal(
    conflicting.stderr.trim(),
    "Choose either --dry-run or --apply.",
  );

  const unexpected = spawnSync(process.execPath, [script, "--dry-run"], {
    env,
    encoding: "utf8",
  });
  assert.equal(unexpected.status, 1);
  assert.match(unexpected.stderr, /^Demo report upgrade failed\./);
  assert.doesNotMatch(unexpected.stderr, /invalid-test-url/);
});

test("seed upgrade previews, replaces only three legacy reports and is idempotent", async () => {
  const fixture = buildDemoData(referenceDate, "legacy");
  const changedReports: number[] = [];
  const changedLines: Pick<Prisma.ProfitReportLineUpdateArgs, "where" | "data">[] = [];
  const auditRows = fixture.auditLog
    .filter(({ action }) => action === "REPORT_CREATED")
    .reverse();
  const tx = {
    $queryRaw: async () => [],
    systemSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        assert.equal(where.key, DEMO_MARKER);
        return {
          value: JSON.stringify({
            version: DEMO_VERSION,
            referenceDate,
            orders: 150,
          }),
        };
      },
    },
    profitReport: {
      findMany: async () => structuredClone(fixture.profitReport),
      update: async ({ where }: { where: { id: number } }) => {
        changedReports.push(where.id);
      },
    },
    profitReportLine: {
      findMany: async () => structuredClone(fixture.profitReportLine),
      update: async ({ where, data }: Prisma.ProfitReportLineUpdateArgs) => {
        changedLines.push({ where, data });
      },
    },
    auditLog: {
      findMany: async () => auditRows.slice(),
      create: async ({ data }: { data: (typeof auditRows)[number] }) => {
        auditRows.unshift(data);
      },
    },
    eventSurcharge: {
      findMany: async () => structuredClone(fixture.eventSurcharge),
    },
    eventCheckIn: {
      findMany: async () => structuredClone(fixture.eventCheckIn),
    },
    roomRental: {
      findMany: async () =>
        structuredClone(
          fixture.roomRental.filter(({ checkedOutAt }) => checkedOutAt),
        ),
    },
    expenseEntry: {
      findMany: async () =>
        structuredClone(
          fixture.expenseEntry.map((row) => ({
            ...row,
            sourceCode: null,
            revision: 1,
            voidedAt: null,
          })),
        ),
    },
  };
  const client = {
    $transaction: async (work: (input: typeof tx) => unknown) => work(tx),
  } as unknown as PrismaClient;
  assert.equal((await upgradeDemoProfitReports(client, false)).state, "ready");
  assert.deepEqual(changedReports, []);
  fixture.profitReportLine[0].amount = 1;
  await assert.rejects(
    upgradeDemoProfitReports(client, false),
    /differ from the original fixture/,
  );
  await assert.rejects(
    upgradeDemoProfitReports(client, true),
    /differ from the original fixture/,
  );
  assert.deepEqual(changedReports, []);
  fixture.profitReportLine[0].amount = buildDemoData(
    referenceDate,
    "legacy",
  ).profitReportLine[0].amount;
  assert.equal(
    (await upgradeDemoProfitReports(client, true)).state,
    "upgraded",
  );
  assert.deepEqual(changedReports, [1, 2, 3]);
  assert.equal(changedLines.length, 30);
  const upgraded = buildDemoData(referenceDate, "upgrade");
  assert.deepEqual(changedLines, upgraded.profitReportLine.map(({ reportId, id, amount, dataStatus, notes }) => ({
    where: { reportId_id: { reportId, id } },
    data: { amount, dataStatus, notes },
  })));
  assert.deepEqual(
    auditRows.slice(0, 3).map(({ employeeId }) => employeeId),
    [1, 1, 1],
  );
  assert.equal(
    (await upgradeDemoProfitReports(client, true)).state,
    "unchanged",
  );
  assert.equal(changedReports.length, 3);
  assert.equal(changedLines.length, 30);
  assert.equal(upgraded.profitReport[0].status, "PROVISIONAL");
  assert.equal(
    upgraded.profitReportLine.find(
      ({ reportId, id }) => reportId === 1 && id === "A",
    )?.amount,
    null,
  );
});
