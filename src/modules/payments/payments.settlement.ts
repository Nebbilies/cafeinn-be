import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import type { Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { buildPaymentConfirmedAudit } from "./payments.audit.ts";
import {
  findSettledItemsForOrders,
  markOrdersPaid,
} from "./payments.repository.ts";
import {
  paymentAllocationSourceKey,
  type CashAllocationInput,
  type PaymentSourcesDto,
} from "./payments.schema.ts";

/** One payment allocation with every source column present, as stored. */
export type CanonicalAllocation = {
  orderId: number | null;
  eventSurchargeId: number | null;
  roomRentalId: number | null;
  amount: number;
};

export function normalizeAllocation(
  allocation: CashAllocationInput,
): CanonicalAllocation {
  return {
    orderId: allocation.orderId ?? null,
    eventSurchargeId: allocation.eventSurchargeId ?? null,
    roomRentalId: allocation.roomRentalId ?? null,
    amount: allocation.amount,
  };
}

/** Distinct room rental IDs targeted by a set of allocations. */
export function allocationRentalIds(
  allocations: readonly CashAllocationInput[],
): number[] {
  return [
    ...new Set(
      allocations.flatMap((allocation) =>
        allocation.roomRentalId === undefined ? [] : [allocation.roomRentalId],
      ),
    ),
  ];
}

/** Whether a Prisma error is a unique-constraint violation (`P2002`). */
export function isUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

/** Remaining due per payable source key of one order (items, surcharges, rentals). */
export function buildDueBySource(
  orderId: number,
  summary: PaymentSourcesDto,
): Map<string, number> {
  const dueBySource = new Map<string, number>([
    [`order:${orderId}`, summary.sources.items.dueAmount],
  ]);
  for (const surcharge of summary.sources.eventSurcharges) {
    dueBySource.set(`surcharge:${surcharge.eventSurchargeId}`, surcharge.dueAmount);
  }
  for (const rental of summary.sources.roomRentals) {
    dueBySource.set(`rental:${rental.roomRentalId}`, rental.dueAmount);
  }
  return dueBySource;
}

export type AllocationValidation = {
  amount: number;
  allocations: readonly CashAllocationInput[];
  dueBySource: ReadonlyMap<string, number>;
  /** Wording of the total the allocations must sum to. */
  amountLabel: "collection" | "transaction";
  /** Reject a second allocation on the same source instead of merging it. */
  distinctSources: boolean;
  /** Override the source key, for example to enforce a direct order target. */
  sourceKey?: (allocation: CashAllocationInput) => string;
};

/**
 * Validate allocations against the remaining due of each source and return the
 * requested amount per source key. Throws `400 INVALID_INPUT` for a foreign or
 * duplicate source or a wrong total, and `409 PAYMENT_EXCEEDS_DUE` when a source
 * would be over-collected.
 */
export function validateAllocationsAgainstDue(
  validation: AllocationValidation,
): Map<string, number> {
  const sourceKey = validation.sourceKey ?? paymentAllocationSourceKey;
  const requestedBySource = new Map<string, number>();
  let requestedTotal = 0;
  for (const allocation of validation.allocations) {
    const key = sourceKey(allocation);
    if (!validation.dueBySource.has(key)) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "An allocation source does not belong to the requested order.",
      );
    }
    if (validation.distinctSources && requestedBySource.has(key)) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "Allocations must target distinct sources.",
      );
    }
    requestedTotal += allocation.amount;
    requestedBySource.set(
      key,
      (requestedBySource.get(key) ?? 0) + allocation.amount,
    );
  }
  if (requestedTotal !== validation.amount) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      `Allocations must sum to the ${validation.amountLabel} amount.`,
    );
  }
  for (const [key, requested] of requestedBySource) {
    if (requested > (validation.dueBySource.get(key) ?? 0)) {
      throw new ApiError(
        409,
        "PAYMENT_EXCEEDS_DUE",
        "An allocation exceeds the remaining due for its source.",
      );
    }
  }
  return requestedBySource;
}

function settledPaidItems(
  items: { id: number; quantity: number; cancelledQuantity: number }[],
) {
  return items
    .filter((item) => item.quantity - item.cancelledQuantity > 0)
    .map((item) => ({
      orderItemId: item.id,
      quantity: item.quantity - item.cancelledQuantity,
    }));
}

/**
 * Mark every fully settled order `PAID` and write the `PAYMENT_CONFIRMED` audit
 * row, with the non-cancelled item quantities as evidence. An empty
 * `fullyPaidOrderIds` writes only the audit row. Shared by cash collection,
 * webhook confirmation, and manual reconciliation.
 */
export async function settleOrdersAndAudit(
  tx: Transaction,
  input: {
    transactionId: number;
    employeeId: number | null;
    fullyPaidOrderIds: readonly number[];
  },
): Promise<void> {
  await markOrdersPaid(tx, input.fullyPaidOrderIds);
  const paidItems = settledPaidItems(
    await findSettledItemsForOrders(tx, input.fullyPaidOrderIds),
  );
  await audit(
    tx,
    buildPaymentConfirmedAudit({
      transactionId: input.transactionId,
      employeeId: input.employeeId,
      fullyPaidOrderIds: input.fullyPaidOrderIds,
      paidItems,
    }),
  );
}
