import type { DisplayOrderLineDto } from "./payments.schema.ts";

export type ActiveOrderItemRow = {
  id: number;
  quantity: number;
  cancelledQuantity: number;
  unitPrice: number;
  menuItem: { name: string };
};

/** Shared mapping of active (non-cancelled) order item lines, ascending by ID. */
export function buildActiveOrderItemLines(
  orderItems: readonly ActiveOrderItemRow[],
): DisplayOrderLineDto[] {
  const items: DisplayOrderLineDto[] = [];
  for (const item of orderItems) {
    const quantity = item.quantity - item.cancelledQuantity;
    if (quantity <= 0) continue;
    items.push({
      orderItemId: item.id,
      menuItemName: item.menuItem.name,
      quantity,
      unitPrice: item.unitPrice,
      lineTotal: quantity * item.unitPrice,
    });
  }
  return items;
}
