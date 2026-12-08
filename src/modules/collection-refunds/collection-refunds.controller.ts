import type { Request, Response } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import { collectionExportQuery, collectionReportQuery } from './collection-refunds.schema.ts';
import { collectionReport, exportCollectionReport } from './collection-refunds.service.ts';

export async function read(req: Request, res: Response) {
  res.json(await collectionReport(requireToken(req), collectionReportQuery.parse(req.query)));
}

export async function download(req: Request, res: Response) {
  const csv = await exportCollectionReport(requireToken(req), collectionExportQuery.parse(req.query), req.method === 'GET');
  res.attachment('collection-refund-report.csv').type('text/csv').send(csv);
}
