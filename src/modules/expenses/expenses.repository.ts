import { ApiError } from "../../common/api-error.ts";
import { MAX_UNSIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import { pageOffset } from "../../common/pagination.ts";
import { toDatabaseDate } from "../../common/utils/calendar-date.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { ExpenseEntry, Prisma } from "../../generated/prisma/client.ts";
import {
  EXPENSE_AUDIT_ACTIONS,
  EXPENSE_AUDIT_ENTITY,
} from "./constants/expenses.constants.ts";
import { expenseDto } from "./expenses.presenter.ts";
import {
  expenseAuditDetails,
  type ExpenseAuditDates,
  type ExpenseInput,
  type ExpenseListQuery,
} from "./expenses.schema.ts";
import { expenseRecognitionDate } from "./utils/expense-dates.ts";

async function withAllocationDates(tx: Transaction, rows: ExpenseEntry[]) {
  const revisions = rows
    .filter(({ sourceCode }) => sourceCode !== null)
    .map(({ id, revision }) => ({
      entityKey: { path: "$.id", equals: id },
      details: { path: "$.after.revision", equals: revision },
    }));
  if (revisions.length === 0) return rows.map((row) => expenseDto(row));

  const logs = await tx.auditLog.findMany({
    where: {
      entityType: EXPENSE_AUDIT_ENTITY,
      action: { in: [...EXPENSE_AUDIT_ACTIONS] },
      OR: revisions,
    },
    select: { details: true },
  });
  const datesById = new Map<number, ExpenseAuditDates>();
  for (const { details } of logs) {
    const parsed = expenseAuditDetails.safeParse(details);
    if (!parsed.success) throw new Error("Invalid expense allocation audit.");
    const { after } = parsed.data;
    if (datesById.has(after.id))
      throw new Error("Duplicate expense audit revision.");
    datesById.set(after.id, after);
  }
  return rows.map((row) => {
    const dates = datesById.get(row.id);
    if (row.sourceCode && !dates?.allocationEndsOn)
      throw new Error("Missing expense allocation audit.");
    return expenseDto(row, dates);
  });
}

export async function findExpensePage(
  tx: Transaction,
  query: ExpenseListQuery,
) {
  const where: Prisma.ExpenseEntryWhereInput = {
    category: query.category,
    voidedAt:
      query.status === "all"
        ? undefined
        : query.status === "active"
          ? null
          : { not: null },
    occurredOn: {
      gte: query.fromDate && toDatabaseDate(query.fromDate),
      lte: query.toDate && toDatabaseDate(query.toDate),
    },
  };
  const rows = await tx.expenseEntry.findMany({
    where,
    orderBy: [
      { occurredOn: query.sort === "occurredOn.asc" ? "asc" : "desc" },
      { id: "asc" },
    ],
    skip: pageOffset(query),
    take: query.pageSize,
  });
  const count = await tx.expenseEntry.count({ where });
  const items = await withAllocationDates(tx, rows);
  return { items, count };
}

export async function requireExpense(tx: Transaction, id: number) {
  const row = await tx.expenseEntry.findUnique({ where: { id } });
  if (!row) throw new ApiError(404, "EXPENSE_NOT_FOUND");
  const [expense] = await withAllocationDates(tx, [row]);
  return expense;
}

export async function findActiveExpensesInPeriod(
  tx: Transaction,
  fromDate: string,
  toDate: string,
  take: number,
) {
  const rows = await tx.expenseEntry.findMany({
    where: {
      voidedAt: null,
      occurredOn: {
        gte: toDatabaseDate(fromDate),
        lte: toDatabaseDate(toDate),
      },
    },
    orderBy: { id: "asc" },
    take,
  });
  return withAllocationDates(tx, rows);
}

export async function lockPeriodExpenseRevisions(
  tx: Transaction,
  fromDate: string,
  toDate: string,
  take: number,
) {
  // In RepeatableRead the date-index range locks cover rows and insertion gaps.
  // They also block inserts and corrections that move a row into this period.
  const rows = await tx.$queryRaw<{ id: number; revision: number | bigint }[]>`
    SELECT id, revision FROM expense_entries
    FORCE INDEX (expense_entries_occurred_on_category_idx)
    WHERE occurred_on BETWEEN ${toDatabaseDate(fromDate)} AND ${toDatabaseDate(toDate)}
      AND voided_at IS NULL
    LIMIT ${take}
    FOR UPDATE`;
  return rows.map(({ id, revision }) => ({ id, revision: Number(revision) }));
}

function allocationData(input: ExpenseInput) {
  const {
    allocationEndsOn,
    monthlyStatementReceivedOn = null,
    documentNumber = null,
    allocationBasis = null,
    ...fields
  } = input;
  return {
    ...fields,
    documentNumber,
    allocationBasis,
    occurredOn: toDatabaseDate(
      expenseRecognitionDate(allocationEndsOn, monthlyStatementReceivedOn),
    ),
  };
}

export function insertExpense(tx: Transaction, input: ExpenseInput) {
  return tx.expenseEntry.create({ data: allocationData(input) });
}

async function changeActiveExpense(
  tx: Transaction,
  id: number,
  revision: number,
  change: Prisma.ExpenseEntryUpdateInput,
) {
  const result = await tx.expenseEntry.updateMany({
    where: {
      id,
      revision: { equals: revision, lt: MAX_UNSIGNED_INT },
      voidedAt: null,
    },
    data: { ...change, revision: { increment: 1 } },
  });
  if (result.count !== 1) throw new ApiError(409, "EXPENSE_STATE_CONFLICT");
  return tx.expenseEntry.findUniqueOrThrow({ where: { id } });
}

export function correctExpense(
  tx: Transaction,
  id: number,
  revision: number,
  input: ExpenseInput,
) {
  return changeActiveExpense(tx, id, revision, allocationData(input));
}

export function voidExpense(tx: Transaction, id: number, revision: number) {
  return changeActiveExpense(tx, id, revision, { voidedAt: new Date() });
}
