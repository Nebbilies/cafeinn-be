import { isolatedTestDatabaseUrl } from "./test-database.ts";

/** Validate before either Prisma or the standalone trigger connection can be opened. */
export function programTestDatabaseUrl(value: string | undefined): string {
  return isolatedTestDatabaseUrl(
    value,
    "PROGRAM_TEST_DATABASE_URL",
    "cafeinn_program_test_",
  );
}
