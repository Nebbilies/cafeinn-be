import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import { openOrReuseRoomChargeOrder } from "../orders/orders.public.ts";
import {
  findRoomAvailability,
  hasActiveRoomRental,
  hasRoomIntervalConflict,
  hasUnreadyRoomRental,
  lockRooms,
  nextHalfHourBoundary,
} from "../rooms/rooms.public.ts";
import {
  billRental,
  carryOverSnapshot,
  rentalClosingInstant,
  type RentalSnapshot,
} from "./rentals.billing.ts";
import {
  RENTAL_ENTITY_TYPE,
  RENTALS_MANAGE_PERMISSION,
} from "./rentals.constants.ts";
import type {
  MoveOptionsDto,
  MoveRentalInput,
  MoveRentalResultDto,
  MoveTargetReason,
} from "./rentals.move.schema.ts";
import { lockRentalWithChain } from "./rentals.public.ts";
import { loadRoomRentalDto } from "./rentals.service.ts";

/** Thrown when a transfer target room cannot accept the rental at the transfer instant. */
export class MoveTargetUnavailableError extends ApiError {
  readonly reason: MoveTargetReason;

  constructor(reason: MoveTargetReason) {
    super(409, "MOVE_TARGET_UNAVAILABLE", `Target room is unavailable (${reason}).`);
    this.reason = reason;
  }
}

type TargetRoomState = {
  capacity: number;
  status: string;
  deletedAt: Date | null;
};

type TargetOccupancyFacts = {
  guestCount: number;
  hasActiveRental: boolean;
  hasUnreadyRental: boolean;
  hasSlotConflict: boolean;
};

/**
 * Evaluates why one candidate room cannot accept a transferred rental, matching
 * the documented blocker priority order:
 * `ROOM_UNAVAILABLE` -> `ROOM_OCCUPIED` -> `ROOM_NOT_READY` -> `CAPACITY_EXCEEDED` -> `SLOT_CONFLICT`.
 */
export function evaluateMoveTargetReason(
  room: TargetRoomState | null,
  facts: TargetOccupancyFacts,
): MoveTargetReason | null {
  if (room?.deletedAt !== null || room.status !== "ACTIVE") {
    return "ROOM_UNAVAILABLE";
  }
  if (facts.hasActiveRental) return "ROOM_OCCUPIED";
  if (facts.hasUnreadyRental) return "ROOM_NOT_READY";
  if (facts.guestCount > room.capacity) return "CAPACITY_EXCEEDED";
  if (facts.hasSlotConflict) return "SLOT_CONFLICT";
  return null;
}

function computeMoveTargetEnd(expectedCheckoutAt: Date, now: Date): Date {
  const nextGrid = nextHalfHourBoundary(now);
  // Math.max coerces Date operands to numbers and returns a number, so the ternary keeps the Date type.
  return expectedCheckoutAt > nextGrid ? expectedCheckoutAt : nextGrid; // NOSONAR
}

function rentalSnapshotFrom(row: {
  hourlyRate: number;
  minimumDurationMinutes: number;
  roundingMinutes: number;
}): RentalSnapshot {
  return {
    hourlyRate: row.hourlyRate,
    minimumDurationMinutes: row.minimumDurationMinutes,
    roundingBlockMinutes: row.roundingMinutes,
  };
}

/**
 * Lists every non-deleted study room other than the rental's current room with
 * availability and blocker reason, plus the rental's no-minimum transfer charge
 * at `now` (`0` if `now <= checkedInAt`).
 */
export function readMoveOptions(
  token: string,
  rentalId: number,
  now: Date = new Date(),
): Promise<MoveOptionsDto> {
  return transaction(async (tx) => {
    await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    const rental = await tx.roomRental.findUnique({
      where: { id: rentalId },
      select: {
        id: true,
        roomId: true,
        guestCount: true,
        checkedInAt: true,
        expectedCheckoutAt: true,
        checkedOutAt: true,
        hourlyRate: true,
        minimumDurationMinutes: true,
        roundingMinutes: true,
      },
    });
    if (rental === null) throw new ApiError(404, "RENTAL_NOT_FOUND");
    if (rental.checkedOutAt !== null) {
      throw new ApiError(409, "RENTAL_NOT_IN_USE");
    }

    const candidateRooms = await tx.studyRoom.findMany({
      where: { deletedAt: null, id: { not: rental.roomId } },
      orderBy: [{ code: "asc" }, { id: "asc" }],
      select: {
        id: true,
        code: true,
        name: true,
        capacity: true,
        status: true,
        deletedAt: true,
      },
    });

    const targetEnd = computeMoveTargetEnd(rental.expectedCheckoutAt, now);
    const candidateIds = candidateRooms.map((room) => room.id);

    const openRentals =
      candidateIds.length === 0
        ? []
        : await tx.roomRental.findMany({
            where: { roomId: { in: candidateIds }, readyConfirmedAt: null },
            select: { roomId: true, checkedOutAt: true },
          });

    const occupiedRoomIds = new Set<number>();
    const unreadyRoomIds = new Set<number>();
    for (const row of openRentals) {
      if (row.checkedOutAt === null) occupiedRoomIds.add(row.roomId);
      else unreadyRoomIds.add(row.roomId);
    }

    const availability =
      candidateIds.length === 0
        ? []
        : await findRoomAvailability(tx, {
            interval: { start: now, end: targetEnd },
            guestCount: rental.guestCount,
            roomIds: candidateIds,
            includeContacts: false,
            now,
          });
    const conflictRoomIds = new Set(
      availability
        .filter((room) => room.busyIntervals.length > 0)
        .map((room) => room.id),
    );

    const currentCharge =
      now > rental.checkedInAt
        ? billRental({
            checkedInAt: rental.checkedInAt,
            checkedOutAt: now,
            snapshot: rentalSnapshotFrom(rental),
            endReason: "MOVED",
          }).amount
        : 0;

    return {
      rooms: candidateRooms.map((room) => {
        const reason = evaluateMoveTargetReason(room, {
          guestCount: rental.guestCount,
          hasActiveRental: occupiedRoomIds.has(room.id),
          hasUnreadyRental: unreadyRoomIds.has(room.id),
          hasSlotConflict: conflictRoomIds.has(room.id),
        });
        return {
          id: room.id,
          code: room.code,
          name: room.name,
          capacity: room.capacity,
          available: reason === null,
          reason,
        };
      }),
      currentCharge,
    };
  }, "RepeatableRead");
}

