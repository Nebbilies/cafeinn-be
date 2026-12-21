import type { Transaction } from '../../database/transaction.ts';

type TransactionReference = { orderId: number | null; transactionId: number | null; shiftId: number | null };

export function findTransactionReferences(tx: Transaction, id: number) {
  return tx.$queryRaw<TransactionReference[]>`
    SELECT COALESCE(original.original_order_id, a.original_order_id) AS orderId,
           t.id AS transactionId, t.received_in_shift_id AS shiftId
    FROM payment_transactions t
    LEFT JOIN refund_requests r ON r.refund_transaction_id = t.id
    LEFT JOIN v_payment_allocation_orders original ON original.allocation_id = r.allocation_id
    LEFT JOIN v_payment_allocation_orders a ON a.transaction_id = t.id
    WHERE t.id = ${id}
    UNION ALL
    SELECT original.original_order_id, collected.id, collected.received_in_shift_id
    FROM refund_requests r
    JOIN v_payment_allocation_orders original ON original.allocation_id = r.allocation_id
    JOIN payment_transactions collected ON collected.id = original.transaction_id
    WHERE r.refund_transaction_id = ${id}`;
}

export function findShiftReferences(tx: Transaction, id: number) {
  return tx.$queryRaw<TransactionReference[]>`
    SELECT COALESCE(original.original_order_id, a.original_order_id) AS orderId,
           t.id AS transactionId, s.id AS shiftId
    FROM cashier_shifts s
    LEFT JOIN payment_transactions t ON t.received_in_shift_id = s.id
    LEFT JOIN refund_requests r ON r.refund_transaction_id = t.id
    LEFT JOIN v_payment_allocation_orders original ON original.allocation_id = r.allocation_id
    LEFT JOIN v_payment_allocation_orders a ON a.transaction_id = t.id
    WHERE s.id = ${id}`;
}

export async function findRefundReferences(tx: Transaction, id: number) {
  const [row] = await tx.$queryRaw<{
    orderId: number | null; transactionId: number; shiftId: number | null;
    refundTransactionId: number | null; refundShiftId: number | null;
  }[]>`
    SELECT a.original_order_id AS orderId, original.id AS transactionId, original.received_in_shift_id AS shiftId,
           refunded.id AS refundTransactionId, refunded.received_in_shift_id AS refundShiftId
    FROM refund_requests r
    JOIN v_payment_allocation_orders a ON a.allocation_id = r.allocation_id
    JOIN payment_transactions original ON original.id = a.transaction_id
    LEFT JOIN payment_transactions refunded ON refunded.id = r.refund_transaction_id
    WHERE r.id = ${id}`;
  return row;
}

export function findOrderReferences(tx: Transaction, id: number) {
  return tx.$queryRaw<{ orderId: number; transactionId: number | null; shiftId: number; actualShiftId: number | null }[]>`
    SELECT o.id AS orderId, a.transaction_id AS transactionId,
           o.created_in_shift_id AS shiftId, t.received_in_shift_id AS actualShiftId
    FROM orders o
    LEFT JOIN v_payment_allocation_orders a ON a.original_order_id = o.id
    LEFT JOIN payment_transactions t ON t.id = a.transaction_id
    WHERE o.id = ${id}
    UNION ALL
    SELECT o.id AS orderId, refunded.id AS transactionId,
           o.created_in_shift_id AS shiftId, refunded.received_in_shift_id AS actualShiftId
    FROM orders o
    JOIN v_payment_allocation_orders a ON a.original_order_id = o.id
    JOIN refund_requests r ON r.allocation_id = a.allocation_id
    JOIN payment_transactions refunded ON refunded.id = r.refund_transaction_id
    WHERE o.id = ${id}`;
}
