import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../src/common/api-error.ts';
import { createApp } from '../src/app.ts';
import { authorizeAnyOf } from '../src/modules/auth/auth.service.ts';
import type { Transaction } from '../src/database/transaction.ts';
import {
  buildDiningTableWhere,
  diningTableDto,
  diningTableOrderBy,
} from '../src/modules/tables/dining-tables.repository.ts';
import {
  createDiningTable,
  patchDiningTable,
} from '../src/modules/tables/dining-tables.schema.ts';
import * as tablesPublic from '../src/modules/tables/tables.public.ts';
import { serve } from './support/http-fixture.ts';

const cookie = 'cafeinn_session=' + 'a'.repeat(64);

function staff(permissions: string[]) {
  return {
    id: 7,
    fullName: 'Floor Staff',
    status: 'ACTIVE',
    deletedAt: null,
    employeeRoles: [
      {
        role: {
          name: 'STAFF',
          rolePermissions: permissions.map((code) => ({ permission: { code } })),
        },
      },
    ],
  };
}

function fakeAuthTx(
  employee: ReturnType<typeof staff> | null,
  overrides: { updatedAt?: Date; expiresAt?: Date } = {},
) {
  const session = employee && {
    employeeId: employee.id,
    updatedAt: overrides.updatedAt ?? new Date(),
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 3_600_000),
    employee,
  };
  const refreshes: Date[] = [];
  const tx = {
    $queryRaw: async () => (employee ? [{ id: employee.id }] : []),
    authSession: {
      findUnique: async () => session,
      update: async ({ data }: { data: { updatedAt: Date } }) => {
        refreshes.push(data.updatedAt);
        return {};
      },
    },
  } as unknown as Transaction;
  return { tx, refreshes };
}

const readTablePermissions = ['tables.manage', 'sales.manage'] as const;

test('authorizeAnyOf accepts either granted permission and refreshes idle activity', async () => {
  for (const granted of readTablePermissions) {
    const { tx, refreshes } = fakeAuthTx(staff(['menu.status', granted]));
    const identity = await authorizeAnyOf(tx, 'a'.repeat(64), readTablePermissions);
    assert.equal(identity.id, 7);
    assert.equal(refreshes.length, 1, granted);
  }
});

test('authorizeAnyOf rejects staff who hold none of the permissions without refreshing idle activity', async () => {
  const { tx, refreshes } = fakeAuthTx(staff(['menu.status']));
  await assert.rejects(
    () => authorizeAnyOf(tx, 'a'.repeat(64), readTablePermissions),
    (error) =>
      error instanceof ApiError && error.status === 403 && error.code === 'FORBIDDEN',
  );
  assert.deepEqual(refreshes, []);
});

test('authorizeAnyOf keeps session validation and idle expiry for any-of checks', async () => {
  const missingSession = fakeAuthTx(null);
  await assert.rejects(
    () => authorizeAnyOf(missingSession.tx, 'a'.repeat(64), readTablePermissions),
    (error) =>
      error instanceof ApiError && error.status === 401 && error.code === 'SESSION_REQUIRED',
  );
  assert.deepEqual(missingSession.refreshes, []);

  await assert.rejects(
    () => authorizeAnyOf(fakeAuthTx(staff(['tables.manage'])).tx, undefined, readTablePermissions),
    (error) =>
      error instanceof ApiError && error.status === 401 && error.code === 'SESSION_REQUIRED',
  );

  const idle = fakeAuthTx(staff(['tables.manage']), {
    updatedAt: new Date(Date.now() - 31 * 60000),
  });
  await assert.rejects(
    () => authorizeAnyOf(idle.tx, 'a'.repeat(64), readTablePermissions),
    (error) =>
      error instanceof ApiError && error.status === 401 && error.code === 'SESSION_REQUIRED',
  );
  assert.deepEqual(idle.refreshes, []);

  const expired = fakeAuthTx(staff(['tables.manage']), {
    expiresAt: new Date(Date.now() - 1000),
  });
  await assert.rejects(
    () => authorizeAnyOf(expired.tx, 'a'.repeat(64), readTablePermissions),
    (error) =>
      error instanceof ApiError && error.status === 401 && error.code === 'SESSION_REQUIRED',
  );
  assert.deepEqual(expired.refreshes, []);
});

