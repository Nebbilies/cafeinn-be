import { isolatedTestDatabaseUrl } from './test-database.ts';

/** Validate before Prisma can be opened for the guarded rooms suite. */
export function roomsTestDatabaseUrl(value: string | undefined): string {
  return isolatedTestDatabaseUrl(
    value,
    'ROOMS_TEST_DATABASE_URL',
    'cafeinn_rooms_test_',
  );
}
