import { ApiError } from '../../common/api-error.ts';
import type { Transaction } from '../../database/transaction.ts';
import { findCollectionMovements, findMissingMovementShifts, hasMissingMovements } from './collection-refunds.repository.ts';
import type { CollectionFilters } from './collection-refunds.schema.ts';
import { MAX_REPORT_ROWS } from './constants/collection-refunds.constants.ts';

async function boundedMovements(tx: Transaction, filters: CollectionFilters, shiftIds?: readonly number[]) {
  const movements = await findCollectionMovements(tx, filters, shiftIds);
  if (movements.length > MAX_REPORT_ROWS) throw new ApiError(422, 'COLLECTION_REPORT_TOO_LARGE');
  return movements;
}

export async function readRecordedMoney(tx: Transaction, filters: CollectionFilters) {
  const movements = await boundedMovements(tx, filters);
  return { movements, missing: await hasMissingMovements(tx, filters) };
}

export async function readRecordedCashByShift(tx: Transaction, filters: CollectionFilters, shiftIds: readonly number[]) {
  if (shiftIds.length === 0) return { movements: [], missingShiftIds: new Set<number>() };
  const cashFilters = { ...filters, method: 'CASH' as const };
  const movements = await boundedMovements(tx, cashFilters, shiftIds);
  const missingShiftIds = await findMissingMovementShifts(tx, cashFilters, shiftIds);
  return { movements, missingShiftIds };
}
