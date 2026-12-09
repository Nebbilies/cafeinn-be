import { z } from 'zod';
import { instant } from '../../common/schemas/instant.schema.ts';
import { paginationQuery } from '../../common/pagination.ts';
import { MAX_SIGNED_INT } from '../../common/constants/database-limits.constants.ts';
import { positiveIntId } from '../../common/schemas/positive-int-id.schema.ts';

export const programId = positiveIntId.transform(Number);
export const invitationId = positiveIntId.transform(Number);
export const choice = z.enum(['accept', 'decline']);
export const responseBearer = z.string().regex(/^[a-f0-9]{64}$/);
export const createInvitation = z.object({
  artistId: z.number().int().min(1).max(MAX_SIGNED_INT),
  startsAt: instant,
  endsAt: instant,
  content: z.string().trim().min(1).max(10000),
  fee: z.number().int().min(0).max(4_294_967_295),
  responseDeadline: instant,
}).strict().refine((input) => Date.parse(input.startsAt) < Date.parse(input.endsAt), {
  message: 'Performance end must be later than its start.', path: ['endsAt'],
});
export const withdrawInvitation = z.object({reason:z.string().trim().min(1).max(255)}).strict();
export const listInvitations = paginationQuery.safeExtend({
  artistId: positiveIntId.transform(Number).optional(),
  status: z.enum(['PENDING','ACCEPTED','DECLINED','EXPIRED','SUPERSEDED']).optional(),
  startsAfter: instant.optional(),
  endsBefore: instant.optional(),
}).strict();
export const invitationDtoSchema=z.object({
  id:z.number().int().positive(),programId:z.number().int().positive(),artistId:z.number().int().positive(),artistName:z.string(),
  startsAt:z.iso.datetime(),endsAt:z.iso.datetime(),content:z.string(),fee:z.number().int().nonnegative(),responseDeadline:z.iso.datetime(),
  status:z.enum(['PENDING','ACCEPTED','DECLINED','EXPIRED','SUPERSEDED']),respondedAt:z.iso.datetime().nullable(),createdAt:z.iso.datetime(),
  delivery:z.object({status:z.enum(['PENDING','CLAIMED','SENT','FAILED']),attempts:z.number().int().nonnegative(),lastAttemptAt:z.iso.datetime().nullable()}),
}).strict();
export const invitationPageSchema=z.object({items:z.array(invitationDtoSchema),pagination:z.object({page:z.number().int().positive(),pageSize:z.number().int().min(1).max(50),totalItems:z.number().int().nonnegative(),totalPages:z.number().int().nonnegative()}).strict()}).strict();
export const responseOutputSchema=z.object({status:z.enum(['ACCEPTED','DECLINED']),message:z.string().min(1),respondedAt:z.iso.datetime().nullable()}).strict();
export type CreateInvitationInput = z.infer<typeof createInvitation>;
export type InvitationListQuery = z.infer<typeof listInvitations>;
