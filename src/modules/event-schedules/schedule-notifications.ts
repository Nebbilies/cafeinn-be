import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { EVENTS_MANAGE_PERMISSION } from "../../common/constants/permissions.constants.ts";
import { pageOffset, pageResult } from "../../common/pagination.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import type { EventScheduleNotification } from "../../generated/prisma/client.ts";
import { authorize } from "../auth/auth.service.ts";
import { sendMail } from "../notifications/mail.service.ts";
import { SMTP_SEND_TIMEOUT_MS } from "../notifications/constants/mail.constants.ts";
import { confirmedMailFailure } from "../notifications/utils/mail-outcome.ts";
import { requireProgramExists } from "../programs/programs.public.ts";
import {
  SCHEDULE_NOTIFICATION_BATCH_SIZE, SCHEDULE_NOTIFICATION_LEASE_MS,
} from "./constants/event-schedules.constants.ts";

function delivery(row: EventScheduleNotification, now = Date.now()) {
  const expired = row.status === "SENDING" && row.lastAttemptAt &&
    row.lastAttemptAt.getTime() + SCHEDULE_NOTIFICATION_LEASE_MS <= now;
  return {
    id: row.id, event: row.event, versionId: row.versionId, recipient: row.recipient,
    status: expired ? "UNCERTAIN" as const : row.status,
    attempts: row.attempts, lastAttemptAt: row.lastAttemptAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function queueNotices(
  tx: Transaction,
  event: { programId: number; revision: number; versionId: number | null; event: string; subject: string; body: string },
  recipients: string[],
) {
  const addresses = new Map(recipients.map((email) => [email.trim().toLowerCase(), email.trim()]));
  addresses.delete("");
  const rows = [...addresses].map(([addressKey, recipient]) => {
      const { programId, revision, versionId, subject, body } = event;
      const deliveryKey = createHash("sha256")
        .update(JSON.stringify([programId, versionId, revision, event.event, addressKey])).digest("hex");
      return { programId, versionId, event: event.event, recipient, subject, body, deliveryKey };
    });
  if (!rows.length) return [];
  await tx.eventScheduleNotification.createMany({ data: rows });
  return tx.eventScheduleNotification.findMany({
    where: { deliveryKey: { in: rows.map(({ deliveryKey }) => deliveryKey) } },
    orderBy: { id: "asc" },
  });
}

async function claim(tx: Transaction, programId: number, id: number, confirmUncertainAttempt?: number, employeeId?: number) {
  const row = await tx.eventScheduleNotification.findFirst({ where: { programId, id } });
  if (!row) throw new ApiError(404, "NOTIFICATION_NOT_FOUND", "This notification was not found for the program.");
  const state = delivery(row).status;
  if (state === "SENT" || state === "SENDING") return { row, claimed: false };
  if (state === "UNCERTAIN" && confirmUncertainAttempt !== row.attempts) {
    throw new ApiError(409, "NOTIFICATION_DELIVERY_UNCERTAIN", "The previous send may have succeeded. Confirm before retrying.");
  }
  const result = await tx.eventScheduleNotification.updateMany({
    where: { id, programId, status: row.status, attempts: row.attempts },
    data: { status: "SENDING", attempts: { increment: 1 }, lastAttemptAt: new Date() },
  });
  const current = await tx.eventScheduleNotification.findUniqueOrThrow({ where: { id } });
  if (result.count === 1) await recordAttempt(tx, current, "SENDING", employeeId);
  return { row: current, claimed: result.count === 1 };
}

function recordAttempt(tx: Transaction, row: EventScheduleNotification, status: string, employeeId?: number) {
  return audit(tx, {
    action: "RECORD_UPDATED", entityType: "EventScheduleNotification", entityKey: { id: row.id },
    ...(employeeId === undefined ? {} : { employeeId }),
    details: { programId: row.programId, versionId: row.versionId, attempt: row.attempts, status },
  });
}

async function deliver({ row, claimed }: Awaited<ReturnType<typeof claim>>) {
  if (!claimed) return delivery(row);
  const active = await transaction((tx) => tx.eventScheduleNotification.findUniqueOrThrow({ where: { id: row.id } }));
  if (active.attempts !== row.attempts || active.status !== "SENDING" ||
      !active.lastAttemptAt ||
      active.lastAttemptAt.getTime() + SCHEDULE_NOTIFICATION_LEASE_MS - SMTP_SEND_TIMEOUT_MS <= Date.now()) {
    return delivery(active);
  }
  let status: "SENT" | "FAILED" | "UNCERTAIN";
  try {
    await sendMail({ to: row.recipient, subject: row.subject, text: row.body });
    status = "SENT";
  } catch (error) {
    status = confirmedMailFailure(error) ? "FAILED" : "UNCERTAIN";
  }
  return transaction(async (tx) => {
    const outcome = await tx.eventScheduleNotification.updateMany({
      where: { id: row.id, status: "SENDING", attempts: row.attempts }, data: { status },
    });
    if (outcome.count === 1) await recordAttempt(tx, row, status);
    return delivery(await tx.eventScheduleNotification.findUniqueOrThrow({ where: { id: row.id } }));
  });
}

export function sendQueued(rows: EventScheduleNotification[]) {
  async function sendBatch() {
    for (let offset = 0; offset < rows.length; offset += SCHEDULE_NOTIFICATION_BATCH_SIZE) {
      const batch = rows.slice(offset, offset + SCHEDULE_NOTIFICATION_BATCH_SIZE);
      await Promise.allSettled(batch.map(async ({ id, programId }) =>
        deliver(await transaction((tx) => claim(tx, programId, id))),
      ));
    }
  }
  void sendBatch();
  return { queued: rows.length };
}

export function listNotifications(token: string, programId: number, page: { page: number; pageSize: number }) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    await requireProgramExists(tx, programId);
    const where = { programId };
    const rows = await tx.eventScheduleNotification.findMany({
      where, orderBy: { id: "desc" }, skip: pageOffset(page), take: page.pageSize,
    });
    const now = Date.now();
    return pageResult(rows.map((row) => delivery(row, now)), page,
      await tx.eventScheduleNotification.count({ where }));
  }, "RepeatableRead");
}

export async function retryNotification(token: string, programId: number, id: number, confirmUncertainAttempt?: number) {
  const result = await transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    return claim(tx, programId, id, confirmUncertainAttempt, actor.id);
  });
  return deliver(result);
}
