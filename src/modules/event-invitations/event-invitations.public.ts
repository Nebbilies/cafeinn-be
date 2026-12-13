import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import type { TimeWindow } from "../../common/utils/time-interval.ts";
import type { Transaction } from "../../database/transaction.ts";
import { INVITATION_ENTITY } from "./constants/event-invitations.constants.ts";
import { findProgramInvitation, hasConfirmedConflict, lockInvitation } from "./event-invitations.repository.ts";

export { hasConfirmedConflict };

export function activeProgramProposals(tx: Transaction, programId: number) {
  return tx.artistInvitation.findMany({
    where: { programId, commitmentReleasedAt: null, status: { in: ["ACCEPTED", "PENDING"] } },
    select: { id: true, artistId: true, artist: { select: { email: true } } },
  });
}

export function invalidateOpenProposals(
  tx: Transaction,
  programId: number,
  retain?: { windows: readonly [TimeWindow, ...TimeWindow[]]; now: Date },
) {
  return tx.artistInvitation.updateMany({
    where: {
      programId,
      status: "PENDING",
      ...(retain && {
        responseDeadline: { gt: retain.now },
        NOT: {
          OR: retain.windows.map(({ start, end }) => ({ startsAt: { gte: start }, endsAt: { lte: end } })),
        },
      }),
    },
    data: { status: "SUPERSEDED" },
  });
}

export function proposalsForSchedule(tx: Transaction, programId: number, ids: number[]) {
  return tx.artistInvitation.findMany({
    where: { programId, id: { in: ids } },
    include: { artist: { select: { status: true, deletedAt: true, email: true } } },
  });
}

export async function releaseCommitment(tx: Transaction, input: {
  programId: number; invitationId: number; artistId: number; employeeId: number; reason: string;
}) {
  await lockInvitation(tx, input.invitationId);
  const invitation = await findProgramInvitation(tx, input.programId, input.invitationId);
  if (!invitation || invitation.artistId !== input.artistId || invitation.status !== "ACCEPTED" ||
      invitation.commitmentReleasedAt) {
    throw new ApiError(409, "COMMITMENT_NOT_ACTIVE", "Choose an active confirmed artist commitment.");
  }
  await tx.artistInvitation.update({
    where: { id: invitation.id },
    data: { commitmentReleasedAt: new Date() },
  });
  await audit(tx, {
    action: "RECORD_UPDATED", employeeId: input.employeeId, entityType: INVITATION_ENTITY,
    entityKey: { id: invitation.id },
    details: { programId: input.programId, reason: input.reason, commitmentReleased: true },
  });
}
