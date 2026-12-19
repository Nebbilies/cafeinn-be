import type { Transaction } from "../../database/transaction.ts";
import {
  findDrawerMovements,
  findPreviousShiftCountedCash,
  findShiftPaymentTotals,
  type ShiftPaymentTotal,
} from "./shifts.cash.repository.ts";
import type { ShiftCashMovementRecord, ShiftRecord } from "./shifts.repository.ts";

export type CashTotals = {
  count: number;
  total: number;
};

export type ShiftCash = {
  openingBalance: number;
  expectedCash: number;
  cashCollections: CashTotals;
  cashReconciliationRequired: CashTotals;
  cashRefunds: CashTotals;
  bankTransferCollections: CashTotals;
  bankTransferRefunds: CashTotals;
  cashIn: CashTotals;
  cashOut: CashTotals;
  movements: ShiftCashMovementRecord[];
};

function emptyTotals(): CashTotals {
  return { count: 0, total: 0 };
}

function paymentTotals(
  rows: readonly ShiftPaymentTotal[],
  kind: ShiftPaymentTotal["kind"],
  method: ShiftPaymentTotal["method"],
  status: ShiftPaymentTotal["status"] = "SUCCEEDED",
): CashTotals {
  const row = rows.find(
    (candidate) => candidate.kind === kind && candidate.method === method && candidate.status === status,
  );
  return { count: row?.count ?? 0, total: row?.total ?? 0 };
}

function drawerMovementTotals(movements: readonly ShiftCashMovementRecord[]) {
  return movements.reduce(
    (totals, movement) => {
      const target = movement.kind === "CASH_IN" ? totals.cashIn : totals.cashOut;
      target.count += 1;
      target.total += movement.amount;
      return totals;
    },
    { cashIn: emptyTotals(), cashOut: emptyTotals() },
  );
}

/**
 * Opening balance is the predecessor's counted cash plus this shift's adjustment.
 * Derived at read time so the current-shift view and the close always agree.
 */
export async function openingBalanceFor(tx: Transaction, shift: ShiftRecord) {
  const previousCountedCash = await findPreviousShiftCountedCash(
    tx,
    shift.previousShiftId,
  );
  return previousCountedCash + shift.openingCashAdjustment;
}

/**
 * The drawer includes cash already collected when the order update needs
 * reconciliation. A later status change moves it between breakdowns only.
 * Bank transfers and pending payments never contribute to expected cash.
 */
export async function readShiftCash(
  tx: Transaction,
  shift: ShiftRecord,
  previousCountedCash?: number,
): Promise<ShiftCash> {
  const openingBalance =
    previousCountedCash === undefined
      ? await openingBalanceFor(tx, shift)
      : previousCountedCash + shift.openingCashAdjustment;
  const payments = await findShiftPaymentTotals(tx, shift.id);
  const movements = await findDrawerMovements(tx, shift.id);
  const succeededCash = paymentTotals(payments, "COLLECTION", "CASH");
  // Closed rows without a snapshot keep the legacy SUCCEEDED-only fallback.
  const cashReconciliationRequired = shift.closedAt === null
    ? paymentTotals(payments, "COLLECTION", "CASH", "RECONCILIATION_REQUIRED")
    : emptyTotals();
  const cashCollections = {
    count: succeededCash.count + cashReconciliationRequired.count,
    total: succeededCash.total + cashReconciliationRequired.total,
  };
  const cashRefunds = paymentTotals(payments, "REFUND", "CASH");
  const bankTransferCollections = paymentTotals(payments, "COLLECTION", "BANK_TRANSFER");
  const bankTransferRefunds = paymentTotals(payments, "REFUND", "BANK_TRANSFER");
  const { cashIn, cashOut } = drawerMovementTotals(movements);
  const expectedCash =
    openingBalance +
    cashCollections.total -
    cashRefunds.total +
    cashIn.total -
    cashOut.total;
  return {
    openingBalance,
    expectedCash,
    cashCollections,
    cashReconciliationRequired,
    cashRefunds,
    bankTransferCollections,
    bankTransferRefunds,
    cashIn,
    cashOut,
    movements,
  };
}
