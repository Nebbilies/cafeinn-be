import { Prisma } from '../../generated/prisma/client.ts';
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

/** Checks uniqueness across both live and soft-deleted rows. */
export function findServiceAreaByName(tx: Transaction, name: string) {
  return tx.serviceArea.findUnique({
    where: { name },
    select: { id: true },
  });
}

export function createServiceAreaRecord(
  tx: Transaction,
  data: Prisma.ServiceAreaCreateInput,
) {
  return tx.serviceArea.create({
    data,
    select: serviceAreaFields,
  });
}

/**
 * Lock live dining tables in the area in ascending ID order.
 * Call only after holding the employee lock and the service-area lock.
 */
export async function lockLiveAreaTables(tx: Transaction, areaId: number) {
  // One ordered statement locks every live table in the area, same rows as the filter.
  await tx.$queryRaw`SELECT id FROM dining_tables WHERE area_id = ${areaId} AND deleted_at IS NULL ORDER BY id FOR UPDATE`;
}

export function countOccupiedLiveAreaTables(tx: Transaction, areaId: number) {
  return tx.diningTable.count({
    where: { areaId, deletedAt: null, occupancy: 'OCCUPIED' },
  });
}

export function countLiveAreaTables(tx: Transaction, areaId: number) {
  return tx.diningTable.count({
    where: { areaId, deletedAt: null },
  });
}

export function countAreaPrograms(tx: Transaction, areaId: number) {
  return tx.program.count({ where: { areaId } });
}

export function countActiveAreaPrograms(
  tx: Transaction,
  areaId: number,
  now: Date,
) {
  return tx.program.count({
    where: {
      areaId,
      status: { not: 'CANCELLED' },
      endsAt: { gt: now },
    },
  });
}

export async function hasAreaBookings(tx: Transaction, areaId: number) {
  const booking = await tx.eventBooking.findFirst({
    where: { specialEvent: { program: { areaId } } },
    select: { id: true },
  });
  return booking !== null;
}

export function updateServiceAreaRecord(
  tx: Transaction,
  id: number,
  data: Prisma.ServiceAreaUpdateInput,
) {
  return tx.serviceArea.update({
    where: { id },
    data,
    select: serviceAreaFields,
  });
}

export function softDeleteServiceAreaRecord(
  tx: Transaction,
  id: number,
  deletedAt: Date,
) {
  return tx.serviceArea.update({
    where: { id },
    data: { status: 'INACTIVE', deletedAt },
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
