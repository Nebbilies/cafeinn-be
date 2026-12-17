import type { Request, Response } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  closeShiftSchema,
  shiftCashMovementInput,
  shiftId,
  openShiftSchema,
} from "./shifts.schema.ts";
import {
  closeShift,
  openShift,
  readCurrentShift,
  readHandoverPreview,
  recordShiftCashMovement,
} from "./shifts.service.ts";

export async function open(req: Request, res: Response) {
  res
    .status(201)
    .json(await openShift(requireToken(req), openShiftSchema.parse(req.body ?? {})));
}

export async function recordCashMovement(req: Request, res: Response) {
  res
    .status(201)
    .json(
      await recordShiftCashMovement(
        requireToken(req),
        shiftCashMovementInput.parse(req.body ?? {}),
      ),
    );
}

export async function current(req: Request, res: Response) {
  res.json(await readCurrentShift(requireToken(req)));
}

export async function handoverPreview(req: Request, res: Response) {
  res.json(await readHandoverPreview(requireToken(req)));
}

export async function close(req: Request, res: Response) {
  res.json(
    await closeShift(
      requireToken(req),
      shiftId.parse(req.params.id),
      closeShiftSchema.parse(req.body ?? {}),
    ),
  );
}
