import type { z } from 'zod';
import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import type { ImageInput } from '../images/image-input.ts';
import { registerImage, retireImage, withImageUpload } from '../images/images.public.ts';
import {
  findCategoryOptions,
  findMenuCategories,
  findMenuCategory,
  findMenuItem,
  findMenuItems,
  findStatusHistory,
  lockMenuCategories,
  lockMenuItems,
  menuCategoryDto,
  menuCategoryFields,
  menuItemDto,
  menuItemFields,
} from './menu.repository.ts';
import type {
  createCategory,
  createItem,
  listCategoriesQuery,
  listItemsQuery,
  listStatusHistoryQuery,
  patchCategory,
  patchItem,
  patchItemStatus,
} from './menu.schema.ts';

const manage = 'menu.manage';
const readMenu = [manage, 'menu.status'] as const;

async function requireCategory(tx: Transaction, id: number) {
  const category = await findMenuCategory(tx, id);
  if (!category) throw new ApiError(404, 'MENU_CATEGORY_NOT_FOUND');
  return category;
}

async function requireItem(tx: Transaction, id: number) {
  const item = await findMenuItem(tx, id);
  if (!item) throw new ApiError(404, 'MENU_ITEM_NOT_FOUND');
  return item;
}

export async function listCategories(token: string, query: z.infer<typeof listCategoriesQuery>) {
  await transaction((tx) => authorize(tx, token, manage));
  return transaction((tx) => findMenuCategories(tx, query), 'RepeatableRead');
}

export function listCategoryOptions(token: string) {
  return transaction(async (tx) => {
    await authorize(tx, token, readMenu);
    return findCategoryOptions(tx);
  });
}

export function getCategory(token: string, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, manage);
    return menuCategoryDto(await requireCategory(tx, id));
  });
}

export function addCategory(token: string, data: z.infer<typeof createCategory>) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, manage);
    const saved = menuCategoryDto(await tx.menuCategory.create({ data, select: menuCategoryFields }));
    await audit(tx, { employeeId: actor.id, action: 'RECORD_CREATED', entityType: 'menu_category', entityKey: { id: saved.id }, details: { after: { name: saved.name, description: saved.description } } });
    return saved;
  });
}

export function editCategory(token: string, id: number, data: z.infer<typeof patchCategory>) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, manage);
    await lockMenuCategories(tx, [id]);
    const before = await requireCategory(tx, id);
    const saved = menuCategoryDto(await tx.menuCategory.update({ where: { id }, data, select: menuCategoryFields }));
    await audit(tx, { employeeId: actor.id, action: 'RECORD_UPDATED', entityType: 'menu_category', entityKey: { id }, details: {
      before: { name: before.name, description: before.description }, after: { name: saved.name, description: saved.description },
    } });
    return saved;
  });
}

export function deleteCategory(token: string, id: number) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, manage);
    await lockMenuCategories(tx, [id]);
    const category = await requireCategory(tx, id);
    if (category._count.menuItems > 0 || await tx.orderItem.count({ where: { menuItem: { categoryId: id } } }) > 0) {
      throw new ApiError(409, 'MENU_CATEGORY_IN_USE');
    }
    const deletedAt = new Date();
    await tx.menuCategory.update({ where: { id }, data: { deletedAt } });
    await audit(tx, { employeeId: actor.id, action: 'RECORD_SOFT_DELETED', entityType: 'menu_category', entityKey: { id }, details: { before: { deletedAt: null }, after: { deletedAt: deletedAt.toISOString() } } });
  });
}

export async function listItems(token: string, query: z.infer<typeof listItemsQuery>) {
  await transaction((tx) => authorize(tx, token, readMenu));
  return transaction((tx) => findMenuItems(tx, query), 'RepeatableRead');
}

export function getItem(token: string, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, manage);
    return menuItemDto(await requireItem(tx, id));
  });
}

function itemDetails(item: Pick<Awaited<ReturnType<typeof requireItem>>, 'name' | 'description' | 'categoryId' | 'unitPrice'>) {
  const { name, description, categoryId, unitPrice } = item;
  return { name, description, categoryId, unitPrice };
}

export function addItem(token: string, data: z.infer<typeof createItem>) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, manage);
    await lockMenuCategories(tx, [data.categoryId]);
    await requireCategory(tx, data.categoryId);
    const saved = menuItemDto(await tx.menuItem.create({ data: { ...data, status: 'AVAILABLE' }, select: menuItemFields }));
    await audit(tx, { employeeId: actor.id, action: 'RECORD_CREATED', entityType: 'menu_item', entityKey: { id: saved.id }, details: { after: { ...itemDetails(saved), status: saved.status } } });
    return saved;
  });
}

