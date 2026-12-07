import { z } from 'zod';
import { MAX_SIGNED_BIGINT_DECIMAL } from '../../common/constants/database-limits.constants.ts';
import { paginationQuery } from '../../common/pagination.ts';
import { instant } from '../../common/schemas/instant.schema.ts';
import { positiveIntId } from '../../common/schemas/positive-int-id.schema.ts';
import { AuditAction } from '../../generated/prisma/enums.ts';
import { AUDIT_SORT_ORDERS, DEFAULT_AUDIT_SORT } from './constants/audit-logs.constants.ts';

export const auditId = z.string().regex(/^[1-9]\d{0,18}$/)
  .refine((value) => value.length < MAX_SIGNED_BIGINT_DECIMAL.length || value <= MAX_SIGNED_BIGINT_DECIMAL);
export const auditEntityId = z.string().regex(/^[1-9]\d{0,15}$/)
  .refine((value) => Number.isSafeInteger(Number(value)));

export const auditFilters = {
  from: instant.optional(),
  to: instant.optional(),
  employeeId: positiveIntId.optional(),
  action: z.enum(AuditAction).optional(),
  entityType: z.string().trim().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,29}$/).optional(),
  entityId: auditEntityId.optional(),
  sort: z.enum(AUDIT_SORT_ORDERS).default(DEFAULT_AUDIT_SORT),
};

export function orderedAuditInstants({ from, to }: { from?: string; to?: string }) {
  return from === undefined || to === undefined || Date.parse(from) < Date.parse(to);
}

export const auditListQuery = paginationQuery.safeExtend(auditFilters).strict()
  .refine(orderedAuditInstants, { path: ['to'], message: 'End must be after start.' });
export const auditExportQuery = z.strictObject(auditFilters)
  .refine(orderedAuditInstants, { path: ['to'], message: 'End must be after start.' });

const auditState = z.object({
  status: z.string().regex(/^[A-Z][A-Z_]{0,29}$/).optional(),
  roles: z.array(z.enum(['ADMIN', 'EVENT_STAFF', 'SALES_STAFF'])).max(3).optional(),
  unitPrice: z.int().nonnegative().optional(),
  hourlyRate: z.int().nonnegative().optional(),
});

export const auditSafeDetails = z.object({
  before: auditState.optional(),
  after: auditState.optional(),
  amount: z.int().nonnegative().optional(),
  quantity: z.int().nonnegative().optional(),
  transactionId: z.int().positive().optional(),
  rowCount: z.int().nonnegative().optional(),
});

export const auditOutput = z.strictObject({
  id: auditId,
  createdAt: z.iso.datetime(),
  actor: z.strictObject({ id: z.int(), fullName: z.string() }).nullable(),
  action: z.enum(AuditAction),
  entityType: z.string().nullable(),
  entityId: auditEntityId.nullable(),
});
export const auditDetailOutput = auditOutput.extend({ details: auditSafeDetails.nullable() });

export type AuditFilters = z.output<z.ZodObject<typeof auditFilters>>;
export type AuditList = z.output<typeof auditListQuery>;
