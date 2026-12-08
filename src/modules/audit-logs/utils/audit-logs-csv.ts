import { serializeCsv } from '../../../common/utils/csv.ts';
import { auditSummary } from '../audit-logs.presenter.ts';
import type { AuditRow } from '../audit-logs.repository.ts';

const exportColumns = ['id', 'created_at', 'employee_id', 'employee_name', 'action', 'entity_type', 'entity_id'];

export function auditLogsCsv(rows: readonly AuditRow[]) {
  return serializeCsv(exportColumns, rows.map((entry) => {
    const row = auditSummary(entry);
    return [
      row.id,
      row.createdAt,
      row.actor?.id ?? null,
      row.actor?.fullName ?? null,
      row.action,
      row.entityType,
      row.entityId,
    ];
  }));
}
