import { Router } from "express";
import { createErrorHandler } from "../../common/middleware/error-handler.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import { walkInCheckIn } from "./rentals.check-in.schema.ts";
import { startWalkInRental } from "./rentals.check-in.service.ts";
import {
  checkOutRoomRental,
  readCheckoutPreview,
} from "./rentals.checkout.service.ts";
import { roomRentalExtension } from "./rentals.extend.schema.ts";
import { extendActiveRental } from "./rentals.extend.service.ts";
import { moveRentalInput } from "./rentals.move.schema.ts";
import {
  moveRoomRental,
  MoveTargetUnavailableError,
  readMoveOptions,
} from "./rentals.move.service.ts";
import { rentalId } from "./rentals.schema.ts";
import {
  confirmRoomReady,
  RoomNotReadyToConfirmError,
} from "./rentals.ready.service.ts";
import { readRoomRentalDetail } from "./rentals.service.ts";

const rentalErrors = createErrorHandler({
  INVALID_TIME_RANGE:
    "The expected checkout must be later than now, on a 30-minute boundary, and inside today's opening hours.",
  ROOM_NOT_FOUND: "The study room was not found.",
  ROOM_UNAVAILABLE: "The study room is unavailable.",
  ROOM_OCCUPIED: "Another guest is still using this study room.",
  ROOM_NOT_READY: "This study room has not been confirmed ready yet.",
  ROOM_CAPACITY_EXCEEDED: "The guest count exceeds the study room capacity.",
  SLOT_CONFLICT: "The study room is already booked in that interval.",
  SHIFT_NOT_OPEN: "Open a cashier shift before checking a guest in.",
  RENTAL_NOT_FOUND: "The study-room rental was not found.",
  RENTAL_NOT_IN_USE: "The study-room rental is not in use.",
  CHECKOUT_FAILED: "Checkout must be later than check-in.",
});

export const rentalRoutes = Router();

rentalRoutes.post("/", async (req, res) => {
  res
    .status(201)
    .json(
      await startWalkInRental(requireToken(req), walkInCheckIn.parse(req.body)),
    );
});

rentalRoutes.get("/:id/move-options", async (req, res) => {
  res.json(
    await readMoveOptions(requireToken(req), rentalId.parse(req.params.id)),
  );
});

rentalRoutes.post("/:id/move", async (req, res) => {
  const token = requireToken(req);
  const id = rentalId.parse(req.params.id);
  const body = moveRentalInput.parse(req.body ?? {});
  try {
    res.json(await moveRoomRental(token, id, body));
  } catch (error) {
    if (error instanceof MoveTargetUnavailableError) {
      res.status(error.status).json({
        error: {
          code: error.code,
          message: error.message,
          reason: error.reason,
        },
      });
      return;
    }
    throw error;
  }
});

rentalRoutes.get("/:id/checkout-preview", async (req, res) => {
  res.json(
    await readCheckoutPreview(
      requireToken(req),
      rentalId.parse(req.params.id),
    ),
  );
});

rentalRoutes.post("/:id/check-out", async (req, res) => {
  res.json(
    await checkOutRoomRental(requireToken(req), rentalId.parse(req.params.id)),
  );
});

rentalRoutes.post("/:id/ready", async (req, res) => {
  const token = requireToken(req);
  const id = rentalId.parse(req.params.id);
  try {
    res.json(await confirmRoomReady(token, id));
  } catch (error) {
    if (error instanceof RoomNotReadyToConfirmError) {
      res.status(error.status).json({
        error: {
          code: error.code,
          message: error.message,
          readyBlockers: error.readyBlockers,
        },
      });
      return;
    }
    throw error;
  }
});

rentalRoutes.get("/:id", async (req, res) => {
  res.json(
    await readRoomRentalDetail(requireToken(req), rentalId.parse(req.params.id)),
  );
});

rentalRoutes.post("/:id/extend", async (req, res) => {
  res.json(
    await extendActiveRental(
      requireToken(req),
      rentalId.parse(req.params.id),
      roomRentalExtension.parse(req.body),
    ),
  );
});

rentalRoutes.use(rentalErrors);
