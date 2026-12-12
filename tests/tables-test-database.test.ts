import assert from "node:assert/strict";
import test from "node:test";
import { tablesTestDatabaseUrl } from "./support/tables-test-database.ts";
import { programTestDatabaseUrl } from "./support/program-test-database.ts";

test("tables test guard accepts loopback databases with the cafeinn_tables_test_ prefix", () => {
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    const url = `mysql://USER:PASSWORD@${host}:3307/cafeinn_tables_test_bl045`;
    assert.equal(tablesTestDatabaseUrl(url), url);
  }
});

test("tables test guard rejects query options, fragments and unsafe destinations", () => {
  const base = "mysql://USER:PASSWORD@127.0.0.1:3307/cafeinn_tables_test_bl045";
  for (const query of [
    "host=database.example.invalid&database=other",
    "database=cafeinn_dev",
    "%68ost=database.example.invalid",
    "socketPath=%2Ftmp%2Fmysql.sock",
    "initSql=USE%20other",
    "ssl=true",
  ]) {
    assert.throws(() => tablesTestDatabaseUrl(`${base}?${query}`), /Refusing/);
  }
  for (const value of [
    "mysql://USER:PASSWORD@database.example.invalid/cafeinn_tables_test_bl045",
    "mysql://USER:PASSWORD@127.0.0.1/cafeinn_dev",
    "mysql://USER:PASSWORD@127.0.0.1/cafeinn_tables_test_",
    "mysql://USER:PASSWORD@127.0.0.1/cafeinn_program_test_bl045",
    base + "#fragment",
    base.replace("mysql:", "https:"),
    "not-a-url",
  ]) {
    assert.throws(() => tablesTestDatabaseUrl(value), /Refusing/);
  }
});

test("tables test guard requires the tables environment variable without exposing credentials", () => {
  assert.throws(() => tablesTestDatabaseUrl(undefined), /TABLES_TEST_DATABASE_URL/);
  assert.throws(
    () => tablesTestDatabaseUrl("mysql://USER:private-test-password@invalid/cafeinn_dev"),
    (error) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-test-password|mysql:\/\//);
      assert.equal(error.cause, undefined);
      return true;
    },
  );
});

test("program guard keeps its existing errors and prefix after sharing validation", () => {
  assert.throws(
    () => programTestDatabaseUrl(undefined),
    /PROGRAM_TEST_DATABASE_URL must select an isolated migrated local test database\./,
  );
  assert.throws(
    () => programTestDatabaseUrl("mysql://USER:PASSWORD@127.0.0.1/cafeinn_tables_test_bl045"),
    /Refusing a non-local, non-test or query-configured database\./,
  );
});
