import { ApiError } from '../../common/api-error.ts';
import { transaction } from '../../database/transaction.ts';
import { authorizeAnyOf } from '../auth/auth.service.ts';
import type { DiningTableListQuery } from './dining-tables.schema.ts';
import { TABLE_READ_PERMISSIONS } from './dining-tables.constants.ts';
import {
  diningTableDto,
  findDiningTable,
  findDiningTablePage,
} from './dining-tables.repository.ts';

/**
 * Table reads accept `tables.manage` or `sales.manage`. The any-of authorization
 * refreshes the session idle timestamp only after a successful permission check.
 */
export function listDiningTables(token: string, query: DiningTableListQuery) {
  return transaction(async (tx) => {
    await authorizeAnyOf(tx, token, TABLE_READ_PERMISSIONS);
    return findDiningTablePage(tx, query);
  });
}

export function diningTableDetail(token: string, id: number) {
  return transaction(async (tx) => {
    await authorizeAnyOf(tx, token, TABLE_READ_PERMISSIONS);
    const row = await findDiningTable(tx, id);
    if (!row) throw new ApiError(404, 'TABLE_NOT_FOUND');
    return diningTableDto(row);
  });
}
