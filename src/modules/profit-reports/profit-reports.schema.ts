import { z } from "zod";
import { paginationQuery, validPageOffset } from "../../common/pagination.ts";
import { calendarDate } from "../../common/schemas/calendar-date.schema.ts";
import { orderedDates } from "../../common/utils/calendar-date.ts";
import {
  DataCompleteness,
  ProfitReportStatus,
  ReportLineStatus,
} from "../../generated/prisma/enums.ts";
import {
  MAX_REPORT_NOTES,
  REVENUE_CODES,
  REPORT_EXPENSE_CODES,
  REPORT_LINE_CODES,
  SHA256_HEX_PATTERN,
} from "./constants/profit-reports.constants.ts";

const period = z.strictObject({ fromDate: calendarDate, toDate: calendarDate });
const note = z.string().trim().min(1).max(MAX_REPORT_NOTES);
const expenseCode = z.enum(REPORT_EXPENSE_CODES);
const revenueCode = z.enum(REVENUE_CODES);
const reportStatus = z.enum(ProfitReportStatus);
const digest = z.string().regex(SHA256_HEX_PATTERN);
const confirmation = z.strictObject({ code: expenseCode, digest, note });

export const reportPeriodQuery = period.refine(orderedDates, {
  path: ["toDate"],
});
export const createReportSchema = period
  .extend({
    notes: note.optional(),
    expenseConfirmations: z
      .array(confirmation)
      .max(REPORT_EXPENSE_CODES.length)
      .default([]),
    revenueConfirmations: z
      .array(confirmation.extend({ code: revenueCode }))
      .max(REVENUE_CODES.length)
      .default([]),
  })
  .refine(orderedDates, { path: ["toDate"] })
  .refine(
    ({ expenseConfirmations }) =>
      new Set(expenseConfirmations.map(({ code }) => code)).size ===
      expenseConfirmations.length,
    {
      path: ["expenseConfirmations"],
      message: "Confirm each category at most once.",
    },
  )
  .refine(
    ({ revenueConfirmations }) =>
      new Set(revenueConfirmations.map(({ code }) => code)).size ===
      revenueConfirmations.length,
    {
      path: ["revenueConfirmations"],
      message: "Confirm each revenue line at most once.",
    },
  );

export const reportListParameters = {
  fromDate: calendarDate.optional(),
  toDate: calendarDate.optional(),
  status: reportStatus.optional(),
};
export const reportListQuery = z
  .strictObject({ ...paginationQuery.shape, ...reportListParameters })
  .refine(validPageOffset, { path: ["page"] })
  .refine(orderedDates, { path: ["toDate"] });

export const expenseSummaryOutput = period.extend({
  categories: z.array(
    z.strictObject({
      code: expenseCode,
      recordedAmount: z.int(),
      entryCount: z.int(),
      digest,
      canConfirm: z.boolean(),
    }),
  ),
});

const instant = z.iso.datetime();
const money = z.int().nullable();
export const revenueSummaryOutput = period.extend({
  lines: z.array(z.strictObject({
    code: revenueCode,
    recordedAmount: money,
    entryCount: z.int().nonnegative(),
    digest,
    canConfirm: z.boolean(),
    issues: z.array(z.string()),
  })),
});
export const reportSummaryOutput = period.extend({
  id: z.int(),
  version: z.int(),
  currency: z.literal("VND"),
  status: reportStatus,
  dataCompleteness: z.enum(DataCompleteness),
  createdAt: instant,
  checkedAt: instant.nullable(),
  reviewerId: z.int().nullable(),
  notes: z.string().nullable(),
});
const expenseEvidenceOutput = z.strictObject({
  id: z.int(),
  revision: z.int(),
  sourceCode: z.string().nullable(),
  amount: z.int(),
  occurredOn: calendarDate,
  allocationEndsOn: calendarDate.nullable(),
  monthlyStatementReceivedOn: calendarDate.nullable(),
  documentNumber: z.string().nullable(),
  allocationBasis: z.string().nullable(),
  description: z.string(),
});
export const expenseLineEvidenceSchema = z.strictObject({
  expenseDigest: digest,
  confirmedById: z.int().nullable(),
  entries: z.array(expenseEvidenceOutput),
});
const revenueLineEvidenceSchema = z.strictObject({
  entries: z.array(z.strictObject({
    sourceId: z.string(),
    amount: z.int().nonnegative(),
    occurredOn: calendarDate,
    occurredAt: instant.optional(),
    reference: z.string().optional(),
  })),
  revenueDigest: digest.optional(),
  confirmedById: z.int().positive().nullable().optional(),
});
export const reportSnapshotAudit = z.object({
  expenseEvidence: z
    .array(
      z.strictObject({
        code: expenseCode,
        evidence: expenseLineEvidenceSchema,
      }),
    )
    .length(REPORT_EXPENSE_CODES.length),
  revenueEvidence: z
    .array(
      z.strictObject({
        code: revenueCode,
        ...revenueLineEvidenceSchema.shape,
      }),
    )
    .length(REVENUE_CODES.length)
    .optional(),
});
export const reportOutput = reportSummaryOutput.extend({
  createdById: z.int().nullable(),
  lines: z.array(
    z.strictObject({
      code: z.enum(REPORT_LINE_CODES),
      amount: money,
      dataStatus: z.enum(ReportLineStatus),
      notes: z.string().nullable(),
      expenseEvidence: expenseLineEvidenceSchema.nullable(),
      revenueEvidence: revenueLineEvidenceSchema.nullable().optional(),
    }),
  ),
  totals: z.strictObject({
    E: money,
    G: money,
    H: money,
    I: money,
    J: z.number().nullable(),
    outcome: z.enum(["PROFIT", "LOSS", "BREAK_EVEN"]).nullable(),
  }),
  scope: z.string(),
});

export type ReportPeriod = z.infer<typeof reportPeriodQuery>;
export type CreateReport = z.infer<typeof createReportSchema>;
export type ReportList = z.infer<typeof reportListQuery>;
export type ExpenseLineEvidence = z.infer<typeof expenseLineEvidenceSchema>;
export type RevenueLineEvidence = z.infer<typeof revenueLineEvidenceSchema>;
export type ReportSnapshotEvidence = z.infer<typeof reportSnapshotAudit>;
export type ProfitReportDto = z.infer<typeof reportOutput>;
