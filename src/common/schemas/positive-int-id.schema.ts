import { z } from 'zod';
import { MAX_SIGNED_INT } from '../constants/database-limits.constants.ts';

export const positiveIntId = z.string().regex(/^[1-9]\d{0,9}$/)
  .refine((value) => Number(value) <= MAX_SIGNED_INT);