test('authorizeAnyOf denies an empty permission list by default', async () => {
  const { tx, refreshes } = fakeAuthTx(staff(['tables.manage', 'sales.manage']));
  await assert.rejects(
    () => authorizeAnyOf(tx, 'a'.repeat(64), []),
    (error) =>
      error instanceof ApiError && error.status === 403 && error.code === 'FORBIDDEN',
  );
  assert.deepEqual(refreshes, []);
});

test('anonymous dining-table requests require a staff session and are never cached', async (context) => {
  const base = await serve(createApp(), context);
  for (const [method, path, body] of [
    ['GET', '/api/v1/tables', undefined],
    ['GET', '/api/v1/tables/1', undefined],
    ['POST', '/api/v1/tables', { areaId: 1, code: 'A1', seats: 4 }],
    ['PATCH', '/api/v1/tables/1', { seats: 6 }],
    ['DELETE', '/api/v1/tables/1', undefined],
    ['POST', '/api/v1/tables/1/occupy', undefined],
    ['POST', '/api/v1/tables/1/release', undefined],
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

test('foreign-origin dining-table requests are rejected before authentication', async (context) => {
  const base = await serve(createApp(), context);
  const headerCases: Record<string, string>[] = [
    { Origin: 'https://outside.example' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Origin: 'https://outside.example', 'content-type': 'application/json' },
  ];
  for (const [method, path] of [
    ['POST', '/api/v1/tables'],
    ['PATCH', '/api/v1/tables/1'],
    ['DELETE', '/api/v1/tables/1'],
    ['POST', '/api/v1/tables/1/occupy'],
    ['POST', '/api/v1/tables/1/release'],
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

test('dining-table list rejects invalid pagination, filter, search, and sort parameters before storage access', async (context) => {
  const base = await serve(createApp(), context);
  for (const query of [
    'page=0',
    'page=1.5',
    'page=1e2',
    'page=1&page=2',
    'pageSize=51',
    'pageSize=0',
    'page=42949674&pageSize=50',
    'areaId=0',
    'areaId=-1',
    'areaId=1.0',
    'areaId=1e3',
    'areaId=abc',
    'areaId=2147483648',
    'areaId=1&areaId=2',
    'status=DELETED',
    'occupancy=FREE',
    'sort=createdAt.asc',
    'sort=name.asc',
    'sort=code.asc&sort=id.asc',
    'search=x&search=y',
    `search=${'A'.repeat(11)}`,
    'unknown=1',
  ]) {
    const response = await fetch(base + '/api/v1/tables?' + query, {
      headers: { cookie },
    });
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', query);
  }
});

test('dining-table item endpoints reject invalid identifiers before storage access', async (context) => {
  const base = await serve(createApp(), context);
  for (const id of ['0', '-1', '1e0', '1.0', '+1', '01', 'abc', '2147483648']) {
    for (const [method, suffix] of [
      ['GET', ''],
      ['PATCH', ''],
      ['DELETE', ''],
      ['POST', '/occupy'],
      ['POST', '/release'],
    ] as const) {
      const response = await fetch(base + '/api/v1/tables/' + id + suffix, {
        method,
        headers: {
          cookie,
          ...(method === 'PATCH' ? { 'content-type': 'application/json' } : {}),
        },
        body: method === 'PATCH' ? JSON.stringify({ seats: 4 }) : undefined,
      });
      assert.equal(response.status, 400, `${method} ${id}${suffix}`);
      assert.equal((await response.json()).error.code, 'INVALID_INPUT', `${method} ${id}${suffix}`);
    }
  }
});

test('dining-table creation rejects invalid, occupancy-bearing, and unknown fields before storage access', async (context) => {
  const base = await serve(createApp(), context);
  for (const body of [
    undefined,
    {},
    { code: 'A1', seats: 4 },
    { areaId: 1, seats: 4 },
    { areaId: 1, code: 'A1' },
    { areaId: 0, code: 'A1', seats: 4 },
    { areaId: -1, code: 'A1', seats: 4 },
    { areaId: 1.5, code: 'A1', seats: 4 },
    { areaId: '1', code: 'A1', seats: 4 },
    { areaId: 2147483648, code: 'A1', seats: 4 },
    { areaId: 1, code: '   ', seats: 4 },
    { areaId: 1, code: 'A'.repeat(11), seats: 4 },
    { areaId: 1, code: 'A1', seats: 0 },
    { areaId: 1, code: 'A1', seats: -2 },
    { areaId: 1, code: 'A1', seats: 256 },
    { areaId: 1, code: 'A1', seats: 2.5 },
    { areaId: 1, code: 'A1', seats: '4' },
    { areaId: 1, code: 'A1', seats: 4, status: 'DELETED' },
    { areaId: 1, code: 'A1', seats: 4, status: null },
    { areaId: 1, code: 'A1', seats: 4, occupancy: 'VACANT' },
    { areaId: 1, code: 'A1', seats: 4, occupancy: 'OCCUPIED' },
    { areaId: 1, code: 'A1', seats: 4, extra: true },
  ]) {
    const response = await fetch(base + '/api/v1/tables', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', JSON.stringify(body));
  }
});

test('dining-table update rejects empty, invalid, occupancy-bearing, and unknown fields before storage access', async (context) => {
  const base = await serve(createApp(), context);
  for (const body of [
    undefined,
    {},
    { areaId: 0 },
    { areaId: 1.5 },
    { areaId: '1' },
    { areaId: 2147483648 },
    { code: '   ' },
    { code: 'A'.repeat(11) },
    { seats: 0 },
    { seats: 256 },
    { seats: 2.5 },
    { seats: '4' },
    { status: 'DELETED' },
    { status: null },
    { occupancy: 'VACANT' },
    { occupancy: 'OCCUPIED' },
    { seats: 4, extra: true },
  ]) {
    const response = await fetch(base + '/api/v1/tables/1', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', JSON.stringify(body));
  }
});

test('dining-table input schemas trim and uppercase codes and default create status without injecting patch defaults', () => {
  assert.deepEqual(
    createDiningTable.parse({ areaId: 2, code: '  a1-b  ', seats: 1 }),
    { areaId: 2, code: 'A1-B', seats: 1, status: 'ACTIVE' },
  );
  assert.deepEqual(
    createDiningTable.parse({
      areaId: 2,
      code: '  ' + 'z'.repeat(10) + '  ',
      seats: 255,
      status: 'INACTIVE',
    }),
    { areaId: 2, code: 'Z'.repeat(10), seats: 255, status: 'INACTIVE' },
  );
  assert.deepEqual(patchDiningTable.parse({ code: '  b2  ' }), { code: 'B2' });
  assert.equal('status' in patchDiningTable.parse({ seats: 4 }), false);
  assert.equal(
    createDiningTable.safeParse({ areaId: 2, code: 'ß'.repeat(10), seats: 4 }).success,
    false,
  );
  assert.equal(patchDiningTable.safeParse({ code: 'ß'.repeat(10) }).success, false);
});

test('dining-table filters, escaped search, DTO mapping, and allowlisted sorts follow the directory contract', () => {
  const where = buildDiningTableWhere({
    search: 'A1%_',
    areaId: 3,
    status: 'ACTIVE',
    occupancy: 'VACANT',
  });
  assert.equal(where.deletedAt, null);
  assert.equal(where.areaId, 3);
  assert.equal(where.status, 'ACTIVE');
  assert.equal(where.occupancy, 'VACANT');
  assert.deepEqual(where.code, { contains: 'A1\\%\\_' });

  const noFilters = buildDiningTableWhere({});
  assert.equal(noFilters.deletedAt, null);
  assert.equal(noFilters.areaId, undefined);
  assert.equal(noFilters.code, undefined);

  const dto = diningTableDto({
    id: 11,
    areaId: 4,
    code: 'A1',
    seats: 2,
    status: 'ACTIVE',
    occupancy: 'OCCUPIED',
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-02T00:00:00.000Z'),
    area: { name: 'Acoustic Hall', status: 'ACTIVE' },
  });
  assert.deepEqual(dto, {
    id: 11,
    areaId: 4,
    areaName: 'Acoustic Hall',
    areaStatus: 'ACTIVE',
    code: 'A1',
    seats: 2,
    status: 'ACTIVE',
    occupancy: 'OCCUPIED',
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-02T00:00:00.000Z'),
  });
  assert.deepEqual(Object.keys(dto), [
    'id',
    'areaId',
    'areaName',
    'areaStatus',
    'code',
    'seats',
    'status',
    'occupancy',
    'createdAt',
    'updatedAt',
  ]);
  assert.equal('area' in dto, false);
  assert.equal('deletedAt' in dto, false);

  assert.deepEqual(diningTableOrderBy('id.asc'), [{ id: 'asc' }]);
  assert.deepEqual(diningTableOrderBy('code.asc'), [{ code: 'asc' }, { id: 'asc' }]);
  assert.deepEqual(diningTableOrderBy('code.desc'), [{ code: 'desc' }, { id: 'asc' }]);
  assert.deepEqual(diningTableOrderBy('seats.asc'), [{ seats: 'asc' }, { id: 'asc' }]);
  assert.deepEqual(diningTableOrderBy('seats.desc'), [{ seats: 'desc' }, { id: 'asc' }]);
});

test('OpenAPI documents dining-table paths, schemas, parameters, security, and errors', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(base + '/api-docs.json')).json();

  const collection = document.paths['/api/v1/tables'];
  assert.ok(collection?.get);
  assert.ok(collection?.post);
  assert.deepEqual(collection.get.security, [{ staffCookie: [] }]);
  assert.deepEqual(collection.post.security, [{ staffCookie: [] }]);
  const createRequest = collection.post.requestBody.content['application/json'].schema;
  assert.deepEqual(createRequest.required.sort(), ['areaId', 'code', 'seats']);
  assert.equal(createRequest.properties.status.default, 'ACTIVE');
  assert.equal(createRequest.properties.seats.minimum, 1);
  assert.equal(createRequest.properties.seats.maximum, 255);
  assert.equal(createRequest.properties.code.minLength, 1);
  assert.equal(createRequest.properties.code.maxLength, 10);
  assert.equal(createRequest.properties.occupancy, undefined);
  assert.equal(createRequest.additionalProperties, false);
  for (const status of [201, 400, 401, 403, 409, 422]) {
    assert.ok(collection.post.responses[status], `POST ${status}`);
  }
  const parameters = Object.fromEntries(
    collection.get.parameters.map((parameter: { name: string; schema: object }) => [
      parameter.name,
      parameter.schema,
    ]),
  );
  assert.deepEqual(Object.keys(parameters).sort(), [
    'areaId',
    'occupancy',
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
  assert.deepEqual(parameters.sort.enum, [
    'id.asc',
    'code.asc',
    'code.desc',
    'seats.asc',
    'seats.desc',
  ]);
  assert.deepEqual(parameters.status.enum, ['ACTIVE', 'INACTIVE']);
  assert.deepEqual(parameters.occupancy.enum, ['VACANT', 'OCCUPIED']);
  assert.equal(parameters.areaId.minimum, 1);
  assert.equal(parameters.areaId.maximum, 2147483647);

  const page = collection.get.responses[200].content['application/json'].schema;
  assert.deepEqual(page.required.sort(), ['items', 'pagination']);
  const item = page.properties.items.items;
  assert.deepEqual(item.required.sort(), [
    'areaId',
    'areaName',
    'areaStatus',
    'code',
    'createdAt',
    'id',
    'occupancy',
    'seats',
    'status',
    'updatedAt',
  ]);
  assert.deepEqual(Object.keys(item.properties).sort(), [
    'areaId',
    'areaName',
    'areaStatus',
    'code',
    'createdAt',
    'id',
    'occupancy',
    'seats',
    'status',
    'updatedAt',
  ]);
  assert.equal(item.properties.area, undefined);
  for (const status of [400, 401, 403]) {
    assert.ok(collection.get.responses[status], String(status));
  }

  const detail = document.paths['/api/v1/tables/{id}'];
  assert.ok(detail?.get);
  assert.ok(detail?.patch);
  assert.ok(detail?.delete);
  assert.deepEqual(detail.get.security, [{ staffCookie: [] }]);
  assert.deepEqual(detail.patch.security, [{ staffCookie: [] }]);
  assert.deepEqual(detail.delete.security, [{ staffCookie: [] }]);
  const patchSchema = detail.patch.requestBody.content['application/json'].schema;
  assert.equal(patchSchema.minProperties, 1);
  assert.equal(patchSchema.additionalProperties, false);
  assert.equal(patchSchema.properties.occupancy, undefined);
  for (const status of [200, 400, 401, 403, 404, 409, 422]) {
    assert.ok(detail.patch.responses[status], `PATCH ${status}`);
  }
  for (const status of [204, 400, 401, 403, 404, 409]) {
    assert.ok(detail.delete.responses[status], `DELETE ${status}`);
  }
  assert.equal(detail.delete.responses[204].content, undefined);
  assert.equal(document.paths['/api/v1/tables/{id}/restore'], undefined);

  const occupy = document.paths['/api/v1/tables/{id}/occupy']?.post;
  assert.ok(occupy);
  assert.deepEqual(occupy.security, [{ staffCookie: [] }]);
  assert.equal(occupy.requestBody, undefined);
  assert.equal(occupy.responses[204]?.content, undefined);
  for (const status of [204, 400, 401, 403, 404, 409, 422]) {
    assert.ok(occupy.responses[status], `POST occupy ${status}`);
  }
  const occupyIdParameter = occupy.parameters.find(
    (parameter: { in: string; name: string }) =>
      parameter.in === 'path' && parameter.name === 'id',
  );
  assert.equal(occupyIdParameter.schema.minimum, 1);
  assert.equal(occupyIdParameter.schema.maximum, 2147483647);

  const release = document.paths['/api/v1/tables/{id}/release']?.post;
  assert.ok(release);
  assert.deepEqual(release.security, [{ staffCookie: [] }]);
  assert.equal(release.requestBody, undefined);
  assert.equal(release.responses[204]?.content, undefined);
  for (const status of [204, 400, 401, 403, 404, 409]) {
    assert.ok(release.responses[status], `POST release ${status}`);
  }
  assert.equal(release.responses[422], undefined);
  const releaseIdParameter = release.parameters.find(
    (parameter: { in: string; name: string }) =>
      parameter.in === 'path' && parameter.name === 'id',
  );
  assert.equal(releaseIdParameter.schema.minimum, 1);
  assert.equal(releaseIdParameter.schema.maximum, 2147483647);

  const areaCollection = document.paths['/api/v1/areas'];
  const areaDetail = document.paths['/api/v1/areas/{id}'];
  assert.ok(areaCollection?.get && areaCollection?.post);
  assert.ok(areaDetail?.get && areaDetail?.patch && areaDetail?.delete);

  for (const operation of [detail.get, detail.patch, detail.delete]) {
    const pathParameter = operation.parameters.find(
      (parameter: { in: string; name: string }) =>
        parameter.in === 'path' && parameter.name === 'id',
    );
    assert.equal(pathParameter.schema.minimum, 1);
    assert.equal(pathParameter.schema.maximum, 2147483647);
  }
  for (const status of [400, 401, 403, 404]) {
    assert.ok(detail.get.responses[status], String(status));
  }

  const schemas = JSON.stringify([
    areaCollection.get.parameters,
    areaCollection.get.responses,
    areaCollection.post.requestBody,
    areaCollection.post.responses,
    areaDetail.get.responses,
    areaDetail.patch.requestBody,
    areaDetail.patch.responses,
    areaDetail.delete.responses,
    collection.get.parameters,
    createRequest,
    patchSchema,
    item.properties,
    collection.post.responses,
    detail.get.responses,
    detail.patch.responses,
    detail.delete.responses,
    occupy.parameters,
    occupy.responses,
    release.parameters,
    release.responses,
  ]);
  for (const forbidden of [
    'coordinate',
    'position',
    'layout',
    'floorPlan',
    'floor_plan',
    'deletedAt',
    'deleted_at',
  ]) {
    assert.equal(schemas.includes(forbidden), false, forbidden);
  }
});

test('tables public order-creation seam locks table context, validates serviceability, occupies idempotently without audit, and exposes no release operation', async () => {
  assert.deepEqual(Object.keys(tablesPublic).sort(), [
    'assertTableServiceable',
    'lockAreas',
    'lockTableContext',
    'occupyTable',
    'requireAcousticArea',
  ]);

  const operations: string[] = [];
  let row: {
    id: number;
    areaId: number;
    code: string;
    seats: number;
    status: 'ACTIVE' | 'INACTIVE';
    occupancy: 'VACANT' | 'OCCUPIED';
    deletedAt: Date | null;
    area: {
      id: number;
      name: string;
      kind: 'REGULAR' | 'ACOUSTIC';
      status: 'ACTIVE' | 'INACTIVE';
      deletedAt: Date | null;
    };
  } | null = {
    id: 12,
    areaId: 3,
    code: 'A1',
    seats: 4,
    status: 'ACTIVE',
    occupancy: 'VACANT',
    deletedAt: null,
    area: {
      id: 3,
      name: 'Main Hall',
      kind: 'REGULAR',
      status: 'ACTIVE',
      deletedAt: null,
    },
  };
  let auditCalls = 0;

  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      operations.push(`lock:${strings.join('?')}:${values[0]}`);
      return [];
    },
    diningTable: {
      findFirst: async () => {
        operations.push('findFirst');
        return row && row.deletedAt === null ? row : null;
      },
      update: async ({ data }: { data: { occupancy: 'OCCUPIED' } }) => {
        operations.push(`update:${data.occupancy}`);
        if (row) row = { ...row, occupancy: data.occupancy };
        return row;
      },
    },
    auditLog: {
      create: async () => {
        auditCalls += 1;
        return {};
      },
    },
  } as unknown as Transaction;

  const context = await tablesPublic.lockTableContext(tx, 12);
  assert.equal(context.id, 12);
  assert.equal(context.area.status, 'ACTIVE');
  assert.equal(context.area.deletedAt, null);
  assert.deepEqual(operations, [
    'lock:SELECT id FROM dining_tables WHERE id = ? FOR UPDATE:12',
    'findFirst',
  ]);

  tablesPublic.assertTableServiceable(context);

  await tablesPublic.occupyTable(tx, 12);
  assert.equal(row?.occupancy, 'OCCUPIED');
  await tablesPublic.occupyTable(tx, 12);
  assert.equal(row?.occupancy, 'OCCUPIED');
  assert.equal(auditCalls, 0);

  assert.throws(
    () =>
      tablesPublic.assertTableServiceable({
        ...context,
        status: 'INACTIVE',
      }),
    (error) =>
      error instanceof ApiError &&
      error.status === 422 &&
      error.code === 'TABLE_UNAVAILABLE',
  );
  assert.throws(
    () =>
      tablesPublic.assertTableServiceable({
        ...context,
        area: { ...context.area, status: 'INACTIVE' },
      }),
    (error) =>
      error instanceof ApiError &&
      error.status === 422 &&
      error.code === 'AREA_UNAVAILABLE',
  );
  assert.throws(
    () =>
      tablesPublic.assertTableServiceable({
        ...context,
        area: { ...context.area, deletedAt: new Date('2026-12-01T00:00:00.000Z') },
      }),
    (error) =>
      error instanceof ApiError &&
      error.status === 422 &&
      error.code === 'AREA_UNAVAILABLE',
  );
  assert.throws(
    () =>
      tablesPublic.assertTableServiceable({
        ...context,
        deletedAt: new Date('2026-12-01T00:00:00.000Z'),
      }),
    (error) =>
      error instanceof ApiError &&
      error.status === 404 &&
      error.code === 'TABLE_NOT_FOUND',
  );

  row = { ...row!, deletedAt: new Date('2026-12-01T00:00:00.000Z') };
  await assert.rejects(
    () => tablesPublic.lockTableContext(tx, 12),
    (error) =>
      error instanceof ApiError &&
      error.status === 404 &&
      error.code === 'TABLE_NOT_FOUND',
  );

  row = null;
  await assert.rejects(
    () => tablesPublic.lockTableContext(tx, 999),
    (error) =>
      error instanceof ApiError &&
      error.status === 404 &&
      error.code === 'TABLE_NOT_FOUND',
  );
});
