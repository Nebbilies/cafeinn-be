import type { Prisma } from '../../generated/prisma/client.ts';
import type { Transaction } from '../../database/transaction.ts';
import { pageOffset, pageResult } from '../../common/pagination.ts';
import { escapeLike } from '../../common/utils/escape-like.ts';
import type { DiningTableSort } from './dining-tables.constants.ts';
import type { DiningTableListQuery } from './dining-tables.schema.ts';

export const diningTableFields = {
  id: true,
  areaId: true,
  code: true,
  seats: true,
  status: true,
  occupancy: true,
  createdAt: true,
  updatedAt: true,
  area: { select: { name: true, status: true } },
} as const;

export type SelectedDiningTable = Prisma.DiningTableGetPayload<{
  select: typeof diningTableFields;
}>;

export const diningTableContextFields = {
  id: true,
  areaId: true,
  code: true,
  seats: true,
  status: true,
  occupancy: true,
  deletedAt: true,
  area: {
    select: {
      id: true,
      name: true,
      kind: true,
      status: true,
      deletedAt: true,
    },
  },
} as const;

export type DiningTableContext = Prisma.DiningTableGetPayload<{
  select: typeof diningTableContextFields;
}>;

/**
 * Flat directory DTO: the area identity is projected to `areaName` and `areaStatus`
 * scalars. It never contains a nested area object, order summary, coordinate, or layout field.
 */
export function diningTableDto(table: SelectedDiningTable) {
  return {
    id: table.id,
    areaId: table.areaId,
    areaName: table.area.name,
    areaStatus: table.area.status,
    code: table.code,
    seats: table.seats,
    status: table.status,
    occupancy: table.occupancy,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
  };
}

type DiningTableFilters = Partial<
  Pick<DiningTableListQuery, 'search' | 'areaId' | 'status' | 'occupancy'>
>;

export function buildDiningTableWhere(
  query: DiningTableFilters,
): Prisma.DiningTableWhereInput {
  const where: Prisma.DiningTableWhereInput = {
    deletedAt: null,
    areaId: query.areaId,
    status: query.status,
    occupancy: query.occupancy,
  };
  if (query.search) where.code = { contains: escapeLike(query.search) };
  return where;
}

/** Allowlisted sort with a unique ID tie-breaker for stable pages. */
export function diningTableOrderBy(
  sort: DiningTableSort,
): Prisma.DiningTableOrderByWithRelationInput[] {
  if (sort === 'id.asc') return [{ id: 'asc' }];
  if (sort === 'code.asc') return [{ code: 'asc' }, { id: 'asc' }];
  if (sort === 'code.desc') return [{ code: 'desc' }, { id: 'asc' }];
  if (sort === 'seats.asc') return [{ seats: 'asc' }, { id: 'asc' }];
  return [{ seats: 'desc' }, { id: 'asc' }];
}

/** Reads treat a soft-deleted table as absent. */
export function findDiningTable(tx: Transaction, id: number) {
  return tx.diningTable.findFirst({
    where: { id, deletedAt: null },
    select: diningTableFields,
  });
}

export function findDiningTableAreaSnapshot(tx: Transaction, id: number) {
  return tx.diningTable.findFirst({
    where: { id, deletedAt: null },
    select: { areaId: true },
  });
}

export function findDiningTableContext(tx: Transaction, id: number) {
  return tx.diningTable.findFirst({
    where: { id, deletedAt: null },
    select: diningTableContextFields,
  });
}

/** Checks uniqueness across both live and soft-deleted rows. */
export function findDiningTableByCode(tx: Transaction, code: string) {
  return tx.diningTable.findUnique({
    where: { code },
    select: { id: true },
  });
}

export async function lockDiningTable(tx: Transaction, id: number) {
  await tx.$queryRaw`SELECT id FROM dining_tables WHERE id = ${id} FOR UPDATE`;
}

export function countOpenTableOrders(tx: Transaction, diningTableId: number) {
  return tx.order.count({
    where: { diningTableId, status: 'OPEN' },
  });
}

export async function hasUnservedTableOrderItems(
  tx: Transaction,
  diningTableId: number,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ found: number | bigint }>>`
    SELECT 1 AS found
    FROM order_items oi
    INNER JOIN orders o ON o.id = oi.order_id
    WHERE o.dining_table_id = ${diningTableId}
      AND o.status <> 'CANCELLED'
      AND (oi.prepared_quantity + oi.cancelled_quantity) < oi.quantity
    LIMIT 1
  `;
  return rows.length > 0;
}

export function createDiningTableRecord(
  tx: Transaction,
  data: Prisma.DiningTableUncheckedCreateInput,
) {
  return tx.diningTable.create({
    data,
    select: diningTableFields,
  });
}

export function updateDiningTableRecord(
  tx: Transaction,
  id: number,
  data: Prisma.DiningTableUncheckedUpdateInput,
) {
  return tx.diningTable.update({
    where: { id },
    data,
    select: diningTableFields,
  });
}

export function markDiningTableOccupied(tx: Transaction, id: number) {
  return tx.diningTable.update({
    where: { id },
    data: { occupancy: 'OCCUPIED' },
    select: { id: true, occupancy: true },
  });
}

export function markDiningTableVacant(tx: Transaction, id: number) {
  return tx.diningTable.update({
    where: { id },
    data: { occupancy: 'VACANT' },
    select: { id: true, occupancy: true },
  });
}

export function softDeleteDiningTableRecord(
  tx: Transaction,
  id: number,
  deletedAt: Date,
) {
  return tx.diningTable.update({
    where: { id },
    data: { status: 'INACTIVE', deletedAt },
  });
}

export async function findDiningTablePage(
  tx: Transaction,
  query: DiningTableListQuery,
) {
  const where = buildDiningTableWhere(query);
  const totalItems = await tx.diningTable.count({ where });
  const skip = pageOffset(query);
  const rows =
    skip < totalItems
      ? await tx.diningTable.findMany({
          where,
          select: diningTableFields,
          orderBy: diningTableOrderBy(query.sort),
          skip,
          take: query.pageSize,
        })
      : [];
  return pageResult(rows.map(diningTableDto), query, totalItems);
}
