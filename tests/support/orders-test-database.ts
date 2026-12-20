import { isolatedTestDatabaseUrl } from "./test-database.ts";

/** Validate before Prisma can be opened for the guarded orders suite. */
export function ordersTestDatabaseUrl(value: string | undefined): string {
  return isolatedTestDatabaseUrl(
    value,
    "ORDERS_TEST_DATABASE_URL",
    "cafeinn_orders_test_",
  );
}
