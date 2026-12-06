import { z } from 'zod';
import { paginationQuery, paginatedResponse } from '../../common/pagination.ts';
import { instant } from '../../common/schemas/instant.schema.ts';
import { PaymentMethod } from '../../generated/prisma/enums.ts';

export const reportSources = ['ORDER_ITEMS', 'EVENT_SURCHARGE', 'ROOM_RENTAL'] as const;
export const reportMaxRows = 10_000;
const maxPeriodMs = 366 * 24 * 60 * 60 * 1_000;
const queryId = z.string().regex(/^[1-9]\d{0,9}$/).refine((id) => Number(id) <= 2_147_483_647);

export const collectionFilters = {
  from: instant,
  to: instant,
  groupBy: z.enum(['day', 'month', 'year']).default('day'),
  method: z.enum(PaymentMethod).optional(),
  source: z.enum(reportSources).optional(),
  eventId: queryId.optional(),
  shiftId: queryId.optional(),
  orderId: queryId.optional(),
};

function validPeriod({ from, to }: { from: string; to: string }) {
  const duration = Date.parse(to) - Date.parse(from);
  return duration > 0 && duration <= maxPeriodMs;
}

export const collectionReportQuery = paginationQuery.safeExtend(collectionFilters).strict()
  .refine(validPeriod, { path: ['to'], message: 'Use a positive period of at most 366 days.' });
export const collectionExportQuery = z.strictObject(collectionFilters)
  .refine(validPeriod, { path: ['to'], message: 'Use a positive period of at most 366 days.' });

const vnd = z.string().regex(/^-?\d+$/);
const count = z.int().nonnegative();
const moneyTotals = z.strictObject({ collected: vnd, refunded: vnd, net: vnd });
const totals = moneyTotals.extend({
  orderCount: count,
  fullyCollectedOrderCount: count,
  partiallyCollectedOrderCount: count,
  unclassifiedOrderCount: count,
  averagePayment: z.string().regex(/^\d+\.\d{2}$/),
  sources: z.array(moneyTotals.extend({ source: z.enum(reportSources) })),
});

export const collectionRowOutput = z.strictObject({
  kind: z.enum(['COLLECTION', 'REFUND']),
  id: z.int(),
  transactionId: z.int(),
  orderId: z.int(),
  occurredAt: z.iso.datetime(),
  source: z.enum(reportSources),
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
