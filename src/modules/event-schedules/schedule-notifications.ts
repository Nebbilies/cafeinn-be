import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { EVENTS_MANAGE_PERMISSION } from "../../common/constants/permissions.constants.ts";
import { pageOffset, pageResult } from "../../common/pagination.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import type { EventScheduleNotification, Program } from "../../generated/prisma/client.ts";
import { authorize } from "../auth/auth.service.ts";
import { sendMail } from "../notifications/mail.service.ts";
import { SMTP_SEND_TIMEOUT_MS } from "../notifications/constants/mail.constants.ts";
import { confirmedMailFailure } from "../notifications/utils/mail-outcome.ts";
import { lockProgramContext, requireProgramExists } from "../programs/programs.public.ts";
import {
  SCHEDULE_NOTIFICATION_BATCH_SIZE, SCHEDULE_NOTIFICATION_LEASE_MS, SCHEDULE_NOTIFICATION_POLL_MS,
} from "./constants/event-schedules.constants.ts";

type Publication = Pick<Program, "status" | "publishedScheduleVersionId" | "scheduleDisruptedAt">;
type Mailer = typeof sendMail;
type DeliveryOutcome = "SENT" | "FAILED" | "UNCERTAIN";

function isPublicationNotice(event: string) {
  return event === "PUBLISHED" || event === "SCHEDULE_UPDATED" || event === "UPDATING";
}

function superseded(row: EventScheduleNotification, program: Publication) {
  if (row.status === "SENT" || !isPublicationNotice(row.event)) return false;
  return program.status !== "PUBLISHED" ||
    row.versionId !== program.publishedScheduleVersionId ||
    Boolean(program.scheduleDisruptedAt) !== (row.event === "UPDATING");
}

function delivery(row: EventScheduleNotification, now = Date.now(), obsolete = false) {
  const expired = row.status === "SENDING" && row.lastAttemptAt &&
    row.lastAttemptAt.getTime() + SCHEDULE_NOTIFICATION_LEASE_MS <= now;
  return {
    id: row.id, event: row.event, versionId: row.versionId, recipient: row.recipient,
    status: obsolete ? "SUPERSEDED" as const : expired ? "UNCERTAIN" as const : row.status,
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
  if (employeeId === undefined && row.status !== "PENDING") return { row, claimed: false };
  if (employeeId !== undefined && superseded(row, await requireProgramExists(tx, programId))) {
    throw supersededNotice();
  }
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

async function submit(row: EventScheduleNotification, mailer: Mailer): Promise<DeliveryOutcome> {
  try {
    await mailer({ to: row.recipient, subject: row.subject, text: row.body });
    return "SENT";
  } catch (error) {
    return confirmedMailFailure(error) ? "FAILED" : "UNCERTAIN";
  }
}

async function finish(tx: Transaction, row: EventScheduleNotification, status: DeliveryOutcome, obsolete = false) {
  const outcome = await tx.eventScheduleNotification.updateMany({
    where: { id: row.id, status: "SENDING", attempts: row.attempts }, data: { status },
  });
  if (outcome.count === 1) await recordAttempt(tx, row, obsolete ? "SUPERSEDED" : status);
  const current = await tx.eventScheduleNotification.findUniqueOrThrow({ where: { id: row.id } });
  return delivery(current, Date.now(), obsolete && outcome.count === 1);
}

async function deliver({ row, claimed }: Awaited<ReturnType<typeof claim>>, mailer: Mailer) {
  if (!claimed) return delivery(row);
  let submission: Promise<DeliveryOutcome> | undefined;
  try {
    const result = await transaction(async (tx) => {
      // Serialize the start of a publication notice with program lifecycle changes.
      const program = isPublicationNotice(row.event) ? await lockProgramContext(tx, row.programId) : null;
      const active = await tx.eventScheduleNotification.findUniqueOrThrow({ where: { id: row.id } });
      if (active.attempts !== row.attempts || active.status !== "SENDING") return delivery(active);
      if (program && superseded(active, program)) return finish(tx, row, "FAILED", true);
      if (!active.lastAttemptAt ||
          active.lastAttemptAt.getTime() + SCHEDULE_NOTIFICATION_LEASE_MS - SMTP_SEND_TIMEOUT_MS <= Date.now()) {
        return finish(tx, row, "FAILED");
      }
      // Start SMTP under the lifecycle lock, then release it without waiting for the relay.
      submission = submit(active, mailer);
      return delivery(active);
    });
    if (!submission) return result;
  } catch {
    if (!submission) return transaction((tx) => finish(tx, row, "FAILED"));
  }
  const status = await submission;
  return transaction((tx) => finish(tx, row, status));
}

export async function sendPendingScheduleNotifications(mailer: Mailer = sendMail) {
  const rows = await transaction((tx) => tx.eventScheduleNotification.findMany({
    where: { status: "PENDING" },
    orderBy: { id: "asc" },
    take: SCHEDULE_NOTIFICATION_BATCH_SIZE,
    select: { id: true, programId: true },
  }));
  const results = await Promise.allSettled(rows.map(async ({ id, programId }) =>
    deliver(await transaction((tx) => claim(tx, programId, id)), mailer),
  ));
  return results;
}

export function startScheduleNotificationWorker(onFailure: () => void) {
  let batch: Promise<void> | undefined;
  function poll() {
    if (batch) return;
    batch = sendPendingScheduleNotifications().then((results) => {
      if (results.some(({ status }) => status === "rejected")) onFailure();
    }, onFailure).finally(() => {
      batch = undefined;
    });
  }
  const timer = setInterval(poll, SCHEDULE_NOTIFICATION_POLL_MS);
  timer.unref();
  poll();
  return async () => {
    clearInterval(timer);
    await batch;
  };
}

function supersededNotice() {
  return new ApiError(409, "NOTIFICATION_SUPERSEDED", "This schedule announcement no longer reflects the current publication.");
}

export function listNotifications(token: string, programId: number, page: { page: number; pageSize: number }) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const program = await requireProgramExists(tx, programId);
    const where = { programId };
    const rows = await tx.eventScheduleNotification.findMany({
      where, orderBy: { id: "desc" }, skip: pageOffset(page), take: page.pageSize,
    });
    const now = Date.now();
    return pageResult(rows.map((row) => delivery(row, now, superseded(row, program))), page,
      await tx.eventScheduleNotification.count({ where }));
  }, "RepeatableRead");
}

export async function retryNotification(token: string, programId: number, id: number, confirmUncertainAttempt?: number) {
  const result = await transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    return claim(tx, programId, id, confirmUncertainAttempt, actor.id);
  });
  const delivered = await deliver(result, sendMail);
  if (delivered.status === "SUPERSEDED") throw supersededNotice();
  return delivered;
}
