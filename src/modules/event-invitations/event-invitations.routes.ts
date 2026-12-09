import {Router} from 'express';
import * as controller from './event-invitations.controller.ts';
import {rateLimit} from '../auth/auth-cookie.ts';

export const invitationStaffRoutes=Router({mergeParams:true});
invitationStaffRoutes.get('/',controller.list);
invitationStaffRoutes.post('/',controller.create);
invitationStaffRoutes.get('/:invitationId',controller.detail);
invitationStaffRoutes.post('/:invitationId/withdraw',controller.withdraw);
invitationStaffRoutes.post('/:invitationId/retry-email',controller.retry);

export const invitationResponseRoutes=Router();
invitationResponseRoutes.head('/:invitationId/:choice',(req,res)=>res.set('Cache-Control','no-store').set('Referrer-Policy','no-referrer').status(200).end());
invitationResponseRoutes.get('/:invitationId/:choice',rateLimit(30),controller.respond);
invitationResponseRoutes.use(controller.publicError);
