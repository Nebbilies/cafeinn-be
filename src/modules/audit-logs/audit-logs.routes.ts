import { Router } from 'express';
import { detail, list } from './audit-logs.controller.ts';

export const auditLogRoutes = Router();
auditLogRoutes.get('/', list);
auditLogRoutes.get('/:id', detail);
