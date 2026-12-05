import { ExpenseCategory } from "../../../generated/prisma/enums.ts";

export const EXPENSE_CATEGORIES = Object.values(ExpenseCategory);
export const SOURCE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export const MAX_SOURCE_CODE_LENGTH = 100;
export const MAX_DOCUMENT_NUMBER_LENGTH = 50;
export const MAX_EXPENSE_TEXT_LENGTH = 255;
export const EXPENSE_SORTS = ["occurredOn.desc", "occurredOn.asc"] as const;
export const EXPENSE_AUDIT_ENTITY = "ExpenseEntry";
export const EXPENSE_AUDIT_ACTIONS = [
  "RECORD_CREATED",
  "RECORD_UPDATED",
  "RECORD_DELETED",
] as const;
