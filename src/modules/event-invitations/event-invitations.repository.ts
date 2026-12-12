import type { ZodType } from "zod";
import { Prisma } from "../../generated/prisma/client.ts";
import type { Transaction } from "../../database/transaction.ts";
import { pageOffset } from "../../common/pagination.ts";
import { deliveryAttemptSchema, deliveryJournalSchema, type DeliveryAttempt, type DeliveryJournalEntry, type InvitationListQuery } from "./event-invitations.schema.ts";
import { INVITATION_ENTITY, INVITATION_DELIVERY_ENTITY, INVITATION_DELIVERY_SCHEMA } from "./constants/event-invitations.constants.ts";
import { audit } from "../../common/audit/audit.ts";
import { lockArtist as lockArtistContext } from "../artists/artists.public.ts";

export async function findInvitation(tx: Transaction, id: number) {
  return tx.artistInvitation.findUnique({
    where: { id },
    include: { artist: true, program: true },
  });
}
export async function findProgramInvitation(
  tx: Transaction,
  programId: number,
  id: number,
) {
  return tx.artistInvitation.findFirst({ where: { id, programId } });
}
export async function findArtist(tx: Transaction, id: number) {
  return tx.artist.findUnique({ where: { id } });
}
export async function programExists(tx: Transaction, id: number) {
  return tx.program.findUnique({ where: { id }, select: { id: true } });
}
export async function withdrawPending(tx: Transaction, id: number) {
  return tx.artistInvitation.updateMany({
    where: { id, status: "PENDING" },
    data: { status: "SUPERSEDED" },
  });
}
export async function commitResponse(
  tx: Transaction,
  id: number,
  status: "ACCEPTED" | "DECLINED",
) {
  return tx.$executeRaw`
    UPDATE artist_invitations
    SET status = ${status}, updated_at = CURRENT_TIMESTAMP(3)
    WHERE id = ${id} AND status = 'PENDING'
      AND response_deadline > CURRENT_TIMESTAMP(3)`;
}
export async function hasConfirmedConflict(
  tx: Transaction,
  input: {
    artistId: number;
    invitationId: number;
    startsAt: Date;
    endsAt: Date;
    now: Date;
  },
) {
  const invitation = await tx.artistInvitation.findFirst({
    where: {
      artistId: input.artistId,
      id: { not: input.invitationId },
      status: "ACCEPTED",
      commitmentReleasedAt: null,
      startsAt: { lt: input.endsAt },
      endsAt: { gt: input.startsAt },
      program: { status: { not: "CANCELLED" }, endsAt: { gt: input.now } },
    },
    select: { id: true },
  });
  if (invitation) return true;
  const assignment = await tx.artistAssignment.findFirst({
    where: {
      artistId: input.artistId,
      OR: [
        { invitationId: null },
        {
          invitationId: { not: input.invitationId },
          invitation: { status: "ACCEPTED", commitmentReleasedAt: null },
        },
      ],
      status: "PARTICIPATING",
      scheduleSlot: {
        startsAt: { lt: input.endsAt },
        endsAt: { gt: input.startsAt },
        scheduleVersion: {
          status: { in: ["FINALIZED", "PUBLISHED"] },
          program: { status: { not: "CANCELLED" } },
        },
      },
    },
    select: { scheduleSlotId: true },
  });
  return assignment !== null;
}
export async function lockArtist(tx: Transaction, id: number) {
  await lockArtistContext(tx, id);
}
export async function lockInvitation(tx: Transaction, id: number) {
  await tx.$queryRaw`SELECT id FROM artist_invitations WHERE id = ${id} FOR UPDATE`;
}
export async function duplicateProposal(
  tx: Transaction,
  input: {
    programId: number;
    artistId: number;
    startsAt: Date;
    endsAt: Date;
    now: Date;
  },
) {
  return tx.artistInvitation.findFirst({
    where: {
      programId: input.programId,
      artistId: input.artistId,
      startsAt: { lt: input.endsAt },
      endsAt: { gt: input.startsAt },
      OR: [
        { status: "ACCEPTED", commitmentReleasedAt: null },
        { status: "PENDING", responseDeadline: { gt: input.now } },
      ],
    },
    select: { id: true },
  });
}
export async function createInvitation(
  tx: Transaction,
  input: {
    programId: number;
    artistId: number;
    startsAt: Date;
    endsAt: Date;
    content: string;
    fee: number;
    responseDeadline: Date;
    acceptToken: string;
    declineToken: string;
  },
) {
  return tx.artistInvitation.create({ data: { ...input, status: "PENDING" } });
}
export async function responseAudit(tx: Transaction, id: number) {
  return tx.auditLog.findFirst({
    where: {
      action: "INVITATION_RESPONDED",
      entityType: INVITATION_ENTITY,
      entityKey: { path: "$.id", equals: id },
    },
    orderBy: { id: "desc" },
    select: { createdAt: true, details: true },
  });
}
export async function appendResponseAudit(
  tx: Transaction,
  input: { id: number; decision: "ACCEPTED" | "DECLINED"; respondedAt: Date },
) {
  return audit(tx, {
    action: "INVITATION_RESPONDED",
    entityType: INVITATION_ENTITY,
    entityKey: { id: input.id },
    details: {
      invitationId: input.id,
      decision: input.decision,
      respondedAt: input.respondedAt.toISOString(),
    },
  });
}
export async function deliveryHistory(tx: Transaction, id: number) {
  const rows = await tx.auditLog.findMany({
    where: {
      entityType: INVITATION_DELIVERY_ENTITY,
      entityKey: { path: "$.invitationId", equals: id },
    },
    select: { details: true },
  });
  return parseDeliveryEntries(rows.map((row) => row.details), deliveryJournalSchema);
}

