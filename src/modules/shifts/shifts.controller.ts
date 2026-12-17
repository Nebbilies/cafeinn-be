import type { Request, Response } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import { openShiftSchema } from "./shifts.schema.ts";
import { openShift } from "./shifts.service.ts";

export async function open(req: Request, res: Response) {
  res
    .status(201)
    .json(await openShift(requireToken(req), openShiftSchema.parse(req.body ?? {})));
}
