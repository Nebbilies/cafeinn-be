import assert from 'node:assert/strict';
import test from 'node:test';
import { roomsTestDatabaseUrl } from './support/rooms-test-database.ts';

test('rooms test guard accepts loopback databases with the cafeinn_rooms_test_ prefix', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    const url = `mysql://USER:PASSWORD@${host}:3307/cafeinn_rooms_test_local`;
    assert.equal(roomsTestDatabaseUrl(url), url);
  }
});

test('rooms test guard rejects missing variable, query options, fragments, and unsafe destinations', () => {
  assert.throws(
    () => roomsTestDatabaseUrl(undefined),
    /ROOMS_TEST_DATABASE_URL/,
  );
  const base = 'mysql://USER:PASSWORD@127.0.0.1:3307/cafeinn_rooms_test_local';
  for (const invalid of [
    `${base}?ssl=true`,
    `${base}#frag`,
    'mysql://USER:PASSWORD@database.example.invalid/cafeinn_rooms_test_local',
    'mysql://USER:PASSWORD@127.0.0.1:3307/cafeinn_dev',
    'mysql://USER:PASSWORD@127.0.0.1:3307/cafeinn_rooms_test_',
    'mysql://USER:PASSWORD@127.0.0.1:3307/cafeinn_tables_test_local',
    base.replace('mysql:', 'https:'),
    'not-a-url',
  ]) {
    assert.throws(() => roomsTestDatabaseUrl(invalid), /Refusing/);
  }
});
