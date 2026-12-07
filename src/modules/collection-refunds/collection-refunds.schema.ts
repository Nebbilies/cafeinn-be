import { z } from 'zod';
import { paginationQuery, paginatedResponse } from '../../common/pagination.ts';
import { instant } from '../../common/schemas/instant.schema.ts';
import { positiveIntId } from '../../common/schemas/positive-int-id.schema.ts';
import { PaymentMethod } from '../../generated/prisma/enums.ts';
import {
  DEFAULT_REPORT_GROUPING,
  MAX_REPORT_DAYS,
  MAX_REPORT_PERIOD_MS,
  REPORT_GROUPINGS,
  REPORT_SOURCES,
} from './constants/collection-refunds.constants.ts';

export const collectionFilters = {
  from: instant,
  to: instant,
  groupBy: z.enum(REPORT_GROUPINGS).default(DEFAULT_REPORT_GROUPING),
  method: z.enum(PaymentMethod).optional(),
  source: z.enum(REPORT_SOURCES).optional(),
  eventId: positiveIntId.optional(),
  shiftId: positiveIntId.optional(),
  orderId: positiveIntId.optional(),
};

function validPeriod({ from, to }: { from: string; to: string }) {
  const duration = Date.parse(to) - Date.parse(from);
  return duration > 0 && duration <= MAX_REPORT_PERIOD_MS;
}

const periodError = { path: ['to'], message: `Use a positive period of at most ${MAX_REPORT_DAYS} days.` };
export const collectionReportQuery = paginationQuery.safeExtend(collectionFilters).strict()
  .refine(validPeriod, periodError);
export const collectionExportQuery = z.strictObject(collectionFilters)
  .refine(validPeriod, periodError);

const vnd = z.string().regex(/^-?\d+$/);
const count = z.int().nonnegative();
const moneyTotals = z.strictObject({ collected: vnd, refunded: vnd, net: vnd });
const totals = moneyTotals.extend({
  orderCount: count,
  fullyCollectedOrderCount: count,
  partiallyCollectedOrderCount: count,
  unclassifiedOrderCount: count,
  averagePayment: z.string().regex(/^\d+\.\d{2}$/),
  sources: z.array(moneyTotals.extend({ source: z.enum(REPORT_SOURCES) })),
});

export const collectionRowOutput = z.strictObject({
  kind: z.enum(['COLLECTION', 'REFUND']),
  id: z.int(),
  transactionId: z.int(),
  orderId: z.int(),
  occurredAt: z.iso.datetime(),
  source: z.enum(REPORT_SOURCES),
  method: z.enum(PaymentMethod),
  shiftId: z.int(),
  amount: vnd,
});

export const collectionReportOutput = paginatedResponse(collectionRowOutput).extend({
  currency: z.literal('VND'),
  timeZone: z.literal('Asia/Ho_Chi_Minh'),
  viewerId: z.int(),
  generatedAt: z.iso.datetime(),
  filters: z.strictObject(collectionFilters),
  dataStatus: z.enum(['COMPLETE', 'MISSING_DATA']),
  issues: z.array(z.enum(['MOVEMENT_EVIDENCE_MISSING', 'ORDER_SETTLEMENT_EVIDENCE_MISSING'])),
  summary: totals,
  buckets: z.array(totals.extend({ period: z.string() })),
  bestSellingItems: z.strictObject({
    status: z.enum(['COMPLETE', 'MISSING_DATA', 'FILTERED_OUT']),
    items: z.array(z.strictObject({
      menuItemId: z.int(), name: z.string(), quantity: z.int(), salesValue: vnd,
    })),
  }),
});

export type CollectionFilters = z.output<z.ZodObject<typeof collectionFilters>>;
export type CollectionQuery = z.output<typeof collectionReportQuery>;
