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
    $queryRaw: async () => [],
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

test('anonymous dining-table reads require a staff session and are never cached', async (context) => {
  const base = await serve(createApp(), context);
  for (const path of ['/api/v1/tables', '/api/v1/tables/1']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 401, path);
    assert.equal((await response.json()).error.code, 'SESSION_REQUIRED', path);
    assert.equal(response.headers.get('cache-control'), 'private, no-store', path);
  }
});

test('foreign-origin dining-table requests are rejected before authentication', async (context) => {
  const base = await serve(createApp(), context);
  for (const headers of [
    { Origin: 'https://outside.example' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ] as Record<string, string>[]) {
    const response = await fetch(base + '/api/v1/tables/1/occupy', {
      method: 'POST',
      headers,
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'ORIGIN_REJECTED');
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

test('dining-table detail rejects invalid identifiers before storage access', async (context) => {
  const base = await serve(createApp(), context);
  for (const id of ['0', '-1', '1e0', '1.0', '+1', '01', 'abc', '2147483648']) {
    const response = await fetch(base + '/api/v1/tables/' + id, {
      headers: { cookie },
    });
    assert.equal(response.status, 400, id);
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', id);
  }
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

test('OpenAPI documents both dining-table read paths, schemas, parameters, security, and errors', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(base + '/api-docs.json')).json();

  const collection = document.paths['/api/v1/tables'];
  assert.ok(collection?.get);
  assert.equal(collection.post, undefined);
  assert.deepEqual(collection.get.security, [{ staffCookie: [] }]);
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
  assert.deepEqual(detail.get.security, [{ staffCookie: [] }]);
  const pathParameter = detail.get.parameters.find(
    (parameter: { in: string; name: string }) =>
      parameter.in === 'path' && parameter.name === 'id',
  );
  assert.equal(pathParameter.schema.minimum, 1);
  assert.equal(pathParameter.schema.maximum, 2147483647);
  for (const status of [400, 401, 403, 404]) {
    assert.ok(detail.get.responses[status], String(status));
  }

  const schemas = JSON.stringify([
    item.properties,
    detail.get.responses,
  ]);
  for (const forbidden of ['coordinate', 'position', 'layout', 'deletedAt', 'deleted_at']) {
    assert.equal(schemas.includes(forbidden), false, forbidden);
  }
});
