import type { Request, Response } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import { collectionReportQuery } from './collection-refunds.schema.ts';
import { collectionReport } from './collection-refunds.service.ts';

export async function read(req: Request, res: Response) {
  res.json(await collectionReport(requireToken(req), collectionReportQuery.parse(req.query)));
}
