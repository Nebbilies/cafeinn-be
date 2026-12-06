import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { REPORTS_READ_PERMISSION } from '../../common/constants/permissions.constants.ts';
import { pageResult } from '../../common/pagination.ts';
import { serializeCsv } from '../../common/utils/csv.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import { movementSummary } from './collection-refunds.calculations.ts';
import { bestSellingItems } from './collection-refunds.items.ts';
import { findCollectionMovements, findMovementPage, hasMissingMovements, type Movement } from './collection-refunds.repository.ts';
import { reportMaxRows, type CollectionFilters, type CollectionQuery } from './collection-refunds.schema.ts';

export function movementDto({ settledAt: _settledAt, unknownSince: _unknownSince, occurredAt, ...row }: Movement) {
  return { ...row, occurredAt: occurredAt.toISOString() };
}

async function reportEvidence(tx: Transaction, filters: CollectionFilters) {
  const movements = await findCollectionMovements(tx, filters);
  if (movements.length > reportMaxRows) throw new ApiError(422, 'COLLECTION_REPORT_TOO_LARGE');
  const missing = await hasMissingMovements(tx, filters);
  return { movements, missing, calculated: movementSummary(movements, filters, missing) };
}

export async function collectionReport(token: string, query: CollectionQuery) {
  const actor = await transaction((tx) => authorize(tx, token, REPORTS_READ_PERMISSION));
  const { page, pageSize, ...filters } = query;
  return transaction(async (tx) => {
    const { movements, missing, calculated } = await reportEvidence(tx, filters);
    const items = await findMovementPage(tx, query);
    return {
      currency: 'VND',
      timeZone: 'Asia/Ho_Chi_Minh',
      viewerId: actor.id,
      generatedAt: new Date().toISOString(),
      filters,
      ...calculated,
      bestSellingItems: await bestSellingItems(tx, filters, missing),
      ...pageResult(items.map(movementDto), { page, pageSize }, movements.length),
    };
  }, 'RepeatableRead');
}

const exportColumns = [
  'record_type', 'data_status', 'issues', 'currency', 'kind', 'id', 'transaction_id', 'order_id',
  'occurred_at', 'source', 'method', 'shift_id', 'collected_vnd', 'refunded_vnd', 'net_vnd',
];

export function collectionCsv(movements: readonly Movement[], calculated: ReturnType<typeof movementSummary>) {
  const metadata = [
    'REPORT', calculated.dataStatus, calculated.issues.join('|'), 'VND',
    null, null, null, null, null, null, null, null, null, null, null,
  ];
  const rows = movements.map((movement) => {
    const row = movementDto(movement);
    const amount = BigInt(row.amount);
    const collection = row.kind === 'COLLECTION';
    return [
      'MOVEMENT', null, null, 'VND', row.kind, row.id, row.transactionId, row.orderId,
      row.occurredAt, row.source, row.method, row.shiftId,
      collection ? amount : 0n, collection ? 0n : amount, collection ? amount : -amount,
    ];
  });
  return serializeCsv(exportColumns, [metadata, ...rows]);
}

export async function exportCollectionReport(token: string, filters: CollectionFilters, recordExport: boolean) {
  const actor = await transaction((tx) => authorize(tx, token, REPORTS_READ_PERMISSION));
  return transaction(async (tx) => {
    const { movements, calculated } = await reportEvidence(tx, filters);
    const csv = collectionCsv(movements, calculated);
    if (recordExport) {
      await audit(tx, {
        action: 'REPORT_EXPORTED',
        employeeId: actor.id,
        entityType: 'CollectionRefundReport',
        details: {
          format: 'csv', filters, rowCount: movements.length,
          dataStatus: calculated.dataStatus, issues: calculated.issues,
        },
      });
    }
    return csv;
  }, 'RepeatableRead');
}
