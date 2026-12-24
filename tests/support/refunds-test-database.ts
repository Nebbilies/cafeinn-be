import { isolatedTestDatabaseUrl } from "./test-database.ts";

/** Validate before Prisma can be opened for the guarded cancellation suite. */
export function refundsTestDatabaseUrl(value: string | undefined): string {
  return isolatedTestDatabaseUrl(
    value,
    "REFUNDS_TEST_DATABASE_URL",
    "cafeinn_cancel_test_",
  );
}
