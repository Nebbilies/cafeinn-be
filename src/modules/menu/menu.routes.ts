import { Router } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import { imageBody, readImageBody } from '../images/image-input.ts';
import { createCategory, createItem, listCategoriesQuery, listItemsQuery, listStatusHistoryQuery, menuId, patchCategory, patchItem, patchItemStatus } from './menu.schema.ts';
import { addCategory, addItem, changeItemStatus, deleteCategory, deleteItem, editCategory, editItem, getCategory, getItem, getItemStatusHistory, listCategories, listCategoryOptions, listItems, removeItemImage, uploadItemImage } from './menu.service.ts';

export const menuRoutes = Router();

menuRoutes.get('/categories/options', async (req, res) => {
  res.json(await listCategoryOptions(requireToken(req)));
});
menuRoutes.get('/categories', async (req, res) => {
  res.json(await listCategories(requireToken(req), listCategoriesQuery.parse(req.query)));
});
menuRoutes.post('/categories', async (req, res) => {
  res.status(201).json(await addCategory(requireToken(req), createCategory.parse(req.body)));
});
menuRoutes.get('/categories/:id', async (req, res) => {
  res.json(await getCategory(requireToken(req), menuId.parse(req.params.id)));
});
menuRoutes.patch('/categories/:id', async (req, res) => {
  res.json(await editCategory(requireToken(req), menuId.parse(req.params.id), patchCategory.parse(req.body)));
});
menuRoutes.delete('/categories/:id', async (req, res) => {
  await deleteCategory(requireToken(req), menuId.parse(req.params.id));
  res.status(204).end();
});

menuRoutes.get('/items', async (req, res) => {
  res.json(await listItems(requireToken(req), listItemsQuery.parse(req.query)));
});
menuRoutes.post('/items', async (req, res) => {
  res.status(201).json(await addItem(requireToken(req), createItem.parse(req.body)));
});
menuRoutes.get('/items/:id', async (req, res) => {
  res.json(await getItem(requireToken(req), menuId.parse(req.params.id)));
});
menuRoutes.patch('/items/:id', async (req, res) => {
  res.json(await editItem(requireToken(req), menuId.parse(req.params.id), patchItem.parse(req.body)));
});
menuRoutes.delete('/items/:id', async (req, res) => {
  await deleteItem(requireToken(req), menuId.parse(req.params.id));
  res.status(204).end();
});
menuRoutes.patch('/items/:id/status', async (req, res) => {
  res.json(await changeItemStatus(requireToken(req), menuId.parse(req.params.id), patchItemStatus.parse(req.body)));
});
menuRoutes.get('/items/:id/status-history', async (req, res) => {
  res.json(await getItemStatusHistory(requireToken(req), menuId.parse(req.params.id), listStatusHistoryQuery.parse(req.query)));
});
menuRoutes.put('/items/:id/image', readImageBody, async (req, res) => {
  res.json(await uploadItemImage(requireToken(req), menuId.parse(req.params.id), imageBody(req)));
});
menuRoutes.delete('/items/:id/image', async (req, res) => {
  res.json(await removeItemImage(requireToken(req), menuId.parse(req.params.id)));
});
