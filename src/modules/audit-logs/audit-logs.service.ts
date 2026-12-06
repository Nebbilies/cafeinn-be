import { ApiError } from '../../common/api-error.ts';
import { AUDIT_READ_PERMISSION } from '../../common/constants/permissions.constants.ts';
import { pageResult } from '../../common/pagination.ts';
import { transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import { auditDetail, auditSummary } from './audit-logs.presenter.ts';
import { findAuditLog, findAuditPage } from './audit-logs.repository.ts';
import type { AuditList } from './audit-logs.schema.ts';

export async function listAuditLogs(token: string, query: AuditList) {
  // Complete the employee authorization and session update before taking the read snapshot.
  await transaction((tx) => authorize(tx, token, AUDIT_READ_PERMISSION));
  const { rows, count } = await transaction((tx) => findAuditPage(tx, query), 'RepeatableRead');
  return pageResult(rows.map(auditSummary), query, count);
}

export function readAuditLog(token: string, id: bigint) {
  return transaction(async (tx) => {
    await authorize(tx, token, AUDIT_READ_PERMISSION);
    const row = await findAuditLog(tx, id);
    if (!row) throw new ApiError(404, 'AUDIT_LOG_NOT_FOUND');
    return auditDetail(row);
  });
}
