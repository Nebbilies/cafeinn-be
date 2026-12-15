import { pageOffset, pageResult } from '../../common/pagination.ts';
import { escapeLike } from '../../common/utils/escape-like.ts';
import type { Transaction } from '../../database/transaction.ts';
import { Prisma } from '../../generated/prisma/client.ts';
import type { z } from 'zod';
import { imageUrl } from '../images/images.public.ts';
import { maxMenuId, statusAuditDetails, type listCategoriesQuery, type listItemsQuery, type listStatusHistoryQuery, type publicMenuQuery } from './menu.schema.ts';

export const menuCategoryFields = {
  id: true,
  name: true,
  description: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { menuItems: { where: { deletedAt: null } } } },
} satisfies Prisma.MenuCategorySelect;

const categoryOptionFields = { id: true, name: true } as const;

export const menuItemFields = {
  id: true,
  name: true,
  description: true,
  categoryId: true,
  category: { select: categoryOptionFields },
  unitPrice: true,
  status: true,
  imageId: true,
  image: { select: { url: true } },
  createdAt: true,
  updatedAt: true,
  _count: { select: { orderItems: true } },
} satisfies Prisma.MenuItemSelect;

type CategoryRow = Prisma.MenuCategoryGetPayload<{ select: typeof menuCategoryFields }>;
type ItemRow = Prisma.MenuItemGetPayload<{ select: typeof menuItemFields }>;

function displayCode(id: number) {
  return String(id).padStart(4, '0');
}

export function menuCategoryDto({ _count, ...fields }: CategoryRow) {
  return { ...fields, code: displayCode(fields.id), itemCount: _count.menuItems };
}

export function menuItemDto({ _count, image, imageId: _imageId, ...fields }: ItemRow) {
  return { ...fields, code: displayCode(fields.id), imageUrl: image ? imageUrl(image.url, 'menu') : null, hasOrderHistory: _count.orderItems > 0 };
}

function searchByNameOrCode(search: string | undefined) {
  if (!search) return {};
  const id = /^\d+$/.test(search) ? Number(search) : 0;
  const name = { name: { contains: escapeLike(search) } };
  return id >= 1 && id <= maxMenuId && displayCode(id) === search ? { OR: [name, { id }] } : name;
}

function listOrder(sort: z.infer<typeof listItemsQuery>['sort']): { id?: 'asc'; name?: 'asc' | 'desc' }[] {
  const tieBreaker = { id: 'asc' } as const;
  return sort === 'id.asc' ? [tieBreaker] : [{ name: sort === 'name.desc' ? 'desc' : 'asc' }, tieBreaker];
}

export async function findMenuCategories(tx: Transaction, query: z.infer<typeof listCategoriesQuery>) {
  const liveItems = { deletedAt: null };
  const where = {
    deletedAt: null,
    ...searchByNameOrCode(query.search),
    menuItems: query.hasItems === undefined ? undefined : query.hasItems === 'true' ? { some: liveItems } : { none: liveItems },
  } satisfies Prisma.MenuCategoryWhereInput;
  const total = await tx.menuCategory.count({ where });
  const rows = await tx.menuCategory.findMany({ where, select: menuCategoryFields, orderBy: listOrder(query.sort), skip: pageOffset(query), take: query.pageSize });
  return pageResult(rows.map(menuCategoryDto), query, total);
}

export function findCategoryOptions(tx: Transaction) {
  return tx.menuCategory.findMany({ where: { deletedAt: null }, select: categoryOptionFields, orderBy: listOrder('name.asc') });
}

const liveItems = { deletedAt: null, category: { deletedAt: null } } satisfies Prisma.MenuItemWhereInput;
const visibleStatuses = ['AVAILABLE', 'OUT_OF_STOCK'] as const;

export function findPublicMenuCategories(tx: Transaction) {
  return tx.menuCategory.findMany({
    where: { deletedAt: null, menuItems: { some: { deletedAt: null, status: { in: [...visibleStatuses] } } } },
    select: categoryOptionFields, orderBy: listOrder('name.asc'),
  });
}

