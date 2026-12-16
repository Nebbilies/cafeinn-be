import { ApiError } from "../../common/api-error.ts";
import type { Transaction } from "../../database/transaction.ts";
import { completeProgram } from "./programs.schema.ts";
export { bookingAllowedFor } from "./program-booking-policy.ts";
export { findEventSeatUsage } from "./event-seat-availability.repository.ts";
export { holdUntil } from "./recurrence.ts";
import { lockAreas, requireAcousticArea } from "../tables/tables.public.ts";
import {
  findConflicts,
  findProgram,
  lockProgram,
} from "./programs.repository.ts";

/** Call after authorizing the actor. Hold these locks until the caller's transaction commits.
 * All invitation/schedule/booking writers must lock the program through this operation
 * before inserting dependencies. Lifecycle writers must also keep area-before-program order.
 */
export async function lockProgramContext(
  tx: Transaction,
  id: number,
  destinationAreaId?: number,
) {
  const snapshot = await findProgram(tx, id);
  await lockAreas(tx, [snapshot.areaId, destinationAreaId ?? snapshot.areaId]);
  const current = await lockProgram(tx, id);
  if (current.areaId !== snapshot.areaId)
    throw new ApiError(409, "STALE_PROGRAM");
  return current;
}

export async function assertProgramAvailability(
  tx: Transaction,
  input: { areaId: number; startsAt: Date; endsAt: Date },
  exceptId?: number,
) {
  // Caller must already hold the scope area lock. This is not a stand-alone check/write protocol.
  await requireAcousticArea(tx, input.areaId);
  if (
    (
      await findConflicts(
        tx,
        input.areaId,
        input.startsAt,
        input.endsAt,
        exceptId,
      )
    ).length
  ) {
    throw new ApiError(409, "PROGRAM_TIME_CONFLICT");
  }
}

/** Validate the current venue area under a transaction's existing area lock. */
export function requireProgramArea(tx: Transaction, id: number) {
  return requireAcousticArea(tx, id);
}

export function requireProgramExists(tx: Transaction, id: number) {
  return findProgram(tx, id);
}

export async function hasPublishedProgramVersion(tx: Transaction, programId: number, versionId: number | null) {
  if (versionId === null) return false;
  return (await tx.scheduleVersion.count({
    where: { id: versionId, programId, status: "PUBLISHED" },
  })) > 0;
}

/** Writers recheck the selected draft after acquiring the current and candidate area locks. */
export async function requireLatestDraftInterval(
  tx: Transaction,
  programId: number,
  versionId: number,
) {
  const latest = await tx.scheduleVersion.findFirst({
    where: { programId },
    orderBy: [{ version: "desc" }, { id: "desc" }],
  });
  const snapshot = latest?.snapshot;
  const candidate =
    snapshot && typeof snapshot === "object" && "program" in snapshot
      ? completeProgram.safeParse(snapshot.program)
      : null;
  if (
    latest?.id !== versionId ||
    latest.status !== "DRAFT" ||
    !candidate?.success
  )
    throw new ApiError(
      409,
      "SCHEDULE_DRAFT_UNAVAILABLE",
      "Choose the latest draft with valid program details.",
    );
  return {
    areaId: candidate.data.areaId,
    startsAt: new Date(candidate.data.startsAt),
    endsAt: new Date(candidate.data.endsAt),
  };
}
