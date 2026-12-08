import { z } from 'zod';
import { paginationQuery } from '../../common/pagination.ts';
import { positiveIntId } from '../../common/schemas/positive-int-id.schema.ts';
import {
  AREA_KINDS,
  AREA_SORTS,
  AREA_STATUSES,
  DEFAULT_AREA_SORT,
} from './service-areas.constants.ts';

export { AREA_KINDS, AREA_SORTS, AREA_STATUSES, DEFAULT_AREA_SORT };

export const areaId = positiveIntId.transform(Number);

const serviceAreaFieldsSchema = z.object({
  name: z.string().trim().min(1).max(100),
  kind: z.enum(AREA_KINDS),
  status: z.enum(AREA_STATUSES),
});

export const createServiceArea = serviceAreaFieldsSchema
  .extend({ status: serviceAreaFieldsSchema.shape.status.default('ACTIVE') })
  .strict();

export const patchServiceArea = serviceAreaFieldsSchema
  .partial()
  .strict()
  .refine((input) => Object.keys(input).length > 0);

export const areaListParameters = {
  search: z.string().trim().max(100).optional(),
  kind: z.enum(AREA_KINDS).optional(),
  status: z.enum(AREA_STATUSES).optional(),
  sort: z.enum(AREA_SORTS).default(DEFAULT_AREA_SORT),
};

export const listServiceAreasQuery = paginationQuery
  .safeExtend(areaListParameters)
  .strict();

export type CreateServiceAreaInput = z.infer<typeof createServiceArea>;
export type PatchServiceAreaInput = z.infer<typeof patchServiceArea>;
export type ServiceAreaListQuery = z.infer<typeof listServiceAreasQuery>;
