import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import type { Transaction } from "../src/database/transaction.ts";
import type { EventScheduleNotification } from "../src/generated/prisma/client.ts";
import { sendPendingScheduleNotifications } from "../src/modules/event-schedules/schedule-notifications.ts";

function pendingNotice(id: number, event: string): EventScheduleNotification {
  return {
    id, programId: 1, deliveryKey: String(id), event, versionId: 8,
    recipient: "guest@example.test", subject: event, body: event,
    status: "PENDING", attempts: 0, lastAttemptAt: null, createdAt: new Date(),
  };
}

function mockQueue(context: TestContext, rows: EventScheduleNotification[]) {
  const program = { id: 1, areaId: 2, status: "PUBLISHED", publishedScheduleVersionId: 8, scheduleDisruptedAt: null };
  const audits: string[] = [];
  const controls: { afterClaim?: (row: EventScheduleNotification) => void } = {};
  const tx = {
    $queryRaw: async () => [],
    program: { findUnique: async () => program },
    auditLog: { create: async ({ data }: { data: { details: { status: string } } }) => {
      audits.push(data.details.status);
    } },
    eventScheduleNotification: {
      findMany: async ({ where, take }: { where: { status: string }; take: number }) =>
        rows.filter((row) => row.status === where.status).slice(0, take),
      findFirst: async ({ where }: { where: { id: number } }) => ({ ...rows.find((row) => row.id === where.id)! }),
      findUniqueOrThrow: async ({ where }: { where: { id: number } }) => ({ ...rows.find((row) => row.id === where.id)! }),
      updateMany: async ({ where, data }: {
        where: { id: number; attempts: number; status: string };
        data: { status: EventScheduleNotification["status"]; lastAttemptAt?: Date };
      }) => {
        const row = rows.find(({ id }) => id === where.id);
        if (!row || row.attempts !== where.attempts || row.status !== where.status) return { count: 0 };
        row.status = data.status;
        if (data.lastAttemptAt) {
          row.attempts++;
          row.lastAttemptAt = data.lastAttemptAt;
          controls.afterClaim?.(row);
        }
        return { count: 1 };
      },
    },
  };
  const client = getPrisma("mysql://user:password@127.0.0.1:3306/unused");
  Object.defineProperty(client, "$transaction", {
    value: async (run: (value: Transaction) => Promise<unknown>) => run(tx as unknown as Transaction),
    configurable: true,
  });
  context.after(disconnectDatabase);
  return { program, controls, audits };
}

test("the worker reads persisted pending notices and suppresses a publication cancelled before SMTP", async (context) => {
  const rows = [pendingNotice(1, "PUBLISHED"), pendingNotice(2, "BOOKINGS_AFFECTED")];
  const { program, controls, audits } = mockQueue(context, rows);
  controls.afterClaim = () => { program.status = "CANCELLED"; };
  const mailer = context.mock.fn(async (_input: { to: string; subject: string; text: string }) => {});

  const results = await sendPendingScheduleNotifications(mailer);
  assert.deepEqual(results.map((result) => result.status === "fulfilled" ? result.value.status : "rejected"),
    ["SUPERSEDED", "SENT"]);
  assert.deepEqual(mailer.mock.calls.map(({ arguments: [message] }) => message.subject), ["BOOKINGS_AFFECTED"]);
  assert.ok(audits.includes("SUPERSEDED"));
  assert.deepEqual(await sendPendingScheduleNotifications(mailer), []);
});

test("a worker with too little lease remaining records a retryable unsent attempt", async (context) => {
  const row = pendingNotice(1, "PUBLISHED");
  const { controls, audits } = mockQueue(context, [row]);
  controls.afterClaim = (claimed) => {
    claimed.lastAttemptAt = new Date(Date.now() - 100_000);
  };
  const mailer = context.mock.fn(async () => {});

  const [result] = await sendPendingScheduleNotifications(mailer);
  assert.equal(result?.status, "fulfilled");
  if (result?.status !== "fulfilled") assert.fail("Expected delivery result");
  assert.equal(result.value.status, "FAILED");
  assert.equal(row.status, "FAILED");
  assert.equal(mailer.mock.callCount(), 0);
  assert.deepEqual(audits, ["SENDING", "FAILED"]);
});
