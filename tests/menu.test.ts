import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { serve } from './support/http-fixture.ts';

test('category reads require a staff session and mutations use the staff origin guard', async (context) => {
  const base = await serve(createApp(), context);
  const url = base + '/api/v1/menu/categories';

  const response = await fetch(url);
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal((await response.json()).error.code, 'SESSION_REQUIRED');

  const blocked = await fetch(url, { method: 'POST', headers: { origin: 'https://example.test' } });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error.code, 'ORIGIN_REJECTED');
});
