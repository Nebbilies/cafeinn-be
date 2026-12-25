import type { Request, Response } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  chargeAdjustmentDecisionInput,
  chargeAdjustmentId,
  chargeAdjustmentListQuery,
  chargeAdjustmentRequestInput,
} from "./charge-adjustments.schema.ts";
import {
  approveChargeAdjustment,
  listChargeAdjustments,
  readChargeAdjustment,
  rejectChargeAdjustment,
  requestChargeAdjustment,
} from "./charge-adjustments.service.ts";

export async function list(req: Request, res: Response) {
  res.json(
    await listChargeAdjustments(
      requireToken(req),
      chargeAdjustmentListQuery.parse(req.query),
    ),
  );
}

export async function detail(req: Request, res: Response) {
  res.json(
    await readChargeAdjustment(
      requireToken(req),
      chargeAdjustmentId.parse(req.params.id),
    ),
  );
}

export async function create(req: Request, res: Response) {
  const result = await requestChargeAdjustment(
    requireToken(req),
    chargeAdjustmentRequestInput.parse(req.body ?? {}),
  );
  res.status(result.replayed ? 200 : 201).json(result);
}

export async function approve(req: Request, res: Response) {
  res.json(
    await approveChargeAdjustment(
      requireToken(req),
      chargeAdjustmentId.parse(req.params.id),
      chargeAdjustmentDecisionInput.parse(req.body ?? {}),
    ),
  );
}

export async function reject(req: Request, res: Response) {
  res.json(
    await rejectChargeAdjustment(
      requireToken(req),
      chargeAdjustmentId.parse(req.params.id),
      chargeAdjustmentDecisionInput.parse(req.body ?? {}),
    ),
  );
}
