import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { AUDIT_READ_PERMISSION } from '../../common/constants/permissions.constants.ts';
import { pageResult } from '../../common/pagination.ts';
import { serializeCsv } from '../../common/utils/csv.ts';
import { transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import { auditDetail, auditSummary } from './audit-logs.presenter.ts';
import { findAuditExportRows, findAuditLog, findAuditPage } from './audit-logs.repository.ts';
import { maxAuditExportRows, type AuditFilters, type AuditList } from './audit-logs.schema.ts';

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

const exportColumns = ['id', 'created_at', 'employee_id', 'employee_name', 'action', 'entity_type', 'entity_id'];

export function exportAuditLogs(token: string, filters: AuditFilters, recordExport: boolean) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, AUDIT_READ_PERMISSION);
    const rows = await findAuditExportRows(tx, filters);
    if (rows.length > maxAuditExportRows) throw new ApiError(422, 'AUDIT_EXPORT_TOO_LARGE');
    const csv = serializeCsv(exportColumns, rows.map(auditSummary).map((row) => [
      row.id,
      row.createdAt,
      row.actor?.id ?? null,
      row.actor?.fullName ?? null,
      row.action,
      row.entityType,
      row.entityId,
    ]));
    // The export's event belongs to later reads and is committed before sending the file.
    if (recordExport) {
      await audit(tx, {
        action: 'REPORT_EXPORTED',
        employeeId: actor.id,
        entityType: 'AuditLogExport',
        details: { format: 'csv', filters, rowCount: rows.length },
      });
    }
    return csv;
  });
}
