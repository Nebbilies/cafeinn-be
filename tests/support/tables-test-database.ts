import { isolatedTestDatabaseUrl } from "./test-database.ts";

/** Validate before Prisma can be opened for the guarded tables suite. */
export function tablesTestDatabaseUrl(value: string | undefined): string {
  return isolatedTestDatabaseUrl(
    value,
    "TABLES_TEST_DATABASE_URL",
    "cafeinn_tables_test_",
  );
}
