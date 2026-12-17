import { Prisma } from "../../generated/prisma/client.ts";
import { storedPhoneFormats } from "./phone.ts";

/** Compares a stored phone column to a normalized phone without rewriting legacy records. */
export function storedPhoneMatches(column: Prisma.Sql, phone: string) {
  return Prisma.sql`
    REGEXP_REPLACE(REGEXP_REPLACE(${column}, '[[:space:]().-]', ''), '^([+]|00)?840+', '84')
    IN (${Prisma.join(storedPhoneFormats(phone))})
  `;
}
