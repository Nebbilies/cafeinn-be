import { Router } from "express";
import { createErrorHandler } from "../../common/middleware/error-handler.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import { walkInCheckIn } from "./rentals.check-in.schema.ts";
import { startWalkInRental } from "./rentals.check-in.service.ts";
import { roomRentalExtension } from "./rentals.extend.schema.ts";
import { extendActiveRental } from "./rentals.extend.service.ts";
import { rentalId } from "./rentals.schema.ts";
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
});

export const rentalRoutes = Router();

rentalRoutes.post("/", async (req, res) => {
  res
    .status(201)
    .json(
      await startWalkInRental(requireToken(req), walkInCheckIn.parse(req.body)),
    );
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
