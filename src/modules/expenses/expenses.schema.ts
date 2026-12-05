import { z } from "zod";
import { MAX_UNSIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import { paginationQuery, validPageOffset } from "../../common/pagination.ts";
import {
  calendarDate,
  orderedDates,
} from "../../common/schemas/calendar-date.schema.ts";
import { monthEnd } from "../../common/utils/calendar-date.ts";
import {
  EXPENSE_CATEGORIES,
  EXPENSE_SORTS,
  MAX_DOCUMENT_NUMBER_LENGTH,
  MAX_EXPENSE_TEXT_LENGTH,
  MAX_SOURCE_CODE_LENGTH,
  SOURCE_CODE_PATTERN,
} from "./constants/expenses.constants.ts";

const category = z.enum(EXPENSE_CATEGORIES);
const text = z.string().trim().min(1).max(MAX_EXPENSE_TEXT_LENGTH);
const dateOrNull = calendarDate.nullable();
const revision = z.int().min(1).max(MAX_UNSIGNED_INT);

const expenseInput = z.strictObject({
  sourceCode: z
    .string()
    .trim()
    .max(MAX_SOURCE_CODE_LENGTH)
    .regex(SOURCE_CODE_PATTERN)
    .toUpperCase(),
  category,
  amount: z.int().min(1).max(MAX_UNSIGNED_INT),
  allocationEndsOn: calendarDate,
  monthlyStatementReceivedOn: dateOrNull.optional(),
  documentNumber: z
    .string()
    .trim()
    .min(1)
    .max(MAX_DOCUMENT_NUMBER_LENGTH)
    .nullable()
    .optional(),
  allocationBasis: text.nullable().optional(),
  description: text,
});

export const createExpenseSchema = expenseInput.superRefine(
  (expense, context) => {
    if (
      expense.monthlyStatementReceivedOn &&
      calendarDate.safeParse(expense.allocationEndsOn).success &&
      monthEnd(expense.allocationEndsOn) !== expense.allocationEndsOn
    ) {
      context.addIssue({
        code: "custom",
        path: ["allocationEndsOn"],
        message: "Monthly statements require a month-end allocation date.",
      });
    }
    if (
      (expense.category === "F" || expense.monthlyStatementReceivedOn) &&
      !expense.allocationBasis
    ) {
      context.addIssue({
        code: "custom",
        path: ["allocationBasis"],
        message:
          "Provide the allocation basis for COGS or a monthly statement.",
      });
    }
  },
);

export const patchExpenseSchema = expenseInput
  .partial()
  .extend({ revision, reason: text })
  .refine(
    ({ revision: _revision, reason: _reason, ...changes }) =>
      Object.keys(changes).length > 0,
    "Provide at least one change.",
  );
export const cancelExpenseSchema = z.strictObject({ revision, reason: text });

export const expenseListParameters = {
  fromDate: calendarDate.optional(),
  toDate: calendarDate.optional(),
  category: category.optional(),
  status: z.enum(["active", "voided", "all"]).default("active"),
  sort: z.enum(EXPENSE_SORTS).default("occurredOn.desc"),
};

export const expenseListQuery = z
  .strictObject({ ...paginationQuery.shape, ...expenseListParameters })
  .refine(validPageOffset, { path: ["page"] })
  .refine(orderedDates, { path: ["toDate"] });

export const expenseOutput = z.strictObject({
  id: z.int(),
  category,
  amount: z.int().nonnegative(),
  occurredOn: calendarDate,
  allocationEndsOn: dateOrNull,
  monthlyStatementReceivedOn: dateOrNull,
  sourceCode: z.string().nullable(),
  documentNumber: z.string().nullable(),
  allocationBasis: z.string().nullable(),
  description: z.string(),
  revision,
  voidedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const expenseAuditDetails = z.object({
  after: z.object(
    expenseOutput.pick({
      id: true,
      revision: true,
      allocationEndsOn: true,
      monthlyStatementReceivedOn: true,
    }).shape,
  ),
});

export type ExpenseInput = z.infer<typeof createExpenseSchema>;
export type ExpensePatch = z.infer<typeof patchExpenseSchema>;
export type ExpenseCancellation = z.infer<typeof cancelExpenseSchema>;
export type ExpenseListQuery = z.infer<typeof expenseListQuery>;
export type ExpenseDto = z.infer<typeof expenseOutput>;
export type ExpenseAuditDates = Pick<
  ExpenseDto,
  "allocationEndsOn" | "monthlyStatementReceivedOn"
>;
