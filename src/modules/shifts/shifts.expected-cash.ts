import type { Transaction } from "../../database/transaction.ts";
import {
  findDrawerMovements,
  findPreviousShiftCountedCash,
  findSucceededPaymentTotals,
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
): CashTotals {
  const row = rows.find(
    (candidate) => candidate.kind === kind && candidate.method === method,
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
 * Live drawer arithmetic. `expectedCash` is opening balance plus succeeded cash
 * collections minus succeeded cash refunds plus valid cash additions minus valid
 * drawer cash withdrawals. Bank transfers are reported separately and never enter
 * expected cash; pending and reconciliation-required transactions are excluded
 * because only `SUCCEEDED` rows are read. Close reuses this exact read.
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
  const payments = await findSucceededPaymentTotals(tx, shift.id);
  const movements = await findDrawerMovements(tx, shift.id);
  const cashCollections = paymentTotals(payments, "COLLECTION", "CASH");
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
    cashRefunds,
    bankTransferCollections,
    bankTransferRefunds,
    cashIn,
    cashOut,
    movements,
  };
}
