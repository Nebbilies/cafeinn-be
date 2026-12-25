import { Prisma } from "../../generated/prisma/client.ts";

/** Whether a Prisma error is a unique-constraint violation (`P2002`). */
export function isUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}
