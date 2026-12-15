import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { serve } from './support/http-fixture.ts';

test('guest menu validates filters without a staff session', async (context) => {
  const base = await serve(createApp(), context);
  const result = await fetch(`${base}/api/v1/public/menu/items?page=0`);
  assert.equal(result.status, 400);
  assert.equal((await result.json()).error.code, 'INVALID_INPUT');
});

test('changing a dish image requires a staff session', async (context) => {
  const base = await serve(createApp(), context);
  const path = `${base}/api/v1/menu/items/1/image`;
  for (const method of ['PUT', 'DELETE']) {
    const result = await fetch(path, { method });
    assert.equal(result.status, 401);
    assert.equal((await result.json()).error.code, 'SESSION_REQUIRED');
  }
});

test('event cover uploads enforce the staff origin guard and session', async (context) => {
  const base = await serve(createApp(), context);
  for (const path of ['/programs', '/recurring-batches']) {
    const body = new FormData();
    body.set('fields', '{}');
    body.set('image', new Blob(['cover'], { type: 'image/png' }), 'cover.png');
    const url = `${base}/api/v1${path}`;
    const foreign = await fetch(url, { method: 'POST', body, headers: { Origin: 'https://example.test' } });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json()).error.code, 'ORIGIN_REJECTED');
    const anonymous = await fetch(url, { method: 'POST', body });
    assert.equal(anonymous.status, 401);
  }
});

test('Swagger describes image media types and public menu reads', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();
  assert.deepEqual(document.paths['/api/v1/public/menu/items'].get.security, []);
  assert.ok(document.paths['/api/v1/menu/items/{id}/image'].put.requestBody.content['image/webp']);
  assert.ok(document.paths['/api/v1/programs'].post.requestBody.content['multipart/form-data']);
  for (const operation of [
    document.paths['/api/v1/programs'].post,
    document.paths['/api/v1/programs/{id}'].patch,
    document.paths['/api/v1/recurring-batches'].post,
  ]) {
    assert.match(operation.responses[400].description, /INVALID_INPUT:.*IMAGE_INVALID:/);
    assert.match(operation.responses[409].description, /STALE_PROGRAM.*PREVIEW_STALE.*IMAGE_CHANGED:/);
  }
  assert.doesNotMatch(document.paths['/api/v1/recurring-batches/preview'].post.responses[409].description, /IMAGE_CHANGED/);
});
