import { Router } from 'express';
import { download, read } from './collection-refunds.controller.ts';

export const collectionRefundRoutes = Router();
collectionRefundRoutes.get('/', read);
collectionRefundRoutes.get('/export', download);
