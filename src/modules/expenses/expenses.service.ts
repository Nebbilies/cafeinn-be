import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { EXPENSES_MANAGE_PERMISSION } from "../../common/constants/permissions.constants.ts";
import { pageResult } from "../../common/pagination.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { authorize } from "../auth/auth.service.ts";
import { EXPENSE_AUDIT_ENTITY } from "./constants/expenses.constants.ts";
import { expenseDto } from "./expenses.presenter.ts";
import {
  correctExpense,
  findExpensePage,
  insertExpense,
  requireExpense,
  voidExpense,
} from "./expenses.repository.ts";
import {
  createExpenseSchema,
  type ExpenseCancellation,
  type ExpenseInput,
  type ExpenseListQuery,
  type ExpensePatch,
} from "./expenses.schema.ts";

function expenseWrite<T>(work: (tx: Transaction) => Promise<T>) {
  return transaction(work).catch((error: unknown) => {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new ApiError(409, "EXPENSE_SOURCE_CONFLICT");
    }
    throw error;
  });
}

export async function listExpenses(token: string, query: ExpenseListQuery) {
  await transaction((tx) => authorize(tx, token, EXPENSES_MANAGE_PERMISSION));
  const { items, count } = await transaction(
    (tx) => findExpensePage(tx, query),
    "RepeatableRead",
  );
  return pageResult(items, query, count);
}

export function expenseDetail(token: string, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, EXPENSES_MANAGE_PERMISSION);
    return requireExpense(tx, id);
  });
}

export function createExpense(token: string, input: ExpenseInput) {
  return expenseWrite(async (tx) => {
    const actor = await authorize(tx, token, EXPENSES_MANAGE_PERMISSION);
    const row = await insertExpense(tx, input);
    const after = expenseDto(row, {
      allocationEndsOn: input.allocationEndsOn,
      monthlyStatementReceivedOn: input.monthlyStatementReceivedOn ?? null,
    });
    await audit(tx, {
      employeeId: actor.id,
      action: "RECORD_CREATED",
      entityType: EXPENSE_AUDIT_ENTITY,
      entityKey: { id: row.id },
      details: { after },
    });
    return after;
  });
}

export function updateExpense(
  token: string,
  id: number,
  { revision, reason, ...changes }: ExpensePatch,
) {
  return expenseWrite(async (tx) => {
    const actor = await authorize(tx, token, EXPENSES_MANAGE_PERMISSION);
    const before = await requireExpense(tx, id);
    if (before.voidedAt || before.revision !== revision)
      throw new ApiError(409, "EXPENSE_STATE_CONFLICT");
    const {
      category,
      amount,
      allocationEndsOn,
      monthlyStatementReceivedOn,
      documentNumber,
      allocationBasis,
      description,
      sourceCode,
    } = before;
    const input = createExpenseSchema.parse({
      category,
      amount,
      allocationEndsOn,
      monthlyStatementReceivedOn,
      documentNumber,
      allocationBasis,
      description,
      sourceCode,
      ...changes,
    });
    if (sourceCode && input.sourceCode !== sourceCode)
      throw new ApiError(409, "EXPENSE_SOURCE_IMMUTABLE");
    const row = await correctExpense(tx, id, revision, input);
    const after = expenseDto(row, {
      allocationEndsOn: input.allocationEndsOn,
      monthlyStatementReceivedOn: input.monthlyStatementReceivedOn ?? null,
    });
    await audit(tx, {
      employeeId: actor.id,
      action: "RECORD_UPDATED",
      entityType: EXPENSE_AUDIT_ENTITY,
      entityKey: { id },
      details: { reason, before, after },
    });
    return after;
  });
}

export function cancelExpense(
  token: string,
  id: number,
  { revision, reason }: ExpenseCancellation,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, EXPENSES_MANAGE_PERMISSION);
    const before = await requireExpense(tx, id);
    if (before.voidedAt || before.revision !== revision)
      throw new ApiError(409, "EXPENSE_STATE_CONFLICT");
    const row = await voidExpense(tx, id, revision);
    const after = expenseDto(row, before);
    await audit(tx, {
      employeeId: actor.id,
      action: "RECORD_DELETED",
      entityType: EXPENSE_AUDIT_ENTITY,
      entityKey: { id },
      details: { reason, before, after },
    });
    return after;
  });
}