async function resolveMoveTargetBlocker(
  tx: Transaction,
  targetRoomId: number,
  guestCount: number,
  interval: { start: Date; end: Date },
): Promise<MoveTargetReason | null> {
  const targetRoom = await tx.studyRoom.findUnique({
    where: { id: targetRoomId },
    select: {
      id: true,
      capacity: true,
      status: true,
      deletedAt: true,
    },
  });
  if (targetRoom?.deletedAt !== null || targetRoom.status !== "ACTIVE") {
    return "ROOM_UNAVAILABLE";
  }
  if (await hasActiveRoomRental(tx, targetRoom.id)) return "ROOM_OCCUPIED";
  if (await hasUnreadyRoomRental(tx, targetRoom.id)) return "ROOM_NOT_READY";
  if (guestCount > targetRoom.capacity) return "CAPACITY_EXCEEDED";
  const hasSlotConflict = await hasRoomIntervalConflict(
    tx,
    targetRoom.id,
    interval,
    interval.start,
  );
  return hasSlotConflict ? "SLOT_CONFLICT" : null;
}

/**
 * Transfers an `IN_USE` rental to another serviceable, free, ready study room.
 *
 * Lock order:
 * 1. `room_rentals` (rental + chain head in ascending rental ID order via `lockRentalWithChain`)
 * 2. `study_rooms` (source + target room in ascending room ID order via `lockRooms`)
 * 3. `orders` (shared room-charge order via `openOrReuseRoomChargeOrder`)
 * 4. `cashier_shifts` (shared lock only if creating a new order)
 */
export function moveRoomRental(
  token: string,
  rentalId: number,
  input: MoveRentalInput,
  now: Date = new Date(),
): Promise<MoveRentalResultDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    const { rental } = await lockRentalWithChain(tx, rentalId);
    if (rental.checkedOutAt !== null) {
      throw new ApiError(409, "RENTAL_NOT_IN_USE");
    }
    if (input.roomId === rental.roomId) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "Target room must differ from the current room.",
      );
    }

    const closing = rentalClosingInstant(rental.checkedInAt);
    const newExpectedCheckoutAt = computeMoveTargetEnd(
      rental.expectedCheckoutAt,
      now,
    );
    if (newExpectedCheckoutAt > closing) {
      throw new ApiError(
        400,
        "INVALID_TIME_RANGE",
        "New expected checkout time exceeds closing time.",
      );
    }

    await lockRooms(tx, [rental.roomId, input.roomId]);

    const sourceDetails = await tx.roomRental.findUnique({
      where: { id: rental.id },
      select: { contactName: true, phone: true, guestCount: true },
    });
    if (sourceDetails === null) throw new ApiError(404, "RENTAL_NOT_FOUND");

    const blocker = await resolveMoveTargetBlocker(
      tx,
      input.roomId,
      sourceDetails.guestCount,
      { start: now, end: newExpectedCheckoutAt },
    );
    if (blocker !== null) {
      throw new MoveTargetUnavailableError(blocker);
    }

    const snapshot = rentalSnapshotFrom(rental);
    const billing = billRental({
      checkedInAt: rental.checkedInAt,
      checkedOutAt: now,
      snapshot,
      endReason: "MOVED",
    });

    await tx.roomRental.update({
      where: { id: rental.id },
      data: { checkedOutAt: now, amount: billing.amount },
      select: { id: true },
    });

    const order = await openOrReuseRoomChargeOrder(tx, {
      rentalId: rental.id,
      createdByEmployeeId: actor.id,
    });

    const carriedSnapshot = carryOverSnapshot(snapshot, billing);
    const nextRental = await tx.roomRental.create({
      data: {
        roomId: input.roomId,
        roomBookingId: rental.roomBookingId,
        roomChargeOrderId: order.orderId,
        contactName: sourceDetails.contactName,
        phone: sourceDetails.phone,
        guestCount: sourceDetails.guestCount,
        checkedInAt: now,
        expectedCheckoutAt: newExpectedCheckoutAt,
        hourlyRate: carriedSnapshot.hourlyRate,
        minimumDurationMinutes: carriedSnapshot.minimumDurationMinutes,
        roundingMinutes: carriedSnapshot.roundingBlockMinutes,
      },
      select: { id: true },
    });

    await audit(tx, {
      employeeId: actor.id,
      action: "ROOM_MOVED",
      entityType: RENTAL_ENTITY_TYPE,
      entityKey: { id: nextRental.id },
      details: {
        from_rental_id: rental.id,
        to_rental_id: nextRental.id,
        oldRentalId: rental.id,
        newRentalId: nextRental.id,
        from_room_id: rental.roomId,
        to_room_id: input.roomId,
        oldRoomId: rental.roomId,
        newRoomId: input.roomId,
        orderId: order.orderId,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
    });

    const from = await loadRoomRentalDto(tx, rental.id, now);
    const to = await loadRoomRentalDto(tx, nextRental.id, now);
    return { from, to };
  });
}
