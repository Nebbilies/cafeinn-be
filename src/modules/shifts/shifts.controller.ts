import type { Request, Response } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  closeShiftSchema,
  listShiftsQuery,
  shiftCashMovementInput,
  shiftId,
  openShiftSchema,
} from "./shifts.schema.ts";
import {
  closeShift,
  listShiftHistory,
  openShift,
  readCurrentShift,
  readHandoverPreview,
  readShiftReportDetail,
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

export async function list(req: Request, res: Response) {
  res.json(await listShiftHistory(requireToken(req), listShiftsQuery.parse(req.query)));
}

export async function detail(req: Request, res: Response) {
  res.json(await readShiftReportDetail(requireToken(req), shiftId.parse(req.params.id)));
}
