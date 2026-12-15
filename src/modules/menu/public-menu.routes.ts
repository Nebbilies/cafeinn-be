import { Router } from 'express';
import { transaction } from '../../database/transaction.ts';
import { findPublicMenuCategories, findPublicMenuItems } from './menu.repository.ts';
import { publicMenuQuery } from './menu.schema.ts';

export const publicMenuRoutes = Router();
publicMenuRoutes.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
publicMenuRoutes.get('/items', async (req, res) => {
  const query = publicMenuQuery.parse(req.query);
  res.json(await transaction((tx) => findPublicMenuItems(tx, query), 'RepeatableRead'));
});
publicMenuRoutes.get('/categories', async (_req, res) => {
  res.json(await transaction(findPublicMenuCategories));
});
