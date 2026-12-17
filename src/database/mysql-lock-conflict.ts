import { z } from "zod";
import { Prisma } from "../generated/prisma/client.ts";

// 1205 and 1213 are MariaDB/MySQL lock conflicts; 3572 is MySQL `NOWAIT`.
const lockConflictCodes: ReadonlySet<string> = new Set(["1205", "1213", "3572"]);
const rawErrorMeta = z.object({
  driverAdapterError: z.object({
    cause: z.object({ originalCode: z.union([z.string(), z.number()]) }),
  }),
});

export function isMysqlLockConflict(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
  if (error.code !== "P2010") return false;
  const meta = rawErrorMeta.safeParse(error.meta);
  return meta.success && lockConflictCodes.has(String(meta.data.driverAdapterError.cause.originalCode));
}
