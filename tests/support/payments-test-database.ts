import { isolatedTestDatabaseUrl } from "./test-database.ts";

/** Validate before Prisma can be opened for the guarded payments suite. */
export function paymentsTestDatabaseUrl(value: string | undefined): string {
  return isolatedTestDatabaseUrl(
    value,
    "PAYMENTS_TEST_DATABASE_URL",
    "cafeinn_payments_test_",
  );
}
