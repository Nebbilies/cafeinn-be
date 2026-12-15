import { pageOffset, pageResult } from "../../common/pagination.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { AssignmentStatus, Prisma, ScheduleVersion } from "../../generated/prisma/client.ts";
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

export function latestVersion(tx: Transaction, programId: number, status?: "FINALIZED") {
  return tx.scheduleVersion.findFirst({
    where: { programId, ...(status && { status }) },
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

export function insertDraft(tx: Transaction, programId: number, version: number, snapshot: Snapshot, coverImageId: number | null, reason?: string) {
  return tx.scheduleVersion.create({
    data: { programId, version, snapshot, coverImageId, status: "DRAFT", ...(reason && { reason }) },
  });
}

export function bumpProgram(tx: Transaction, id: number, data: Prisma.ProgramUncheckedUpdateInput = {}) {
  return tx.program.update({ where: { id }, data: { ...data, revision: { increment: 1 } } });
}

export type DraftSlotForStorage = Omit<DraftSlot, "assignments"> & {
  assignments: { artistId: number; invitationId: number | null }[];
};

export async function replaceSlots(tx: Transaction, version: StoredVersion, slots: DraftSlotForStorage[], states: Map<number, AssignmentStatus>) {
  const retained = new Set(slots.map(({ id }) => id));
  const removed = version.scheduleSlots.filter(({ id }) => !retained.has(id)).map(({ id }) => id);
  if (removed.length) {
    await tx.artistAssignment.deleteMany({ where: { scheduleSlotId: { in: removed } } });
    await tx.scheduleSlot.deleteMany({ where: { id: { in: removed } } });
  }
  for (const slot of slots) {
    const fields = {
      kind: slot.kind, stage: slot.stage, content: slot.content ?? null,
      startsAt: new Date(slot.startsAt), endsAt: new Date(slot.endsAt),
    };
    const assignments = slot.assignments.map(({ artistId, invitationId }) => ({
      artistId, invitationId,
      status: invitationId === null ? "PENDING" : (states.get(invitationId) ?? "PENDING"),
    }));
    if (slot.id === undefined) {
      await tx.scheduleSlot.create({
        data: {
          ...fields, scheduleVersionId: version.id,
          ...(assignments.length && { artistAssignments: { createMany: { data: assignments } } }),
        },
      });
      continue;
    }
    await tx.scheduleSlot.update({ where: { id: slot.id }, data: fields });
    await tx.artistAssignment.deleteMany({
      where: { scheduleSlotId: slot.id, artistId: { notIn: slot.assignments.map(({ artistId }) => artistId) } },
    });
    for (const { artistId, ...data } of assignments) {
      await tx.artistAssignment.upsert({
        where: { scheduleSlotId_artistId: { scheduleSlotId: slot.id, artistId } },
        update: data, create: { ...data, scheduleSlotId: slot.id, artistId },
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

export function saveVersionSnapshot(tx: Transaction, id: number, snapshot: Snapshot, coverImageId: number | null) {
  return tx.scheduleVersion.update({ where: { id }, data: { snapshot, coverImageId } });
}

export function freezeAssignments(tx: Transaction, versionId: number) {
  return tx.artistAssignment.updateMany({
    where: { scheduleSlot: { scheduleVersionId: versionId } }, data: { status: "PARTICIPATING" },
  });
}

function supersedableVersions(programId: number, versionId: number): Prisma.ScheduleVersionWhereInput {
  return { programId, id: { not: versionId }, status: { in: ["FINALIZED", "PUBLISHED"] } };
}

export async function supersededProposalIds(
  tx: Transaction, programId: number, versionId: number, retainedIds: number[],
) {
  const assignments = await tx.artistAssignment.findMany({
    where: {
      invitationId: { not: null, notIn: retainedIds },
      scheduleSlot: { scheduleVersion: supersedableVersions(programId, versionId) },
    },
    select: { invitationId: true },
  });
  return [...new Set(assignments.flatMap(({ invitationId }) => invitationId === null ? [] : [invitationId]))];
}

export function supersedePriorVersions(tx: Transaction, programId: number, versionId: number) {
  return tx.scheduleVersion.updateMany({
    where: supersedableVersions(programId, versionId),
    data: { status: "SUPERSEDED" },
  });
}

export function applyProgramPublication(tx: Transaction, programId: number, versionId: number, candidate: Snapshot["program"], coverImageId: number | null) {
  return tx.program.update({
    where: { id: programId },
    data: {
      name: candidate.name, description: candidate.description, coverImageUrl: candidate.coverImageUrl ?? null, coverImageId,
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
