import { Router } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import {
  createDiningTable,
  diningTableId,
  listDiningTablesQuery,
  patchDiningTable,
} from './dining-tables.schema.ts';
import {
  createDiningTable as createDiningTableRecord,
  deleteDiningTable,
  diningTableDetail,
  listDiningTables,
  occupyDiningTable,
  releaseDiningTable,
  updateDiningTable,
} from './dining-tables.service.ts';

export const diningTableRoutes = Router();

diningTableRoutes.get('/', async (req, res) => {
  res.json(
    await listDiningTables(
      requireToken(req),
      listDiningTablesQuery.parse(req.query),
    ),
  );
});

diningTableRoutes.post('/', async (req, res) => {
  res
    .status(201)
    .json(
      await createDiningTableRecord(
        requireToken(req),
        createDiningTable.parse(req.body),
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

diningTableRoutes.patch('/:id', async (req, res) => {
  res.json(
    await updateDiningTable(
      requireToken(req),
      diningTableId.parse(req.params.id),
      patchDiningTable.parse(req.body),
    ),
  );
});

diningTableRoutes.delete('/:id', async (req, res) => {
  await deleteDiningTable(
    requireToken(req),
    diningTableId.parse(req.params.id),
  );
  res.status(204).end();
});

diningTableRoutes.post('/:id/occupy', async (req, res) => {
  await occupyDiningTable(
    requireToken(req),
    diningTableId.parse(req.params.id),
  );
  res.status(204).end();
});

diningTableRoutes.post('/:id/release', async (req, res) => {
  await releaseDiningTable(
    requireToken(req),
    diningTableId.parse(req.params.id),
  );
  res.status(204).end();
});
