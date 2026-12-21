import { ApiError } from "../../common/api-error.ts";
import { MILLISECONDS_PER_MINUTE } from "../../common/constants/time.constants.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import { readRentalChainOrders } from "../orders/orders.public.ts";
import {
  findRoomAvailability,
  nextHalfHourBoundary,
  ROOM_SLOT_MINUTES,
} from "../rooms/rooms.public.ts";
import { rentalClosingInstant } from "./rentals.billing.ts";
import { RENTALS_MANAGE_PERMISSION } from "./rentals.constants.ts";
import { presentRoomRental } from "./rentals.presenter.ts";
import {
  findRentalDetailWithChain,
  listRoomRentalsBlockingMove,
  type RentalDetailRow,
} from "./rentals.repository.ts";
import type { RoomRentalDto } from "./rentals.schema.ts";

const SLOT_MS = ROOM_SLOT_MINUTES * MILLISECONDS_PER_MINUTE;

async function canExtendRental(
  tx: Transaction,
  rental: RentalDetailRow,
  now: Date,
): Promise<boolean> {
  const closing = rentalClosingInstant(rental.checkedInAt);
  const plusStep = new Date(rental.expectedCheckoutAt.getTime() + SLOT_MS);
  const minusStep = new Date(rental.expectedCheckoutAt.getTime() - SLOT_MS);
  const candidates: Date[] = [];
  if (plusStep > now && plusStep <= closing) candidates.push(plusStep);
  if (minusStep > now && minusStep <= closing) candidates.push(minusStep);
  if (candidates.length === 0) {
    const nextGrid = nextHalfHourBoundary(now);
    if (nextGrid <= closing) candidates.push(nextGrid);
  }
  for (const target of candidates) {
    // Sequential reads share one interactive Prisma transaction connection.
    const rooms = await findRoomAvailability(tx, { // NOSONAR
      interval: { start: now, end: target },
      guestCount: 1,
      roomId: rental.roomId,
      includeContacts: true,
      now,
    });
    const room = rooms[0];
    if (room === undefined) return false;
    const blocked = room.busyIntervals.some(
      (busy) => busy.rentalId !== rental.id,
    );
    if (!blocked) return true;
  }
  return false;
}

async function canMoveRental(
  tx: Transaction,
  rental: RentalDetailRow,
  now: Date,
): Promise<boolean> {
  const closing = rentalClosingInstant(rental.checkedInAt);
  const nextGrid = nextHalfHourBoundary(now);
  if (nextGrid > closing) return false;
  // Math.max coerces Date operands to numbers and returns a number, so the ternary keeps the Date type.
  const targetEnd = rental.expectedCheckoutAt > nextGrid ? rental.expectedCheckoutAt : nextGrid; // NOSONAR
  if (targetEnd > closing) return false;
  const rooms = await findRoomAvailability(tx, {
    interval: { start: now, end: targetEnd },
    guestCount: rental.guestCount,
    includeContacts: false,
    now,
  });
  const candidateRoomIds = rooms
    .filter((room) => room.id !== rental.roomId && room.busyIntervals.length === 0)
    .map((room) => room.id);
  const blockingRentals = await listRoomRentalsBlockingMove(tx, candidateRoomIds);
  const blockedRoomIds = new Set(
    blockingRentals.map((rental) => rental.roomId),
  );
  return candidateRoomIds.some((id) => !blockedRoomIds.has(id));
}

/**
 * Loads and presents one study-room rental DTO inside the caller transaction.
 * Throws `404 RENTAL_NOT_FOUND` when the rental does not exist.
 */
export async function loadRoomRentalDto(
  tx: Transaction,
  rentalId: number,
  now: Date = new Date(),
): Promise<RoomRentalDto> {
  const detail = await findRentalDetailWithChain(tx, rentalId);
  if (detail === null) throw new ApiError(404, "RENTAL_NOT_FOUND");
  const chainOrders = await readRentalChainOrders(tx, detail.chainIds);
  const isInUse = detail.rental.checkedOutAt === null;
  const canExtend = isInUse
    ? await canExtendRental(tx, detail.rental, now)
    : false;
  const canMove = isInUse
    ? await canMoveRental(tx, detail.rental, now)
    : false;
  return presentRoomRental(detail, chainOrders, { now, canExtend, canMove });
}

/** Reads one study-room rental detail inside a single `RepeatableRead` snapshot. */
export function readRoomRentalDetail(
  token: string,
  rentalId: number,
  now: Date = new Date(),
): Promise<RoomRentalDto> {
  return transaction(async (tx) => {
    await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    return loadRoomRentalDto(tx, rentalId, now);
  }, "RepeatableRead");
}
