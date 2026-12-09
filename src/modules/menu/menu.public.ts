import { ApiError } from '../../common/api-error.ts';
import type { Transaction } from '../../database/transaction.ts';
import { findSaleablePrices, lockMenuItems } from './menu.repository.ts';

/** Call inside the order transaction, then persist the returned prices on its new order lines. */
export async function resolveOrderMenuItems(tx: Transaction, menuItemIds: readonly number[]) {
  const ids = [...new Set(menuItemIds)].sort((left, right) => left - right);
  if (ids.length === 0) return [];

  await lockMenuItems(tx, ids);
  const items = await findSaleablePrices(tx, ids);
  if (items.length !== ids.length) throw new ApiError(409, 'MENU_ITEM_UNAVAILABLE');
  return items.map(({ id, unitPrice }) => ({ menuItemId: id, unitPrice }));
}
