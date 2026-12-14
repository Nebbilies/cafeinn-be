import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import {
  expectForeignOriginRejected, expectInvalidBodies, expectInvalidQueries, expectStaffSessionRequired,
  openApiStaffOnlyOperations,
} from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const list = '/api/v1/preparation-queue';
const detail = `${list}/42`;
const prepare = `${detail}/prepare`;
const operationId = '42:046ec427-37d5-49b2-875f-a539c65de062';
const cookie = 'cafeinn_session=' + 'b'.repeat(64);

test('preparation routes require staff sessions and reject foreign writes', async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ['GET', list], ['GET', detail], ['POST', prepare, { operationId, all: true }],
  ]);
  await expectForeignOriginRejected(base, [['POST', prepare]]);
});

test('preparation validates filters, pagination and writes before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidQueries(base, list, ['tab=delivered', 'serviceType=OTHER', 'page=2147483647', 'pageSize=51'], cookie);
  await expectInvalidBodies(base, 'POST', prepare, [
    { operationId: 'not-an-operation', all: true },
    { operationId, all: true, lines: [{ orderItemId: 1, quantity: 1 }] },
    { operationId, lines: [{ orderItemId: 1, quantity: 0 }] },
    { operationId, lines: [{ orderItemId: 1, quantity: 65536 }] },
  ], cookie);
});

test('preparation routes are documented with staff security and duplicate acknowledgement', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(base + '/api-docs.json')).json();
  const queue = openApiStaffOnlyOperations(document, list, ['get']);
  openApiStaffOnlyOperations(document, list + '/{orderId}', ['get']);
  const operation = openApiStaffOnlyOperations(document, list + '/{orderId}/prepare', ['post']).post;
  assert.ok(queue.get.responses[200].content['application/json'].schema.required.includes('pagination'));
  assert.match(operation.responses[409].description, /PREPARATION_ALREADY_PROCESSED/);
  assert.equal((await fetch(base + '/api-docs/')).status, 200);
});
