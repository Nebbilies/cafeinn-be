import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bookingIdentityKeys,
  normalizeEmail,
  normalizePhone,
  storedPhoneFormats,
} from '../src/common/booking-identity.ts';
import * as eventBookingIdentity from '../src/modules/event-reservations/utils/booking-identity.ts';

test('phone normalisation canonicalises Vietnamese prefixes and separators', () => {
  for (const input of [
    '(+84) 90.123-4567',
    '0901234567',
    '0084 901-234-567',
    '+84 (0) 90 123 4567',
    '0084 (0) 90 123 4567',
    '840901234567',
  ]) {
    assert.equal(normalizePhone(input), '84901234567', input);
  }
  const canonical = normalizePhone('+84 00090 123 4567');
  assert.equal(canonical, '84901234567');
  assert.equal(normalizePhone(canonical), canonical);
  assert.equal(normalizePhone('0084 00090 123 4567'), canonical);
});

test('phone normalisation accepts 10 through 15 digits', () => {
  assert.equal(normalizePhone('1234567890'), '1234567890');
  assert.equal(normalizePhone('123 456 7890'), '1234567890');
  assert.equal(normalizePhone('+123456789012345'), '123456789012345');
  assert.equal(normalizePhone('123456789012345'), '123456789012345');
});

test('phone normalisation rejects malformed and out-of-range values', () => {
  for (const invalid of [
    null,
    undefined,
    '',
    '   ',
    '123456789',
    '1234567890123456',
    '+44 (0) 123456789',
    'not a phone',
    '1234-5678-90a',
    '0000000000',
  ]) {
    assert.equal(normalizePhone(invalid), null, String(invalid));
  }
});

test('email normalisation trims surrounding spaces and lowercases the address', () => {
  assert.equal(normalizeEmail('  Guest@Example.Test '), 'guest@example.test');
  assert.equal(normalizeEmail('guest@example.test'), 'guest@example.test');
  for (const empty of [null, undefined, '', '   ']) {
    assert.equal(normalizeEmail(empty), null, String(empty));
  }
});

test('identity keys match the same customer on normalised phone or email', () => {
  assert.deepEqual(bookingIdentityKeys({ phone: '0901234567' }), [
    'phone:84901234567',
  ]);
  assert.deepEqual(
    bookingIdentityKeys({ phone: '090 123 4567', email: ' Guest@Example.Test ' }),
    ['email:guest@example.test', 'phone:84901234567'],
  );
  assert.deepEqual(bookingIdentityKeys({ email: 'Guest@Example.Test' }), [
    'email:guest@example.test',
  ]);
});

test('identity keys ignore missing, blank, and invalid contacts', () => {
  assert.deepEqual(bookingIdentityKeys({}), []);
  assert.deepEqual(bookingIdentityKeys({ phone: null, email: null }), []);
  assert.deepEqual(bookingIdentityKeys({ phone: '1234', email: '   ' }), []);
  assert.deepEqual(bookingIdentityKeys({ phone: '1234', email: 'Guest@Example.Test' }), [
    'email:guest@example.test',
  ]);
});

test('primary forms produce identical identity keys', () => {
  const canonical = bookingIdentityKeys({
    phone: '+84 90 123 4567',
    email: 'guest@example.test',
  });
  assert.deepEqual(
    bookingIdentityKeys({ phone: '0901234567', email: '  GUEST@example.test  ' }),
    canonical,
  );
});

test('event booking identity utilities keep the shorter legacy phone range', () => {
  // Event booking still accepts the 7 to 15 digit range it documented before the shared module.
  assert.equal(eventBookingIdentity.normalizePhone('1234567'), '1234567');
  assert.equal(eventBookingIdentity.normalizePhone('0901234567'), '84901234567');
  // Room booking requires at least 10 digits.
  assert.equal(normalizePhone('1234567'), null);
  assert.equal(eventBookingIdentity.normalizeEmail, normalizeEmail);
  assert.equal(eventBookingIdentity.storedPhoneFormats, storedPhoneFormats);
});
