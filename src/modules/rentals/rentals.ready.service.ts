import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import { readRentalChainOrders } from "../orders/orders.public.ts";
import {
  deriveReadyBlockers,
  deriveRentalEndReason,
  deriveRentalStatus,
} from "./rentals.billing.ts";
import {
  RENTAL_ENTITY_TYPE,
  RENTALS_MANAGE_PERMISSION,
  type RentalReadyBlocker,
} from "./rentals.constants.ts";
import { lockRentalWithChain } from "./rentals.public.ts";
import type { RoomRentalDto } from "./rentals.schema.ts";
import { loadRoomRentalDto } from "./rentals.service.ts";

/** Thrown when a rental is still active or a checked-out stay has readiness blockers. */
export class RoomNotReadyToConfirmError extends ApiError {
  readonly readyBlockers: RentalReadyBlocker[];

  constructor(readyBlockers: RentalReadyBlocker[]) {
    super(
      409,
      "ROOM_NOT_READY_TO_CONFIRM",
      "The study room is not ready to confirm.",
    );
    this.readyBlockers = readyBlockers;
  }
}

/**
 * Confirms that a checked-out or transferred study-room rental is ready for the next guest.
 *
 * Locks the rental and its transfer chain head in one transaction, checks the derived
 * readiness blockers over every non-cancelled chain order (bypassed for `MOVED` rentals),
 * stamps `readyConfirmedAt`, writes `ROOM_READY_CONFIRMED`, and returns the `COMPLETED`
 * rental detail. Repeating the call on a `COMPLETED` rental returns `200` without another
 * audit row.
 */
export function confirmRoomReady(
  token: string,
  rentalId: number,
  now: Date = new Date(),
): Promise<RoomRentalDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    const { rental, chainIds } = await lockRentalWithChain(tx, rentalId);
    if (rental.readyConfirmedAt !== null) {
      return loadRoomRentalDto(tx, rental.id, now);
    }

    const status = deriveRentalStatus({
      checkedOutAt: rental.checkedOutAt,
      readyConfirmedAt: rental.readyConfirmedAt,
    });
    if (status === "IN_USE") throw new RoomNotReadyToConfirmError([]);

    const chainIndex = chainIds.indexOf(rental.id);
    const movedToRentalId =
      chainIndex >= 0 && chainIndex < chainIds.length - 1
        ? (chainIds[chainIndex + 1] ?? null)
        : null;
    const endReason = deriveRentalEndReason({
      checkedOutAt: rental.checkedOutAt,
      movedToRentalId,
    });
    const chainOrders = await readRentalChainOrders(tx, chainIds);
    const readyBlockers = deriveReadyBlockers({
      status,
      endReason,
      chainOrders,
    });
    if (readyBlockers.length > 0) {
      throw new RoomNotReadyToConfirmError(readyBlockers);
    }

    await tx.roomRental.update({
      where: { id: rental.id },
      data: { readyConfirmedAt: now },
      select: { id: true },
    });
    await audit(tx, {
      employeeId: actor.id,
      action: "ROOM_READY_CONFIRMED",
      entityType: RENTAL_ENTITY_TYPE,
      entityKey: { id: rental.id },
      details: {
        rentalId: rental.id,
        roomId: rental.roomId,
        readyConfirmedAt: now.toISOString(),
      },
    });
    return loadRoomRentalDto(tx, rental.id, now);
  });
}
