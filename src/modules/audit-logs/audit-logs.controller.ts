import type { Request, Response } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import { auditId, auditListQuery } from './audit-logs.schema.ts';
import { listAuditLogs, readAuditLog } from './audit-logs.service.ts';

export async function list(req: Request, res: Response) {
  res.json(await listAuditLogs(requireToken(req), auditListQuery.parse(req.query)));
}

export async function detail(req: Request, res: Response) {
  res.json(await readAuditLog(requireToken(req), BigInt(auditId.parse(req.params.id))));
}
