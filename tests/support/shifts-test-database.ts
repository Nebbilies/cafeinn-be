import { isolatedTestDatabaseUrl } from "./test-database.ts";

/** Validate before Prisma can be opened for the guarded shifts suite. */
export function shiftsTestDatabaseUrl(value: string | undefined): string {
  return isolatedTestDatabaseUrl(
    value,
    "SHIFTS_TEST_DATABASE_URL",
    "cafeinn_shifts_test_",
  );
}
