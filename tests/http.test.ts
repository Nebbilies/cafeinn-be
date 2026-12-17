import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { serve } from './support/http-fixture.ts';
import { readEnvironment } from '../src/config/env.ts';

test('production public invitation origins accept HTTPS regardless of scheme casing', () => {
  assert.equal(readEnvironment({ NODE_ENV: 'production', PUBLIC_APP_ORIGIN: 'HTTPS://events.example/' }).PUBLIC_APP_ORIGIN, 'https://events.example');
  assert.throws(() => readEnvironment({ NODE_ENV: 'production', PUBLIC_APP_ORIGIN: 'HTTP://events.example/' }), /PUBLIC_APP_ORIGIN/);
});

test('liveness returns the public contract without database configuration', async (context) => {
  const baseUrl = await serve(createApp(), context);
  const response = await fetch(baseUrl + '/api/v1/health');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', service: 'cafeinn-be' });
});

test('unknown routes return the stable JSON error contract', async (context) => {
  const baseUrl = await serve(createApp(), context);
  const response = await fetch(baseUrl + '/missing');
  assert.equal(response.status, 404);
  assert.match(response.headers.get('content-type') ?? '', /application\/json/);
  assert.deepEqual(await response.json(), {
    error: { code: 'NOT_FOUND', message: 'Resource not found.' },
  });
});

test('CORS allows only the configured frontend origin', async (context) => {
  const origin = 'https://staff.example.test';
  const baseUrl = await serve(createApp({ corsOrigin: origin }), context);
  const allowed = await fetch(baseUrl + '/api/v1/health', { headers: { origin } });
  await allowed.text();
  assert.equal(allowed.headers.get('access-control-allow-origin'), origin);
  const blocked = await fetch(baseUrl + '/api/v1/health', {
    headers: { origin: 'https://untrusted.example.test' },
  });
  await blocked.text();
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
});

test('customer origin can read public programs, schedules, and room availability with a separate staff origin', async (context) => {
  const staffOrigin = 'https://staff.example.test';
  const customerOrigin = 'https://booking.example.test';
  const base = await serve(createApp({ corsOrigin: staffOrigin, eventBookingOrigin: customerOrigin }), context);
  const programs = '/api/v1/public/programs';
  const roomAvailability = '/api/v1/public/rooms/availability';
  await Promise.all([programs + '?pageSize=51', programs + '/0', programs + '/0/schedule', roomAvailability].map(async (path) => {
    const response = await fetch(base + path, { headers: { Origin: customerOrigin } });
    assert.equal(response.status, 400, path);
    assert.equal(response.headers.get('access-control-allow-origin'), customerOrigin, path);
    assert.equal(response.headers.get('access-control-allow-credentials'), null, path);
  }));

  const preflight = (path: string, method: string, origin = customerOrigin) => fetch(base + path, {
    method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': method },
  });
  const head = (path: string, origin = customerOrigin) => fetch(base + path, {
    method: 'HEAD',
    headers: { Origin: origin },
  });
  const [
    read,
    programHead,
    write,
    unrelated,
    staffWrite,
    availabilityRead,
    availabilityHead,
    availabilityWrite,
    availabilityUnrelated,
    availabilityStaffWrite,
  ] = await Promise.all([
    preflight(programs + '/1/schedule', 'GET'),
    head(programs + '/0/schedule'),
    preflight(programs + '/1/schedule', 'POST'),
    preflight(programs + '/1/schedule', 'GET', 'https://outside.example.test'),
    fetch(base + '/api/v1/programs/1/cancel', { method: 'POST', headers: { Origin: customerOrigin } }),
    preflight(roomAvailability, 'GET'),
    head(roomAvailability),
    preflight(roomAvailability, 'POST'),
    preflight(roomAvailability, 'GET', 'https://outside.example.test'),
    fetch(base + roomAvailability, { method: 'POST', headers: { Origin: customerOrigin } }),
  ]);
  assert.equal(read.status, 204);
  assert.equal(read.headers.get('access-control-allow-origin'), customerOrigin);
  assert.equal(read.headers.get('access-control-allow-credentials'), null);
  assert.equal(programHead.status, 400);
  assert.equal(programHead.headers.get('access-control-allow-origin'), customerOrigin);
  assert.equal(programHead.headers.get('access-control-allow-credentials'), null);
  assert.equal(write.headers.get('access-control-allow-origin'), null);
  assert.equal(unrelated.headers.get('access-control-allow-origin'), null);
  assert.equal(staffWrite.status, 403);
  assert.equal(staffWrite.headers.get('access-control-allow-origin'), null);
  assert.equal((await staffWrite.json()).error.code, 'ORIGIN_REJECTED');

  // Anonymous room availability reads accept the customer origin without staff credentials; a
  // write preflight, an outside origin, and a customer-origin POST never receive CORS headers.
  assert.equal(availabilityRead.status, 204);
  assert.equal(availabilityRead.headers.get('access-control-allow-origin'), customerOrigin);
  assert.equal(availabilityRead.headers.get('access-control-allow-credentials'), null);
  assert.equal(availabilityHead.status, 400);
  assert.equal(availabilityHead.headers.get('access-control-allow-origin'), customerOrigin);
  assert.equal(availabilityHead.headers.get('access-control-allow-credentials'), null);
  assert.equal(availabilityWrite.headers.get('access-control-allow-origin'), null);
  assert.equal(availabilityUnrelated.headers.get('access-control-allow-origin'), null);
  assert.equal(availabilityStaffWrite.status, 403);
  assert.equal(availabilityStaffWrite.headers.get('access-control-allow-origin'), null);
  assert.equal((await availabilityStaffWrite.json()).error.code, 'ORIGIN_REJECTED');
});

test('wildcard CORS keeps staff cookies and mutations limited to the local portal', async (context) => {
  const { CORS_ORIGIN } = readEnvironment({ CORS_ORIGIN: '*' });
  const baseUrl = await serve(createApp({ corsOrigin: CORS_ORIGIN }), context);
  const outsider = 'https://outside.example';
  const publicResponse = await fetch(baseUrl + '/api/v1/health', { headers: { Origin: outsider } });
  assert.equal(publicResponse.headers.get('access-control-allow-origin'), '*');
  assert.equal(publicResponse.headers.get('access-control-allow-credentials'), null);
  const portal = 'http://localhost:3000';
  const preflight = await fetch(baseUrl + '/api/v1/auth/login', {
    method: 'OPTIONS',
    headers: { Origin: portal, 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.headers.get('access-control-allow-origin'), portal);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
  const rejected = await fetch(baseUrl + '/api/v1/auth/login', {
    method: 'POST',
    headers: { Origin: outsider },
  });
  assert.equal(rejected.status, 403);
});
