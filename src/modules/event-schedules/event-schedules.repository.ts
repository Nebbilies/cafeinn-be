import { pageOffset, pageResult } from "../../common/pagination.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { Prisma, ScheduleVersion } from "../../generated/prisma/client.ts";
import type { DraftSlot, Snapshot } from "./event-schedules.schema.ts";
import { EVENT_MUSIC_CUTOFF_SETTING } from "./constants/event-schedules.constants.ts";

export function versionSummary(row: ScheduleVersion) {
  return {
    id: row.id,
    version: row.version,
    reason: row.reason,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listVersions(
  tx: Transaction,
  programId: number,
  page: { page: number; pageSize: number },
) {
  const where = { programId };
  const rows = await tx.scheduleVersion.findMany({
    where,
    orderBy: [{ version: "desc" }, { id: "desc" }],
    skip: pageOffset(page),
    take: page.pageSize,
  });
  const total = await tx.scheduleVersion.count({ where });
  return pageResult(rows.map(versionSummary), page, total);
}

export function latestVersion(tx: Transaction, programId: number) {
  return tx.scheduleVersion.findFirst({
    where: { programId },
    orderBy: [{ version: "desc" }, { id: "desc" }],
  });
}

export const versionInclude = {
  scheduleSlots: {
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    include: { artistAssignments: {
      orderBy: { artistId: "asc" },
      include: {
        artist: { select: { stageName: true, email: true } },
        invitation: { select: { status: true, responseDeadline: true, commitmentReleasedAt: true, id: true } },
      },
    } },
  },
} satisfies Prisma.ScheduleVersionInclude;

export function findVersion(tx: Transaction, programId: number, id: number) {
  return tx.scheduleVersion.findFirst({ where: { id, programId }, include: versionInclude });
}
export type StoredVersion = NonNullable<Awaited<ReturnType<typeof findVersion>>>;

export function insertDraft(tx: Transaction, programId: number, version: number, snapshot: Snapshot, reason?: string) {
  return tx.scheduleVersion.create({
    data: { programId, version, snapshot, status: "DRAFT", ...(reason && { reason }) },
  });
}

export function bumpProgram(tx: Transaction, id: number, data: Prisma.ProgramUncheckedUpdateInput = {}) {
  return tx.program.update({ where: { id }, data: { ...data, revision: { increment: 1 } } });
}

export async function replaceSlots(tx: Transaction, version: StoredVersion, slots: DraftSlot[], states: Map<number, "PENDING" | "PARTICIPATING" | "NOT_PARTICIPATING">) {
  const retained = new Set(slots.map(({ id }) => id));
  for (const old of version.scheduleSlots) {
    if (retained.has(old.id)) continue;
    await tx.artistAssignment.deleteMany({ where: { scheduleSlotId: old.id } });
    await tx.scheduleSlot.delete({ where: { id: old.id } });
  }
  for (const slot of slots) {
    const fields = {
      kind: slot.kind, stage: slot.stage, content: slot.content ?? null,
      startsAt: new Date(slot.startsAt), endsAt: new Date(slot.endsAt),
    };
    const saved = slot.id === undefined
      ? await tx.scheduleSlot.create({ data: { ...fields, scheduleVersionId: version.id } })
      : await tx.scheduleSlot.update({ where: { id: slot.id }, data: fields });
    await tx.artistAssignment.deleteMany({
      where: { scheduleSlotId: saved.id, artistId: { notIn: slot.assignments.map(({ artistId }) => artistId) } },
    });
    for (const { artistId, invitationId } of slot.assignments) {
      const data = { invitationId, status: states.get(invitationId) ?? "PENDING" };
      await tx.artistAssignment.upsert({
        where: { scheduleSlotId_artistId: { scheduleSlotId: saved.id, artistId } },
        update: data, create: { ...data, scheduleSlotId: saved.id, artistId },
      });
    }
  }
}

export async function musicCutoff(tx: Transaction) {
  return (await tx.systemSetting.findUnique({ where: { key: EVENT_MUSIC_CUTOFF_SETTING } }))?.value;
}

export function setVersionStatus(tx: Transaction, id: number, status: ScheduleVersion["status"]) {
  return tx.scheduleVersion.update({ where: { id }, data: { status } });
}

export function saveVersionSnapshot(tx: Transaction, id: number, snapshot: Snapshot) {
  return tx.scheduleVersion.update({ where: { id }, data: { snapshot } });
}

export function freezeAssignments(tx: Transaction, versionId: number) {
  return tx.artistAssignment.updateMany({
    where: { scheduleSlot: { scheduleVersionId: versionId } }, data: { status: "PARTICIPATING" },
  });
}

export function supersedePriorVersions(tx: Transaction, programId: number, versionId: number) {
  return tx.scheduleVersion.updateMany({
    where: { programId, id: { not: versionId }, status: { in: ["FINALIZED", "PUBLISHED"] } },
    data: { status: "SUPERSEDED" },
  });
}

export function applyProgramPublication(tx: Transaction, programId: number, versionId: number, candidate: Snapshot["program"]) {
  return tx.program.update({
    where: { id: programId },
    data: {
      name: candidate.name, description: candidate.description, coverImageUrl: candidate.coverImageUrl ?? null,
      startsAt: new Date(candidate.startsAt), endsAt: new Date(candidate.endsAt), areaId: candidate.areaId,
      status: "PUBLISHED", publishedScheduleVersionId: versionId, scheduleDisruptedAt: null,
    },
  });
}

export async function applySpecialTerms(tx: Transaction, programId: number, terms: Snapshot["program"]["specialEvent"]) {
  if (!terms) return;
  const checked = {
    ...terms,
    registrationDeadline: new Date(terms.registrationDeadline),
    cancellationDeadline: new Date(terms.cancellationDeadline),
  };
  await tx.specialEvent.upsert({
    where: { programId }, update: checked, create: { ...checked, programId },
  });
}

export function lifecycleAudit(tx: Transaction, versionId: number) {
  return tx.auditLog.findMany({
    where: {
      action: { in: ["SCHEDULE_FINALIZED", "PROGRAM_PUBLISHED"] },
      details: { path: "$.versionId", equals: versionId },
    },
    select: { action: true, employeeId: true, createdAt: true },
    orderBy: { id: "asc" },
  });
}
