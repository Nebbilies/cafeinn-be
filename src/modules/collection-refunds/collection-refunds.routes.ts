import { Router } from 'express';
import { read } from './collection-refunds.controller.ts';

export const collectionRefundRoutes = Router();
collectionRefundRoutes.get('/', read);
