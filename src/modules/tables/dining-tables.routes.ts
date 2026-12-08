import { Router } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import { diningTableId, listDiningTablesQuery } from './dining-tables.schema.ts';
import { diningTableDetail, listDiningTables } from './dining-tables.service.ts';

export const diningTableRoutes = Router();

diningTableRoutes.get('/', async (req, res) => {
  res.json(
    await listDiningTables(
      requireToken(req),
      listDiningTablesQuery.parse(req.query),
    ),
  );
});

diningTableRoutes.get('/:id', async (req, res) => {
  res.json(
    await diningTableDetail(
      requireToken(req),
      diningTableId.parse(req.params.id),
    ),
  );
});
