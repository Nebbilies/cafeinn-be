import { z } from 'zod';
import { MAX_UNSIGNED_SMALLINT } from '../../common/constants/database-limits.constants.ts';
import type { Transaction } from '../../database/transaction.ts';
import { findItemMovementEvidence, findReportItems } from './collection-refunds.repository.ts';
import type { CollectionFilters } from './collection-refunds.schema.ts';
import { MAX_RANKED_ITEMS, MAX_REPORT_ROWS } from './constants/collection-refunds.constants.ts';
import { itemSalesValue } from './utils/collection-refunds-money.ts';

const itemFact = z.object({ orderItemId: z.int().positive(), quantity: z.int().min(1).max(MAX_UNSIGNED_SMALLINT) });
const itemFacts = z.array(itemFact).max(MAX_REPORT_ROWS).refine(
  (rows) => new Set(rows.map((row) => row.orderItemId)).size === rows.length,
);
const settlementHeader = z.object({ fullyPaidOrderIds: z.array(z.int().positive()).max(MAX_REPORT_ROWS) });
const saleEvidence = settlementHeader.extend({ paidItems: itemFacts });
const refundEvidence = z.object({ returnedItems: itemFacts });

type ItemEvent = Awaited<ReturnType<typeof findItemMovementEvidence>>[number];
type OrderItem = Awaited<ReturnType<typeof findReportItems>>[number];
type Contribution = z.output<typeof itemFact> & { orderIds: ReadonlySet<number>; returned: boolean };
type RankingStatus = 'COMPLETE' | 'MISSING_DATA' | 'FILTERED_OUT';

function payload(json: string | null): unknown {
  if (json === null) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function itemContributions(events: readonly ItemEvent[]) {
  const contributions: Contribution[] = [];
  let missing = false;
  for (const event of events) {
    const details = payload(event.detailsJson);
    if (
      event.action === 'PAYMENT_CONFIRMED' ||
      event.action === 'ITEM_CANCELLED' ||
      event.action === 'RECORD_UPDATED'
    ) {
      const header = settlementHeader.safeParse(details);
      if (header.success && header.data.fullyPaidOrderIds.length === 0) continue;
      const sale = saleEvidence.safeParse(details);
      if (!sale.success) {
        missing = true;
        continue;
      }
      if (contributions.length + sale.data.paidItems.length > MAX_REPORT_ROWS) return { contributions: [], missing: true };
      const orderIds = new Set(sale.data.fullyPaidOrderIds);
      for (const item of sale.data.paidItems) {
        contributions.push({ ...item, orderIds, returned: false });
      }
    } else {
      const refund = refundEvidence.safeParse(details);
      if (!refund.success || event.orderId === null) {
        missing = true;
        continue;
      }
      if (contributions.length + refund.data.returnedItems.length > MAX_REPORT_ROWS) return { contributions: [], missing: true };
      const orderIds = new Set([event.orderId]);
      for (const item of refund.data.returnedItems) {
        contributions.push({ ...item, orderIds, returned: true });
      }
    }
  }
  return { contributions, missing };
}

export function rankItems(contributions: readonly Contribution[], items: readonly OrderItem[], orderId?: string) {
  const byItemId = new Map(items.map((item) => [item.id, item]));
  const byMenuItem = new Map<number, { menuItemId: number; name: string; quantity: number; salesValue: bigint }>();
  const sold = new Set<number>();
  let missing = false;
  for (const movement of contributions) {
    const item = byItemId.get(movement.orderItemId);
    if (!item || !movement.orderIds.has(item.orderId) || movement.quantity > item.quantity
      || (!movement.returned && sold.has(item.id))) {
      missing = true;
      continue;
    }
    if (orderId !== undefined && item.orderId !== Number(orderId)) continue;
    if (!movement.returned) sold.add(item.id);
    const quantity = movement.returned ? -movement.quantity : movement.quantity;
    const entry = byMenuItem.get(item.menuItem.id) ?? {
      menuItemId: item.menuItem.id, name: item.menuItem.name, quantity: 0, salesValue: 0n,
    };
    entry.quantity += quantity;
    entry.salesValue += itemSalesValue(quantity, item.unitPrice);
    byMenuItem.set(entry.menuItemId, entry);
  }
  return {
    missing,
    rows: [...byMenuItem.values()]
      .toSorted((a, b) => b.quantity - a.quantity || a.menuItemId - b.menuItemId)
      .slice(0, MAX_RANKED_ITEMS)
      .map((item) => ({ ...item, salesValue: String(item.salesValue) })),
  };
}

export async function bestSellingItems(tx: Transaction, filters: CollectionFilters, movementEvidenceMissing: boolean) {
  if (filters.method || filters.source || filters.shiftId || filters.eventId) {
    return { status: 'FILTERED_OUT' as RankingStatus, items: [] };
  }
  const evidence = await findItemMovementEvidence(tx, filters);
  if (evidence.length > MAX_REPORT_ROWS) return { status: 'MISSING_DATA' as RankingStatus, items: [] };
  const { contributions, missing } = itemContributions(evidence);
  const ids = [...new Set(contributions.map((item) => item.orderItemId))];
  if (ids.length > MAX_REPORT_ROWS) return { status: 'MISSING_DATA' as RankingStatus, items: [] };
  const ranked = rankItems(contributions, await findReportItems(tx, ids), filters.orderId);
  const status: RankingStatus = missing || ranked.missing || movementEvidenceMissing ? 'MISSING_DATA' : 'COMPLETE';
  return { status, items: ranked.rows };
}
