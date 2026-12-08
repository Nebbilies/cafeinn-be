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

test('OpenAPI requires at least one field in menu edits', async (context) => {
  const base = await serve(createApp(), context);
  const response = await fetch(base + '/api-docs.json');
  assert.equal(response.status, 200);
  const { paths } = await response.json();

  for (const resource of ['categories', 'items']) {
    const { schema } = paths[`/api/v1/menu/${resource}/{id}`].patch.requestBody.content['application/json'];
    assert.equal(schema.minProperties, 1);
  }
});