export async function findPublicMenuItems(tx: Transaction, query: z.infer<typeof publicMenuQuery>) {
  const where = {
    ...liveItems, status: { in: [...visibleStatuses] }, categoryId: query.categoryId,
    ...(query.search && { name: { contains: escapeLike(query.search) } }),
  } satisfies Prisma.MenuItemWhereInput;
  const total = await tx.menuItem.count({ where });
  const rows = await tx.menuItem.findMany({
    where, select: { id: true, name: true, category: { select: categoryOptionFields }, unitPrice: true, status: true, image: { select: { url: true } } },
    orderBy: listOrder('name.asc'), skip: pageOffset(query), take: query.pageSize,
  });
  const itemUpdate = await tx.menuItem.aggregate({ _max: { updatedAt: true } });
  const categoryUpdate = await tx.menuCategory.aggregate({ _max: { updatedAt: true } });
  const updated = Math.max(itemUpdate._max.updatedAt?.getTime() ?? 0, categoryUpdate._max.updatedAt?.getTime() ?? 0);
  return {
    ...pageResult(rows.map(({ image, ...row }) => ({ ...row, code: displayCode(row.id), imageUrl: image ? imageUrl(image.url, 'menu') : null })), query, total),
    catalogUpdatedAt: updated ? new Date(updated) : null,
  };
}

export async function findMenuItems(tx: Transaction, query: z.infer<typeof listItemsQuery>) {
  const where = { ...liveItems, ...searchByNameOrCode(query.search), categoryId: query.categoryId, status: query.status };
  const total = await tx.menuItem.count({ where });
  const rows = await tx.menuItem.findMany({ where, select: menuItemFields, orderBy: listOrder(query.sort), skip: pageOffset(query), take: query.pageSize });
  return pageResult(rows.map(menuItemDto), query, total);
}

export function findMenuCategory(tx: Transaction, id: number) {
  return tx.menuCategory.findFirst({ where: { id, deletedAt: null }, select: menuCategoryFields });
}

export function findMenuItem(tx: Transaction, id: number) {
  return tx.menuItem.findFirst({ where: { id, ...liveItems }, select: menuItemFields });
}

export async function lockMenuCategories(tx: Transaction, ids: readonly number[]) {
  for (const id of [...new Set(ids)].sort((left, right) => left - right)) {
    await tx.$queryRaw`SELECT id FROM menu_categories WHERE id = ${id} FOR UPDATE`;
  }
}

export async function lockMenuItems(tx: Transaction, ids: readonly number[]) {
  for (const id of ids) {
    await tx.$queryRaw`SELECT id FROM menu_items WHERE id = ${id} FOR UPDATE`;
  }
}

export function findSaleablePrices(tx: Transaction, ids: readonly number[]) {
  return tx.menuItem.findMany({
    where: { ...liveItems, id: { in: [...ids] }, status: 'AVAILABLE' },
    select: { id: true, unitPrice: true },
    orderBy: { id: 'asc' },
  });
}

export async function findStatusHistory(tx: Transaction, menuItemId: number, query: z.infer<typeof listStatusHistoryQuery>) {
  // MySQL supports a single JSON path per filter; the action and entity type restrict the same index range.
  const where = {
    entityType: 'menu_item',
    action: 'RECORD_UPDATED',
    entityKey: { path: '$.id', equals: menuItemId },
    details: { path: '$.field', equals: 'status' },
  } satisfies Prisma.AuditLogWhereInput;
  const total = await tx.auditLog.count({ where });
  const rows = await tx.auditLog.findMany({
    where,
    skip: pageOffset(query),
    take: query.pageSize,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, createdAt: true, employeeId: true, employee: { select: { fullName: true } }, details: true },
  });
  return pageResult(rows.map(({ id, createdAt, employeeId, employee, details }) => {
    const { before, after } = statusAuditDetails.parse(details);
    return { id: String(id), createdAt, employeeId, employeeName: employee?.fullName ?? null, before: before.status, after: after.status };
  }), query, total);
}
