import { ApiError } from '../../common/api-error.ts';
import { transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import type { ServiceAreaListQuery } from './service-areas.schema.ts';
import {
  findServiceArea,
  findServiceAreaPage,
  serviceAreaDto,
} from './service-areas.repository.ts';

/**
 * Authenticated-only directory read: any active staff member may list areas, and
 * the session idle timestamp is not refreshed because no permission is required.
 */
export function listServiceAreas(token: string, query: ServiceAreaListQuery) {
  return transaction(async (tx) => {
    await authorize(tx, token);
    return findServiceAreaPage(tx, query);
  });
}

export function serviceAreaDetail(token: string, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token);
    const row = await findServiceArea(tx, id);
    if (!row) throw new ApiError(404, 'AREA_NOT_FOUND');
    return serviceAreaDto(row);
  });
}
