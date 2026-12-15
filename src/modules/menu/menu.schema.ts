import { z } from 'zod';
import { paginationQuery } from '../../common/pagination.ts';

export const menuStatuses = ['AVAILABLE', 'OUT_OF_STOCK', 'DISCONTINUED'] as const;
export const maxMenuId = 2_147_483_647;
export const maxMenuPrice = 4_294_967_295;

const numericId = z.int().min(1).max(maxMenuId);
export const menuId = z.string().regex(/^\d+$/).transform(Number).pipe(numericId);

export const createCategory = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(255).transform((value) => value || null).nullable().optional(),
});
export const patchCategory = createCategory.partial().refine((value) => Object.keys(value).length > 0);

export const createItem = createCategory.extend({
  categoryId: numericId,
  unitPrice: z.int().min(0).max(maxMenuPrice),
});
export const patchItem = createItem.partial().refine((value) => Object.keys(value).length > 0);
export const patchItemStatus = z.strictObject({ status: z.enum(menuStatuses) });

const listQuery = paginationQuery.safeExtend({
  search: z.string().trim().max(100).optional(),
  sort: z.enum(['name.asc', 'name.desc', 'id.asc']).default('name.asc'),
});
export const listCategoriesQuery = listQuery.safeExtend({ hasItems: z.enum(['true', 'false']).optional() }).strict();
export const listItemsQuery = listQuery.safeExtend({
  categoryId: menuId.optional(),
  status: patchItemStatus.shape.status.optional(),
}).strict();
export const listStatusHistoryQuery = paginationQuery.strict();
export const publicMenuQuery = paginationQuery.safeExtend({
  search: z.string().trim().max(100).optional(),
  categoryId: menuId.optional(),
}).strict();

export const statusAuditDetails = z.object({
  before: patchItemStatus,
  after: patchItemStatus,
});
