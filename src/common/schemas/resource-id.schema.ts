import { z } from "zod";
import { MAX_SIGNED_INT } from "../constants/database-limits.constants.ts";

export const resourceIdValue = z.int().min(1).max(MAX_SIGNED_INT);
export const resourceId = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(resourceIdValue);
