import type { Prisma } from "../../generated/prisma/client.ts";
import type {
  PaymentMethod,
  TransactionKind,
  TransactionStatus,
} from "../../generated/prisma/enums.ts";
import type { Transaction } from "../../database/transaction.ts";

const orderPaymentSourceFields = {
  id: true,
  serviceType: true,
  status: true,
  orderItems: {
    select: { quantity: true, cancelledQuantity: true, unitPrice: true },
  },
  eventSurcharges: {
    orderBy: { id: "asc" as const },
    select: { id: true, checkInId: true, unitPrice: true, amount: true },
  },
  roomRentals: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      roomId: true,
      checkedInAt: true,
      checkedOutAt: true,
      amount: true,
    },
  },
} as const;

const allocationWithRefundsFields = {
  amount: true,
  orderId: true,
  eventSurchargeId: true,
  roomRentalId: true,
  refundRequests: {
    where: { status: "COMPLETED" as const },
    select: { amount: true },
  },
} as const;

const confirmedCollectionFields = {
  id: true,
  receivedInShiftId: true,
  method: true,
  amount: true,
  cashTendered: true,
  transferContent: true,
  bankReference: true,
  createdAt: true,
  paymentAllocations: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      amount: true,
      orderId: true,
      eventSurchargeId: true,
      roomRentalId: true,
    },
  },
} as const;

export type OrderPaymentSourceRow = Prisma.OrderGetPayload<{
  select: typeof orderPaymentSourceFields;
}>;

export type OrderSucceededAllocationRow = Prisma.PaymentAllocationGetPayload<{
  select: typeof allocationWithRefundsFields;
}>;

export type OrderPaymentSourcesRecord = {
  order: OrderPaymentSourceRow;
  allocations: OrderSucceededAllocationRow[];
};

export type ConfirmedCollectionRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof confirmedCollectionFields;
}>;

export type LockedPaymentTransaction = {
  id: number;
  receivedInShiftId: number | null;
  kind: TransactionKind;
  method: PaymentMethod;
  amount: number;
  status: TransactionStatus;
  targetOrderId: number | null;
};

/**
 * Load one order's three payable sources together with every `SUCCEEDED`
 * `COLLECTION` allocation referencing the order, its event surcharges, or its
 * room rentals, and completed refunds against each allocation.
 */
export async function findOrderPaymentSources(
  tx: Transaction,
  orderId: number,
): Promise<OrderPaymentSourcesRecord | null> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: orderPaymentSourceFields,
  });
  if (order === null) return null;
  const allocations = await tx.paymentAllocation.findMany({
    where: {
      transaction: { kind: "COLLECTION", status: "SUCCEEDED" },
      OR: [
        { orderId },
        { eventSurcharge: { is: { orderId } } },
        { roomRental: { is: { roomChargeOrderId: orderId } } },
      ],
    },
    select: allocationWithRefundsFields,
  });
  return { order, allocations };
}

/** Lock one payment transaction row `FOR UPDATE` inside the caller's transaction. */
export async function lockPaymentTransactionRow(
  tx: Transaction,
  transactionId: number,
): Promise<LockedPaymentTransaction | null> {
  const [row] = await tx.$queryRaw<
    {
      id: number | bigint;
      receivedInShiftId: number | bigint | null;
      kind: TransactionKind;
      method: PaymentMethod;
      amount: number | bigint;
      status: TransactionStatus;
      targetOrderId: number | bigint | null;
    }[]
  >`
    SELECT id,
           received_in_shift_id AS receivedInShiftId,
           kind,
           method,
           amount,
           status,
           target_order_id AS targetOrderId
    FROM payment_transactions
    WHERE id = ${transactionId}
    FOR UPDATE`;
  if (row === undefined) return null;
  return {
    id: Number(row.id),
    receivedInShiftId:
      row.receivedInShiftId === null ? null : Number(row.receivedInShiftId),
    kind: row.kind,
    method: row.method,
    amount: Number(row.amount),
    status: row.status,
    targetOrderId:
      row.targetOrderId === null ? null : Number(row.targetOrderId),
  };
}

/** Read one confirmed collection transaction by ID for receipt issuance or display. */
export function findConfirmedCollectionRowById(
  tx: Transaction,
  transactionId: number,
): Promise<ConfirmedCollectionRow | null> {
  return tx.paymentTransaction.findFirst({
    where: { id: transactionId, kind: "COLLECTION", status: "SUCCEEDED" },
    select: confirmedCollectionFields,
  });
}

/** List confirmed collection transactions allocated to an order or its attached charges. */
export function listConfirmedCollectionRowsForOrder(
  tx: Transaction,
  orderId: number,
): Promise<ConfirmedCollectionRow[]> {
  return tx.paymentTransaction.findMany({
    where: {
      kind: "COLLECTION",
      status: "SUCCEEDED",
      paymentAllocations: {
        some: {
          OR: [
            { orderId },
            { eventSurcharge: { is: { orderId } } },
            { roomRental: { is: { roomChargeOrderId: orderId } } },
          ],
        },
      },
    },
    orderBy: { id: "asc" },
    select: confirmedCollectionFields,
  });
}
