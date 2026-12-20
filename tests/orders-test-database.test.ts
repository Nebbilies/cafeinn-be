import assert from "node:assert/strict";
import test from "node:test";
import { ordersTestDatabaseUrl } from "./support/orders-test-database.ts";

const loopback = "mysql://USER:PASSWORD@127.0.0.1:3307/cafeinn_orders_test_bl058";

test("orders guard admits only its own loopback test schema", () => {
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    const url = `mysql://USER:PASSWORD@${host}:3307/cafeinn_orders_test_bl058`;
    assert.equal(ordersTestDatabaseUrl(url), url);
  }
  for (const rejected of [
    loopback.replace("127.0.0.1", "database.example.invalid"),
    loopback.replace("cafeinn_orders_test_bl058", "cafeinn_orders_prod"),
    loopback.replace("cafeinn_orders_test_bl058", "cafeinn_shifts_test_bl058"),
    `${loopback}?ssl=true`,
    "not-a-url",
  ]) {
    assert.throws(() => ordersTestDatabaseUrl(rejected), /Refusing/);
  }
});

test("orders guard names its environment variable and keeps credentials out of errors", () => {
  assert.throws(() => ordersTestDatabaseUrl(undefined), /ORDERS_TEST_DATABASE_URL/);
  assert.throws(
    () => ordersTestDatabaseUrl("mysql://USER:private-test-password@invalid/cafeinn_orders_dev"),
    (error) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-test-password|mysql:\/\//);
      return true;
    },
  );
});