export function parseDeliveryAttempts(value: unknown) {
  return parseDeliveryEntries(value, deliveryAttemptSchema);
}

function parseDeliveryEntries<T extends DeliveryAttempt>(value: unknown, schema: ZodType<T>) {
  const history = new Map<number, T>();
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return history;
    }
  }
  if (!Array.isArray(value)) return history;
  for (const details of value) {
    const entry = schema.safeParse(details);
    if (!entry.success) continue;
    const existing = history.get(entry.data.attempt);
    // Each attempt has one claim and at most one outcome. SQL aggregation can return them in either order.
    if (!existing || existing.state === "CLAIMED") history.set(entry.data.attempt, entry.data);
  }
  return history;
}
export async function appendDeliveryJournal(
  tx: Transaction,
  id: number,
  entry: DeliveryJournalEntry,
  employeeId?: number,
) {
  return audit(tx, {
    action: "RECORD_UPDATED",
    employeeId,
    entityType: INVITATION_DELIVERY_ENTITY,
    entityKey: { invitationId: id },
    details: entry as Prisma.InputJsonObject,
  });
}

type InvitationPageRow = {
  totalItems: bigint;
  id: number | null;
  programId: number | null;
  artistId: number | null;
  startsAt: Date | null;
  endsAt: Date | null;
  content: string | null;
  fee: number | null;
  responseDeadline: Date | null;
  status: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  artistName: string | null;
  artistEmail: string | null;
  commitmentReleasedAt: Date | null;
  delivery: Prisma.JsonValue | null;
  response: Prisma.JsonValue | null;
  respondedAt: Date | null;
};
export async function invitationPage(
  tx: Pick<Transaction, "$queryRaw">,
  program: number,
  q: InvitationListQuery,
  now: Date,
) {
  const filters: Prisma.Sql[] = [Prisma.sql`i.program_id = ${program}`];
  if (q.artistId !== undefined)
    filters.push(Prisma.sql`i.artist_id = ${q.artistId}`);
  if (q.startsAfter)
    filters.push(Prisma.sql`i.starts_at >= ${new Date(q.startsAfter)}`);
  if (q.endsBefore)
    filters.push(Prisma.sql`i.ends_at <= ${new Date(q.endsBefore)}`);
  switch (q.status) {
    case "PENDING":
      filters.push(
        Prisma.sql`i.status = 'PENDING' AND i.response_deadline > ${now}`,
      );
      break;
    case "EXPIRED":
      filters.push(
        Prisma.sql`(i.status = 'EXPIRED' OR (i.status = 'PENDING' AND i.response_deadline <= ${now}))`,
      );
      break;
    case "ACCEPTED":
    case "DECLINED":
    case "SUPERSEDED":
      filters.push(Prisma.sql`i.status = ${q.status}`);
      break;
  }
  const where = Prisma.join(filters, " AND "),
    offset = pageOffset(q);
  const rows = await tx.$queryRaw<InvitationPageRow[]>`
    WITH filtered AS (SELECT i.* FROM artist_invitations i WHERE ${where}),
    paged AS (SELECT * FROM filtered ORDER BY created_at DESC,id DESC LIMIT ${q.pageSize} OFFSET ${offset})
    SELECT total.totalItems,p.id,p.program_id AS programId,p.artist_id AS artistId,p.starts_at AS startsAt,
      p.ends_at AS endsAt,p.content,p.fee,p.response_deadline AS responseDeadline,p.status,p.created_at AS createdAt,
      p.updated_at AS updatedAt,a.stage_name AS artistName,a.email AS artistEmail,
      p.commitment_released_at AS commitmentReleasedAt,
      (SELECT JSON_ARRAYAGG(JSON_OBJECT(
          'state', JSON_EXTRACT(d.details, '$.state'),
          'attempt', JSON_EXTRACT(d.details, '$.attempt'),
          'changedAt', JSON_EXTRACT(d.details, '$.changedAt'),
          'leaseExpiresAt', JSON_EXTRACT(d.details, '$.leaseExpiresAt')
        )) FROM audit_logs d
        WHERE d.entity_type=${INVITATION_DELIVERY_ENTITY}
          AND JSON_UNQUOTE(JSON_EXTRACT(d.details,'$.schema'))=${INVITATION_DELIVERY_SCHEMA}
          AND JSON_UNQUOTE(JSON_EXTRACT(d.entity_key,'$.invitationId'))=CAST(p.id AS CHAR)) AS delivery,
      response.details AS response,response.created_at AS respondedAt
    FROM (SELECT COUNT(*) AS totalItems FROM filtered) total
    LEFT JOIN paged p ON TRUE
    LEFT JOIN artists a ON a.id=p.artist_id
    LEFT JOIN audit_logs response ON response.id=(SELECT MAX(r.id) FROM audit_logs r WHERE r.action='INVITATION_RESPONDED' AND r.entity_type=${INVITATION_ENTITY} AND JSON_UNQUOTE(JSON_EXTRACT(r.entity_key,'$.id'))=CAST(p.id AS CHAR))
    ORDER BY p.created_at DESC,p.id DESC`;
  return { rows, totalItems: Number(rows[0]?.totalItems ?? 0) };
}

export async function invitationDetail(
  tx: Transaction,
  program: number,
  id: number,
) {
  const row = await tx.artistInvitation.findFirst({
    where: { id, programId: program },
    include: { artist: true, program: true },
  });
  if (!row) return null;
  const [delivery, response] = await Promise.all([
    deliveryHistory(tx, id),
    responseAudit(tx, id),
  ]);
  return { row, delivery, response };
}
