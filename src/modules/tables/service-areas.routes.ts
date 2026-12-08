import { Router } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import { areaId, listServiceAreasQuery } from './service-areas.schema.ts';
import { listServiceAreas, serviceAreaDetail } from './service-areas.service.ts';

export const serviceAreaRoutes = Router();

serviceAreaRoutes.get('/', async (req, res) => {
  res.json(await listServiceAreas(requireToken(req), listServiceAreasQuery.parse(req.query)));
});

serviceAreaRoutes.get('/:id', async (req, res) => {
  res.json(await serviceAreaDetail(requireToken(req), areaId.parse(req.params.id)));
});
