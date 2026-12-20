import { Router } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import { rentalId } from "./rentals.schema.ts";
import { readRoomRentalDetail } from "./rentals.service.ts";

export const rentalRoutes = Router();

rentalRoutes.get("/:id", async (req, res) => {
  res.json(
    await readRoomRentalDetail(requireToken(req), rentalId.parse(req.params.id)),
  );
});
