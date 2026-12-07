import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { REPORTS_READ_PERMISSION } from '../../common/constants/permissions.constants.ts';
import { pageResult } from '../../common/pagination.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import { movementSummary } from './collection-refunds.calculations.ts';
import { bestSellingItems } from './collection-refunds.items.ts';
import { movementDto } from './collection-refunds.presenter.ts';
import { findCollectionMovements, findMovementPage, hasMissingMovements } from './collection-refunds.repository.ts';
import type { CollectionFilters, CollectionQuery } from './collection-refunds.schema.ts';
import { MAX_REPORT_ROWS } from './constants/collection-refunds.constants.ts';
import { collectionCsv } from './utils/collection-refunds-csv.ts';

async function reportEvidence(tx: Transaction, filters: CollectionFilters) {
  const movements = await findCollectionMovements(tx, filters);
  if (movements.length > MAX_REPORT_ROWS) throw new ApiError(422, 'COLLECTION_REPORT_TOO_LARGE');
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
