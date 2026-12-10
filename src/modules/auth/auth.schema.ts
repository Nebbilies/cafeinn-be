import { z } from 'zod';
import { MAX_PASSWORD_LENGTH } from './constants/auth-password.constants.ts';

export const password = z
  .string()
  .min(8)
  .max(MAX_PASSWORD_LENGTH)
  .refine((value) => Array.from(value).length >= 8);
export const email = z.email().max(100);
export const loginBody = z.object({
  identifier: z.string().trim().min(1).max(100),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});
export const requestBody = z.object({ email });
export const resetBody = z.object({ email, code: z.string().regex(/^\d{6}$/), password });
