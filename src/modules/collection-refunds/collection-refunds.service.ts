import { ApiError } from '../../common/api-error.ts';
import { REPORTS_READ_PERMISSION } from '../../common/constants/permissions.constants.ts';
import { pageResult } from '../../common/pagination.ts';
import { transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import { movementSummary } from './collection-refunds.calculations.ts';
import { bestSellingItems } from './collection-refunds.items.ts';
import { findCollectionMovements, findMovementPage, hasMissingMovements, type Movement } from './collection-refunds.repository.ts';
import { reportMaxRows, type CollectionQuery } from './collection-refunds.schema.ts';

export function movementDto({ settledAt: _settledAt, unknownSince: _unknownSince, occurredAt, ...row }: Movement) {
  return { ...row, occurredAt: occurredAt.toISOString() };
}

export async function collectionReport(token: string, query: CollectionQuery) {
  const actor = await transaction((tx) => authorize(tx, token, REPORTS_READ_PERMISSION));
  const { page, pageSize, ...filters } = query;
  return transaction(async (tx) => {
    const movements = await findCollectionMovements(tx, filters);
    if (movements.length > reportMaxRows) throw new ApiError(422, 'COLLECTION_REPORT_TOO_LARGE');
    const missing = await hasMissingMovements(tx, filters);
    const items = await findMovementPage(tx, query);
    return {
      currency: 'VND',
      timeZone: 'Asia/Ho_Chi_Minh',
      viewerId: actor.id,
      generatedAt: new Date().toISOString(),
      filters,
      ...movementSummary(movements, filters, missing),
      bestSellingItems: await bestSellingItems(tx, filters, missing),
      ...pageResult(items.map(movementDto), { page, pageSize }, movements.length),
    };
  }, 'RepeatableRead');
}
