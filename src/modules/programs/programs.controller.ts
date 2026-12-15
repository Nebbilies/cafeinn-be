import type { Request, Response } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import { eventImageBody } from "../images/image-input.ts";
import {
  createBatch,
  batchInput,
  createProgram,
  deleteProgram,
  listPrograms,
  patchProgram,
  programId,
} from "./programs.schema.ts";
import * as programs from "./programs.service.ts";
import * as batches from "./recurring-batches.service.ts";

export const programImageBody = eventImageBody();

export async function list(req: Request, res: Response) {
  res.json(
    await programs.list(requireToken(req), listPrograms.parse(req.query)),
  );
}
export async function detail(req: Request, res: Response) {
  res.json(
    await programs.detail(requireToken(req), programId.parse(req.params.id)),
  );
}
export async function create(req: Request, res: Response) {
  const token = requireToken(req);
  const { fields, image } = await programImageBody.parse(req);
  res
    .status(201)
    .json(
      await programs.create(token, createProgram.parse(fields), image),
    );
}
export async function update(req: Request, res: Response) {
  const token = requireToken(req);
  const { fields, image } = await programImageBody.parse(req);
  // A file-only edit still supplies a cover change to the existing patch schema.
  const patch = image && fields && typeof fields === 'object' && !Array.isArray(fields)
    ? { coverImageUrl: null, ...fields } : fields;
  res.json(
    await programs.update(
      token,
      programId.parse(req.params.id),
      patchProgram.parse(patch), image,
    ),
  );
}
export async function remove(req: Request, res: Response) {
  await programs.remove(
    requireToken(req),
    programId.parse(req.params.id),
    deleteProgram.parse(req.body).revision,
  );
  res.sendStatus(204);
}
export async function previewBatch(req: Request, res: Response) {
  res.json(
    await batches.preview(requireToken(req), batchInput.parse(req.body)),
  );
}
export async function createRecurringBatch(req: Request, res: Response) {
  const token = requireToken(req);
  const { fields, image } = await programImageBody.parse(req);
  const output = await batches.create(
    token,
    createBatch.parse(fields), image,
  );
  res.status(201).json(output);
}
export async function batchDetail(req: Request, res: Response) {
  res.json(
    await batches.detail(requireToken(req), programId.parse(req.params.id)),
  );
}
