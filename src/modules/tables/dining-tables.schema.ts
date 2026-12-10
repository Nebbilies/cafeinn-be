import { z } from 'zod';
import { paginationQuery } from '../../common/pagination.ts';
import { positiveIntId } from '../../common/schemas/positive-int-id.schema.ts';
import {
  DEFAULT_TABLE_SORT,
  MAX_TABLE_CODE_LENGTH,
  MAX_TABLE_SEATS,
  MIN_TABLE_SEATS,
  TABLE_OCCUPANCIES,
  TABLE_SORTS,
  TABLE_STATUSES,
} from './dining-tables.constants.ts';
import { MAX_AREA_ID } from './service-areas.constants.ts';

export {
  DEFAULT_TABLE_SORT,
  TABLE_OCCUPANCIES,
  TABLE_SORTS,
  TABLE_STATUSES,
};

export const diningTableId = positiveIntId.transform(Number);

const diningTableFieldsSchema = z.object({
  areaId: z.int().min(1).max(MAX_AREA_ID),
  code: z.string().trim().toUpperCase().min(1).max(MAX_TABLE_CODE_LENGTH),
  seats: z.int().min(MIN_TABLE_SEATS).max(MAX_TABLE_SEATS),
  status: z.enum(TABLE_STATUSES),
});

export const createDiningTable = diningTableFieldsSchema
  .extend({ status: diningTableFieldsSchema.shape.status.default('ACTIVE') })
  .strict();

export const patchDiningTable = diningTableFieldsSchema
  .partial()
  .strict()
  .refine((input) => Object.keys(input).length > 0);

export const diningTableListParameters = {
  search: z.string().trim().max(MAX_TABLE_CODE_LENGTH).optional(),
  areaId: positiveIntId.transform(Number).optional(),
  status: z.enum(TABLE_STATUSES).optional(),
  occupancy: z.enum(TABLE_OCCUPANCIES).optional(),
  sort: z.enum(TABLE_SORTS).default(DEFAULT_TABLE_SORT),
};

export const listDiningTablesQuery = paginationQuery
  .safeExtend(diningTableListParameters)
  .strict();

export type CreateDiningTableInput = z.infer<typeof createDiningTable>;
export type PatchDiningTableInput = z.infer<typeof patchDiningTable>;
export type DiningTableListQuery = z.infer<typeof listDiningTablesQuery>;