export function editItem(token: string, id: number, data: z.infer<typeof patchItem>) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, manage);
    await lockMenuItems(tx, [id]);
    const before = await requireItem(tx, id);
    if (data.categoryId !== undefined && data.categoryId !== before.categoryId) {
      await lockMenuCategories(tx, [before.categoryId, data.categoryId]);
      await requireCategory(tx, data.categoryId);
    }
    const saved = menuItemDto(await tx.menuItem.update({ where: { id }, data, select: menuItemFields }));
    await audit(tx, { employeeId: actor.id, action: 'RECORD_UPDATED', entityType: 'menu_item', entityKey: { id }, details: { before: itemDetails(before), after: itemDetails(saved) } });
    return saved;
  });
}

export function changeItemStatus(token: string, id: number, { status }: z.infer<typeof patchItemStatus>) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, readMenu);
    await lockMenuItems(tx, [id]);
    const before = await requireItem(tx, id);
    if (!actor.permissions.includes(manage) && (before.status === 'DISCONTINUED' || status === 'DISCONTINUED')) {
      throw new ApiError(403, 'FORBIDDEN');
    }
    if (before.status === status) return menuItemDto(before);
    const saved = menuItemDto(await tx.menuItem.update({ where: { id }, data: { status }, select: menuItemFields }));
    await audit(tx, { employeeId: actor.id, action: 'RECORD_UPDATED', entityType: 'menu_item', entityKey: { id }, details: {
      field: 'status', before: { status: before.status }, after: { status: saved.status },
    } });
    return saved;
  });
}

export async function getItemStatusHistory(token: string, id: number, query: z.infer<typeof listStatusHistoryQuery>) {
  await transaction((tx) => authorize(tx, token, manage));
  return transaction(async (tx) => {
    await requireItem(tx, id);
    return findStatusHistory(tx, id, query);
  }, 'RepeatableRead');
}

export function deleteItem(token: string, id: number) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, manage);
    await lockMenuItems(tx, [id]);
    const before = await requireItem(tx, id);
    if (before._count.orderItems > 0) throw new ApiError(409, 'MENU_ITEM_IN_USE');
    const deletedAt = new Date();
    await tx.menuItem.update({ where: { id }, data: { deletedAt, imageId: null } });
    await audit(tx, { employeeId: actor.id, action: 'RECORD_SOFT_DELETED', entityType: 'menu_item', entityKey: { id }, details: { before: { deletedAt: null }, after: { deletedAt: deletedAt.toISOString() } } });
    return before.imageId;
  }).then(retireImage);
}

export async function uploadItemImage(token: string, id: number, input: ImageInput) {
  const previous = await transaction(async (tx) => {
    await authorize(tx, token, manage);
    return (await requireItem(tx, id)).imageId;
  });
  const result = await withImageUpload(input, (image) => transaction(async (tx) => {
    const actor = await authorize(tx, token, manage);
    await lockMenuItems(tx, [id]);
    const before = await requireItem(tx, id);
    if (before.imageId !== previous) throw new ApiError(409, 'IMAGE_CHANGED');
    const asset = await registerImage(tx, image);
    const saved = await tx.menuItem.update({ where: { id }, data: { imageId: asset.id }, select: menuItemFields });
    await audit(tx, { employeeId: actor.id, action: 'RECORD_UPDATED', entityType: 'menu_item', entityKey: { id }, details: {
      field: 'image', before: { imageId: before.imageId }, after: { imageId: asset.id },
    } });
    return menuItemDto(saved);
  }));
  await retireImage(previous);
  return result;
}

export async function removeItemImage(token: string, id: number) {
  const { previous, result } = await transaction(async (tx) => {
    const actor = await authorize(tx, token, manage);
    await lockMenuItems(tx, [id]);
    const before = await requireItem(tx, id);
    if (before.imageId === null) return { previous: null, result: menuItemDto(before) };
    const saved = await tx.menuItem.update({ where: { id }, data: { imageId: null }, select: menuItemFields });
    await audit(tx, { employeeId: actor.id, action: 'RECORD_UPDATED', entityType: 'menu_item', entityKey: { id }, details: {
      field: 'image', before: { imageId: before.imageId }, after: { imageId: null },
    } });
    return { previous: before.imageId, result: menuItemDto(saved) };
  });
  await retireImage(previous);
  return result;
}
