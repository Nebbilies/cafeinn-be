import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDemoData,
  DEMO_MARKER,
  DEMO_VERSION,
} from "../prisma/seed/demo-data.ts";
import { upgradeDemoProfitReports } from "../prisma/seed/upgrade-profit.ts";
import { createApp } from "../src/app.ts";
import type { PrismaClient } from "../src/generated/prisma/client.ts";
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
});

test("seed upgrade previews, replaces only three legacy reports and is idempotent", async () => {
  const fixture = buildDemoData(referenceDate, "legacy");
  const changedReports: number[] = [];
  const changedLines: number[] = [];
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
      update: async ({
        where,
      }: {
        where: { reportId_id: { reportId: number } };
      }) => {
        changedLines.push(where.reportId_id.reportId);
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
  assert.equal(
    (await upgradeDemoProfitReports(client, true)).state,
    "unchanged",
  );
  assert.equal(changedReports.length, 3);
  const upgraded = buildDemoData(referenceDate, "upgrade");
  assert.equal(upgraded.profitReport[0].status, "PROVISIONAL");
  assert.equal(
    upgraded.profitReportLine.find(
      ({ reportId, id }) => reportId === 1 && id === "A",
    )?.amount,
    null,
  );
});
