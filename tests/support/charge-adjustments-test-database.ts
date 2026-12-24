import { isolatedTestDatabaseUrl } from "./test-database.ts";

/** Validate before Prisma can be opened for the guarded charge-adjustment suite. */
export function chargeAdjustmentsTestDatabaseUrl(value: string | undefined): string {
  return isolatedTestDatabaseUrl(
    value,
    "CHARGE_ADJUSTMENTS_TEST_DATABASE_URL",
    "cafeinn_adjust_test_",
  );
}
