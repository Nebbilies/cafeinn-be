import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import type { Prisma } from '../src/generated/prisma/client.ts';
import { auditDetail } from '../src/modules/audit-logs/audit-logs.presenter.ts';
import { serve } from './support/http-fixture.ts';

test('audit HTTP reads require a session, validate queries and prevent caching', async (context) => {
  const server = await serve(createApp(), context);
  const base = server + '/api/v1/audit-logs';
  for (const path of ['', '/1']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }

  const headers = { cookie: 'cafeinn_session=' + 'a'.repeat(64) };
  for (const path of [
    '/9223372036854775808', '/1e1', '/0', '/0001',
    '?page=42949674&pageSize=50', '?pageSize=51', '?action=WRONG',
    '?entityId=9007199254740992', '?entityId=1&entityId=2', '?unknown=1',
    '?from=2026-12-06T12:00:00.0001Z',
    '?from=2026-12-06T12:00:00Z&to=2026-12-06T19:00:00%2B07:00',
  ]) {
    const response = await fetch(base + path, { headers });
    assert.equal(response.status, 400, path);
    assert.equal((await response.json()).error.code, 'INVALID_INPUT', path);
  }

  const { paths } = await (await fetch(server + '/api-docs.json')).json();
  const detail = paths['/api/v1/audit-logs/{id}'].get;
  assert.deepEqual(detail.security, [{ staffCookie: [] }]);
  assert.equal(detail.responses['200'].content['application/json'].schema.properties.id.type, 'string');
  assert.equal(paths['/api/v1/audit-logs'].get.responses['200'].content['application/json'].schema.additionalProperties, false);
});

test('audit details preserve exact IDs and return only approved fields', () => {
  const output = auditDetail({
    id: 9007199254740993n,
    createdAt: new Date('2026-12-06T12:00:00Z'),
    action: 'RECORD_UPDATED',
    employee: null,
    entityType: 'employee',
    entityKey: { id: 35, secret: 'hidden' },
    details: { token: 'hidden', after: { roles: ['ADMIN'], email: 'hidden@example.com' } },
  });
  assert.deepEqual(output, {
    id: '9007199254740993',
    createdAt: '2026-12-06T12:00:00.000Z',
    actor: null,
    action: 'RECORD_UPDATED',
    entityType: 'employee',
    entityId: '35',
    details: { after: { roles: ['ADMIN'] } },
  });
});

test('audit list uses the same predicates for page and count and requires audit.read', async (context) => {
  const client = getPrisma('mysql://user:password@localhost:3306/unused');
  context.after(disconnectDatabase);
  const now = new Date();
  const permissions = [{ permission: { code: 'audit.read' } }];
  const session = {
    employeeId: 1,
    expiresAt: new Date(now.getTime() + 60_000),
    updatedAt: now,
    employee: {
      id: 1, fullName: 'Admin', status: 'ACTIVE', deletedAt: null,
      employeeRoles: [{ role: { name: 'ADMIN', rolePermissions: permissions } }],
    },
  };
  const page = context.mock.fn(async (_args: Prisma.AuditLogFindManyArgs) => []);
  const count = context.mock.fn(async (_args: Prisma.AuditLogCountArgs) => 2);
  const tx = {
    $queryRaw: async () => [],
    authSession: { findUnique: async () => session, update: async () => session },
    auditLog: { findMany: page, count },
  };
  const transaction = context.mock.fn(async (
    work: (transactionClient: typeof tx) => Promise<unknown>,
    _options: { isolationLevel: string },
  ) => work(tx));
  Object.defineProperty(client, '$transaction', { value: transaction, configurable: true });
  const base = await serve(createApp(), context) + '/api/v1/audit-logs';
  const headers = { cookie: 'cafeinn_session=' + 'a'.repeat(64) };

  const response = await fetch(base + '?action=PAYMENT_CONFIRMED&employeeId=1&sort=oldest&page=2', { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    items: [], pagination: { page: 2, pageSize: 10, totalItems: 2, totalPages: 1 },
  });
  assert.deepEqual(transaction.mock.calls[1].arguments[1], { isolationLevel: 'RepeatableRead', timeout: 15000 });
  const [pageArgs] = page.mock.calls[0].arguments;
  assert.deepEqual(pageArgs.orderBy, [{ createdAt: 'asc' }, { id: 'asc' }]);
  assert.equal(pageArgs.where?.action, 'PAYMENT_CONFIRMED');
  assert.equal(pageArgs.where?.employeeId, 1);
  assert.deepEqual(pageArgs.where, count.mock.calls[0].arguments[0].where);

  permissions.length = 0;
  const denied = await fetch(base, { headers });
  assert.equal(denied.status, 403);
  assert.equal(page.mock.callCount(), 1);
});
