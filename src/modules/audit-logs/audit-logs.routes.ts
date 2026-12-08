import { Router } from 'express';
import { detail, download, list } from './audit-logs.controller.ts';

export const auditLogRoutes = Router();
auditLogRoutes.get('/', list);
auditLogRoutes.get('/export', download);
auditLogRoutes.get('/:id', detail);
