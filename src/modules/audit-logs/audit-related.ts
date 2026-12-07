import { MAX_SIGNED_INT } from '../../common/constants/database-limits.constants.ts';
import type { Transaction } from '../../database/transaction.ts';
import { findOrderReferences, findRefundReferences, findShiftReferences, findTransactionReferences } from './audit-related.repository.ts';
import type { auditDetail } from './audit-logs.presenter.ts';
import type { AuditRelatedRecords } from './audit-logs.schema.ts';

function distinctIds(ids: (number | null | undefined)[]) {
  return [...new Set(ids.filter((id): id is number => id !== null && id !== undefined))].toSorted((a, b) => a - b);
}

async function orderReference(tx: Transaction, detail: ReturnType<typeof auditDetail>, id: number) {
  if (detail.entityType === 'Order') return id;
  if (detail.entityType === 'OrderItem') {
    const item = await tx.orderItem.findUnique({ where: { id }, select: { orderId: true } });
    return item?.orderId;
  }
  if (detail.entityType === 'RoomRental') {
    const details = detail.details;
    if (details && 'orderId' in details && typeof details.orderId === 'number') return details.orderId;
    if (details && 'order_id' in details && typeof details.order_id === 'number') return details.order_id;
    const rental = await tx.roomRental.findUnique({ where: { id }, select: { roomChargeOrderId: true } });
    return rental?.roomChargeOrderId;
  }
  if (detail.entityType === 'EventSurcharge') {
    const surcharge = await tx.eventSurcharge.findUnique({ where: { id }, select: { orderId: true } });
    return surcharge?.orderId;
  }
  if (detail.entityType === 'EventCheckIn') {
    const surcharge = await tx.eventSurcharge.findUnique({ where: { checkInId: id }, select: { orderId: true } });
    return surcharge?.orderId;
  }
}

function relatedTransactionRows(rows: Awaited<ReturnType<typeof findTransactionReferences>>) {
  return {
    orderIds: distinctIds(rows.map((row) => row.orderId)),
    transactionIds: distinctIds(rows.map((row) => row.transactionId)),
    shiftIds: distinctIds(rows.map((row) => row.shiftId)),
  };
}

export async function auditRelatedRecords(tx: Transaction, detail: ReturnType<typeof auditDetail>): Promise<AuditRelatedRecords> {
  const empty = { orderIds: [], transactionIds: [], shiftIds: [] };
  const id = Number(detail.entityId);
  if (!Number.isInteger(id) || id <= 0 || id > MAX_SIGNED_INT) return empty;
  if (detail.entityType === 'PaymentTransaction') return relatedTransactionRows(await findTransactionReferences(tx, id));
  if (detail.entityType === 'Receipt') {
    const receipt = await tx.receipt.findUnique({ where: { id }, select: { transactionId: true } });
    if (receipt) return relatedTransactionRows(await findTransactionReferences(tx, receipt.transactionId));
    return empty;
  }
  if (detail.entityType === 'RefundRequest') {
    const row = await findRefundReferences(tx, id);
    if (!row) return empty;
    return {
      orderIds: distinctIds([row.orderId]),
      transactionIds: distinctIds([row.transactionId, row.refundTransactionId]),
      shiftIds: distinctIds([row.shiftId, row.refundShiftId]),
    };
  }
  if (detail.entityType === 'CashierShift') {
    return relatedTransactionRows(await findShiftReferences(tx, id));
  }
  const orderId = await orderReference(tx, detail, id);
  if (orderId === undefined || orderId === null) return empty;
  const rows = await findOrderReferences(tx, orderId);
  return {
    orderIds: distinctIds(rows.map((row) => row.orderId)),
    transactionIds: distinctIds(rows.map((row) => row.transactionId)),
    shiftIds: distinctIds(rows.flatMap((row) => [row.shiftId, row.actualShiftId])),
  };
}
