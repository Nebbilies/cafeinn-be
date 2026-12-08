import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import {
  buildServiceAreaWhere,
  serviceAreaDto,
  serviceAreaOrderBy,
} from '../src/modules/tables/service-areas.repository.ts';
import { serve } from './support/http-fixture.ts';

test('anonymous area requests require a staff session and are never cached', async (context) => {
  const base = await serve(createApp(), context);
  for (const [method, path, body] of [
    ['GET', '/api/v1/areas', undefined],
    ['GET', '/api/v1/areas/1', undefined],
    ['POST', '/api/v1/areas', { name: 'Patio', kind: 'REGULAR' }],
    ['PATCH', '/api/v1/areas/1', { name: 'Patio' }],
    ['DELETE', '/api/v1/areas/1', undefined],
  ] as const) {
    const response = await fetch(base + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(response.status, 401, `${method} ${path}`);
    assert.equal((await response.json()).error.code, 'SESSION_REQUIRED', `${method} ${path}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store', `${method} ${path}`);
  }
});

test('area mutating endpoints reject foreign origins before authentication and validation', async (context) => {
  const base = await serve(createApp(), context);
  const headerCases: Record<string, string>[] = [
    { Origin: 'https://outside.example' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Origin: 'https://outside.example', 'content-type': 'application/json' },
  ];
  for (const [method, path] of [
    ['POST', '/api/v1/areas'],
    ['PATCH', '/api/v1/areas/1'],
    ['DELETE', '/api/v1/areas/1'],
  ] as const) {
    for (const headers of headerCases) {
      const response = await fetch(base + path, {
        method,
        headers,
        body: headers['content-type'] ? JSON.stringify({}) : undefined,
      });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal((await response.json()).error.code, 'ORIGIN_REJECTED', `${method} ${path}`);
    }
  }
});

test('area list rejects invalid pagination, filter, and sort parameters before storage access', async (context) => {
  const base = await serve(createApp(), context);
  const cookie = 'cafeinn_session=' + 'a'.repeat(64);
  for (const query of [
    'page=0',
    'page=1.5',
    'page=1e2',
    'page=1&page=2',
    'pageSize=51',
    'pageSize=0',
    'page=42949674&pageSize=50',
    'kind=VIP',
    'status=DELETED',
    'sort=createdAt.asc',
    'sort=name.asc&sort=id.asc',
    'search=x&search=y',
    `search=${'a'.repeat(101)}`,
    'unknown=1',
  ]) {
    const response = await fetch(base + '/api/v1/areas?' + query, { headers: { cookie } });
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', query);
  }
});

test('area detail rejects invalid identifiers before storage access', async (context) => {
  const base = await serve(createApp(), context);
  const cookie = 'cafeinn_session=' + 'a'.repeat(64);
  for (const id of ['0', '-1', '1e0', '1.0', '+1', '01', 'abc', '2147483648']) {
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const response = await fetch(base + '/api/v1/areas/' + id, {
        method,
        headers: {
          cookie,
          ...(method === 'PATCH' ? { 'content-type': 'application/json' } : {}),
        },
        body: method === 'PATCH' ? JSON.stringify({ name: 'Patio' }) : undefined,
      });
      assert.equal(response.status, 400, `${method} ${id}`);
      assert.equal((await response.json()).error.code, 'INVALID_INPUT', `${method} ${id}`);
    }
  }
});

test('area creation rejects invalid bodies before storage access', async (context) => {
  const base = await serve(createApp(), context);
  const cookie = 'cafeinn_session=' + 'a'.repeat(64);
  for (const body of [
    undefined,
    {},
    { name: 'Patio' },
    { kind: 'REGULAR' },
    { name: '   ', kind: 'REGULAR' },
    { name: 'a'.repeat(101), kind: 'REGULAR' },
    { name: 'Patio', kind: 'VIP' },
    { name: 'Patio', kind: 'REGULAR', status: 'DELETED' },
    { name: 'Patio', kind: 'REGULAR', status: null },
    { name: 'Patio', kind: 'REGULAR', extra: true },
  ]) {
    const response = await fetch(base + '/api/v1/areas', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 400, String(body));
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', String(body));
  }
});

test('area update rejects empty and invalid bodies before storage access', async (context) => {
  const base = await serve(createApp(), context);
  const cookie = 'cafeinn_session=' + 'a'.repeat(64);
  for (const body of [
    undefined,
    {},
    { name: '   ' },
    { name: 'a'.repeat(101) },
    { kind: 'VIP' },
    { status: 'DELETED' },
    { status: null },
    { name: 'Patio', extra: true },
  ]) {
    const response = await fetch(base + '/api/v1/areas/1', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 400, String(body));
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', String(body));
  }
});

test('area filters, escaped search, DTO mapping, and allowlisted sorts follow the directory contract', () => {
  const where = buildServiceAreaWhere({
    search: '100%_Acoustic',
    kind: 'ACOUSTIC',
    status: 'ACTIVE',
  });
  assert.equal(where.deletedAt, null);
  assert.equal(where.kind, 'ACOUSTIC');
  assert.equal(where.status, 'ACTIVE');
  assert.deepEqual(where.name, { contains: '100\\%\\_Acoustic' });

  const dto = serviceAreaDto({
    id: 4,
    name: 'Acoustic Hall',
    kind: 'ACOUSTIC',
    status: 'INACTIVE',
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-02T00:00:00.000Z'),
    _count: { diningTables: 3 },
  });
  assert.deepEqual(Object.keys(dto).sort(), [
    'createdAt',
    'id',
    'kind',
    'name',
    'status',
    'tableCount',
    'updatedAt',
  ]);
  assert.equal(dto.tableCount, 3);
  assert.equal('deletedAt' in dto, false);

  assert.deepEqual(serviceAreaOrderBy('id.asc'), [{ id: 'asc' }]);
  assert.deepEqual(serviceAreaOrderBy('name.asc'), [
    { name: 'asc' },
    { id: 'asc' },
  ]);
  assert.deepEqual(serviceAreaOrderBy('name.desc'), [
    { name: 'desc' },
    { id: 'asc' },
  ]);
});

test('OpenAPI documents area paths, schemas, parameters, and security', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(base + '/api-docs.json')).json();

  const collection = document.paths['/api/v1/areas'];
  assert.ok(collection?.get);
  assert.ok(collection?.post);
  assert.deepEqual(collection.post.security, [{ staffCookie: [] }]);
  const createRequest = collection.post.requestBody.content['application/json'].schema;
  assert.deepEqual(createRequest.required.sort(), ['kind', 'name']);
  assert.equal(createRequest.properties.status.default, 'ACTIVE');
  assert.equal(createRequest.additionalProperties, false);
  for (const status of [201, 400, 401, 403, 409]) {
    assert.ok(collection.post.responses[status], `POST ${status}`);
  }
  assert.deepEqual(collection.get.security, [{ staffCookie: [] }]);
  const parameters = Object.fromEntries(
    collection.get.parameters.map((parameter: { name: string; schema: object }) => [
      parameter.name,
      parameter.schema,
    ]),
  );
  assert.deepEqual(Object.keys(parameters).sort(), [
    'kind',
    'page',
    'pageSize',
    'search',
    'sort',
    'status',
  ]);
  assert.equal(parameters.page.default, 1);
  assert.equal(parameters.pageSize.default, 10);
  assert.equal(parameters.pageSize.maximum, 50);
  assert.equal(parameters.sort.default, 'id.asc');
  assert.deepEqual(parameters.kind.enum, ['REGULAR', 'ACOUSTIC']);
  assert.deepEqual(parameters.status.enum, ['ACTIVE', 'INACTIVE']);

  const page = collection.get.responses[200].content['application/json'].schema;
  assert.deepEqual(page.required.sort(), ['items', 'pagination']);
  const item = page.properties.items.items;
  assert.deepEqual(item.required.sort(), [
    'createdAt',
    'id',
    'kind',
    'name',
    'status',
    'tableCount',
    'updatedAt',
  ]);
  assert.equal(item.properties.tableCount.type, 'integer');
  assert.deepEqual(Object.keys(page.properties.items.items.properties).sort(), [
    'createdAt',
    'id',
    'kind',
    'name',
    'status',
    'tableCount',
    'updatedAt',
  ]);
  for (const status of [400, 401]) assert.ok(collection.get.responses[status], String(status));

  const detail = document.paths['/api/v1/areas/{id}'];
  assert.ok(detail?.get);
  assert.ok(detail?.patch);
  assert.ok(detail?.delete);
  assert.deepEqual(detail.get.security, [{ staffCookie: [] }]);
  assert.deepEqual(detail.patch.security, [{ staffCookie: [] }]);
  assert.deepEqual(detail.delete.security, [{ staffCookie: [] }]);
  const patchSchema = detail.patch.requestBody.content['application/json'].schema;
  assert.equal(patchSchema.minProperties, 1);
  assert.equal(patchSchema.additionalProperties, false);
  for (const status of [200, 400, 401, 403, 404, 409]) {
    assert.ok(detail.patch.responses[status], `PATCH ${status}`);
  }
  for (const status of [204, 400, 401, 403, 404, 409]) {
    assert.ok(detail.delete.responses[status], `DELETE ${status}`);
  }
  assert.equal(detail.delete.responses[204].content, undefined);
  assert.equal(document.paths['/api/v1/areas/{id}/restore'], undefined);
  const pathParameter = detail.get.parameters.find(
    (parameter: { in: string; name: string }) =>
      parameter.in === 'path' && parameter.name === 'id',
  );
  assert.equal(pathParameter.schema.minimum, 1);
  assert.equal(pathParameter.schema.maximum, 2147483647);
  for (const status of [400, 401, 404]) assert.ok(detail.get.responses[status], String(status));

  assert.equal(document.paths['/api/v1/areas/options'], undefined);
  assert.ok(document.tags.some((tag: { name: string }) => tag.name === 'Tables'));
});
