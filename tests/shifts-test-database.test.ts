import assert from "node:assert/strict";
import test from "node:test";
import { shiftsTestDatabaseUrl } from "./support/shifts-test-database.ts";

const loopback = "mysql://USER:PASSWORD@127.0.0.1:3307/cafeinn_shifts_test_bl063";

test("shifts guard admits only its own loopback test schema and nothing else", () => {
  const accepted = ["127.0.0.1", "localhost", "[::1]"].map(
    (host) => `mysql://USER:PASSWORD@${host}:3307/cafeinn_shifts_test_bl063`,
  );
  for (const url of accepted) assert.equal(shiftsTestDatabaseUrl(url), url);

  const rejected = [
    `${loopback}?ssl=true`,
    `${loopback}#fragment`,
    loopback.replace("127.0.0.1", "database.example.invalid"),
    loopback.replace("cafeinn_shifts_test_bl063", "cafeinn_shifts_prod"),
    loopback.replace("cafeinn_shifts_test_bl063", "cafeinn_tables_test_bl063"),
    loopback.replace("cafeinn_shifts_test_bl063", "cafeinn_shifts_test_"),
    "not-a-url",
  ];
  for (const url of rejected) assert.throws(() => shiftsTestDatabaseUrl(url), /Refusing/);
});

test("shifts guard names SHIFTS_TEST_DATABASE_URL and keeps credentials out of errors", () => {
  assert.throws(() => shiftsTestDatabaseUrl(undefined), /SHIFTS_TEST_DATABASE_URL/);
  assert.throws(
    () => shiftsTestDatabaseUrl("mysql://USER:private-test-password@invalid/cafeinn_dev"),
    (error) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-test-password|mysql:\/\//);
      return true;
    },
  );
});
