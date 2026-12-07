import { Router } from 'express';
import { requireToken } from '../auth/auth-cookie.ts';
import { metricQuery } from './operational-metrics.schema.ts';
import { readOperationalMetrics } from './operational-metrics.service.ts';

export const operationalMetricsRoutes = Router();
operationalMetricsRoutes.get('/operational-metrics', async (req, res) => {
  res.json(await readOperationalMetrics(requireToken(req), metricQuery.parse(req.query)));
});
