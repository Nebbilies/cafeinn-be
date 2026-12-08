import type { Prisma } from '../../generated/prisma/client.ts';
import type { Transaction } from '../../database/transaction.ts';
import { pageOffset, pageResult } from '../../common/pagination.ts';
import { escapeLike } from '../../common/utils/escape-like.ts';
import type { AreaSort } from './service-areas.constants.ts';
import type { ServiceAreaListQuery } from './service-areas.schema.ts';

export const serviceAreaFields = {
  id: true,
  name: true,
  kind: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  _count: {
    select: {
      diningTables: { where: { deletedAt: null } },
    },
  },
} as const;

export type SelectedServiceArea = Prisma.ServiceAreaGetPayload<{
  select: typeof serviceAreaFields;
}>;

/** Maps a persisted service area and its live table count to the directory DTO. */
export function serviceAreaDto({ _count, ...fields }: SelectedServiceArea) {
  return { ...fields, tableCount: _count.diningTables };
}

export function buildServiceAreaWhere(
  query: Pick<ServiceAreaListQuery, 'search' | 'kind' | 'status'>,
): Prisma.ServiceAreaWhereInput {
  const where: Prisma.ServiceAreaWhereInput = {
    deletedAt: null,
    kind: query.kind,
    status: query.status,
  };
  if (query.search) where.name = { contains: escapeLike(query.search) };
  return where;
}

/** Allowlisted sort with a unique ID tie-breaker for stable pages. */
export function serviceAreaOrderBy(
  sort: AreaSort,
): Prisma.ServiceAreaOrderByWithRelationInput[] {
  if (sort === 'id.asc') return [{ id: 'asc' }];
  return [{ name: sort === 'name.asc' ? 'asc' : 'desc' }, { id: 'asc' }];
}

export function findServiceArea(tx: Transaction, id: number) {
  return tx.serviceArea.findFirst({
    where: { id, deletedAt: null },
    select: serviceAreaFields,
  });
}

export async function findServiceAreaPage(
  tx: Transaction,
  query: ServiceAreaListQuery,
) {
  const where = buildServiceAreaWhere(query);
  const totalItems = await tx.serviceArea.count({ where });
  const skip = pageOffset(query);
  const rows =
    skip < totalItems
      ? await tx.serviceArea.findMany({
          where,
          select: serviceAreaFields,
          orderBy: serviceAreaOrderBy(query.sort),
          skip,
          take: query.pageSize,
        })
      : [];
  return pageResult(rows.map(serviceAreaDto), query, totalItems);
}
