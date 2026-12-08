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

export const areaListParameters = {
  search: z.string().trim().max(100).optional(),
  kind: z.enum(AREA_KINDS).optional(),
  status: z.enum(AREA_STATUSES).optional(),
  sort: z.enum(AREA_SORTS).default(DEFAULT_AREA_SORT),
};

export const listServiceAreasQuery = paginationQuery
  .safeExtend(areaListParameters)
  .strict();

export type ServiceAreaListQuery = z.infer<typeof listServiceAreasQuery>;
