import { Router } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import {
  areaId,
  createServiceArea,
  listServiceAreasQuery,
  patchServiceArea,
} from './service-areas.schema.ts';
import {
  createServiceArea as createServiceAreaRecord,
  deleteServiceArea,
  listServiceAreas,
  serviceAreaDetail,
  updateServiceArea,
} from './service-areas.service.ts';

export const serviceAreaRoutes = Router();

serviceAreaRoutes.get('/', async (req, res) => {
  res.json(await listServiceAreas(requireToken(req), listServiceAreasQuery.parse(req.query)));
});

serviceAreaRoutes.post('/', async (req, res) => {
  res
    .status(201)
    .json(await createServiceAreaRecord(requireToken(req), createServiceArea.parse(req.body)));
});

serviceAreaRoutes.get('/:id', async (req, res) => {
  res.json(await serviceAreaDetail(requireToken(req), areaId.parse(req.params.id)));
});

serviceAreaRoutes.patch('/:id', async (req, res) => {
  res.json(
    await updateServiceArea(
      requireToken(req),
      areaId.parse(req.params.id),
      patchServiceArea.parse(req.body),
    ),
  );
});

serviceAreaRoutes.delete('/:id', async (req, res) => {
  await deleteServiceArea(requireToken(req), areaId.parse(req.params.id));
  res.status(204).end();
});
