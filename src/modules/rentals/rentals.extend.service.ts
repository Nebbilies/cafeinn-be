import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  hasRoomIntervalConflict,
  lockRoomContext,
} from "../rooms/rooms.public.ts";
import {
  deriveRentalStatus,
  isOnHalfHourGrid,
  rentalClosingInstant,
} from "./rentals.billing.ts";
import {
  RENTAL_ENTITY_TYPE,
  RENTALS_MANAGE_PERMISSION,
} from "./rentals.constants.ts";
import type { RoomRentalExtensionInput } from "./rentals.extend.schema.ts";
import { lockRental } from "./rentals.public.ts";
import type { RentalContext } from "./rentals.repository.ts";
import type { RoomRentalDto } from "./rentals.schema.ts";
import { loadRoomRentalDto } from "./rentals.service.ts";

function assertValidExtensionTarget(
  rental: RentalContext,
  target: Date,
  now: Date,
): void {
  const closing = rentalClosingInstant(rental.checkedInAt);
  if (
    Number.isNaN(target.getTime()) ||
    target.getTime() <= now.getTime() ||
    !isOnHalfHourGrid(target) ||
    target.getTime() > closing.getTime()
  ) {
    throw new ApiError(400, "INVALID_EXTENSION");
  }
}

async function assertExtensionSlotFree(
  tx: Transaction,
  rental: RentalContext,
  target: Date,
  now: Date,
): Promise<void> {
  const conflict = await hasRoomIntervalConflict(
    tx,
    rental.roomId,
    { start: now, end: target },
    now,
    undefined,
    rental.id,
  );
  if (conflict) throw new ApiError(409, "SLOT_CONFLICT");
}

function extensionAuditDetails(
  oldExpectedCheckout: Date,
  newExpectedCheckout: Date,
  reason: string | undefined,
): Record<string, string> {
  const details: Record<string, string> = {
    oldExpectedCheckout: oldExpectedCheckout.toISOString(),
    newExpectedCheckout: newExpectedCheckout.toISOString(),
  };
  const trimmed = reason?.trim();
  if (trimmed?.length) details.reason = trimmed;
  return details;
}

/**
 * Adjusts an active rental's expected checkout instant in one transaction.
 * Locks the rental row and its study room before validating and re-checking the
 * room schedule, preserving the check-in snapshot and writing `ROOM_EXTENDED`.
 */
export function extendActiveRental(
  token: string,
  rentalId: number,
  input: RoomRentalExtensionInput,
  now: Date = new Date(),
): Promise<RoomRentalDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    const rental = await lockRental(tx, rentalId);
    const status = deriveRentalStatus({
      checkedOutAt: rental.checkedOutAt,
      readyConfirmedAt: rental.readyConfirmedAt,
    });
    if (status !== "IN_USE") throw new ApiError(409, "RENTAL_NOT_IN_USE");
    await lockRoomContext(tx, rental.roomId);

    const target = new Date(input.expectedCheckoutAt);
    assertValidExtensionTarget(rental, target, now);
    await assertExtensionSlotFree(tx, rental, target, now);

    await tx.roomRental.update({
      where: { id: rental.id },
      data: { expectedCheckoutAt: target },
      select: { id: true },
    });
    await audit(tx, {
      employeeId: actor.id,
      action: "ROOM_EXTENDED",
      entityType: RENTAL_ENTITY_TYPE,
      entityKey: { id: rental.id },
      details: extensionAuditDetails(
        rental.expectedCheckoutAt,
        target,
        input.reason,
      ),
    });
    return loadRoomRentalDto(tx, rental.id, now);
  });
}
