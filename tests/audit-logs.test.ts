import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { openApiDocument } from '../src/config/openapi.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import type { Prisma } from '../src/generated/prisma/client.ts';
import { auditDetail } from '../src/modules/audit-logs/audit-logs.presenter.ts';
import { MAX_AUDIT_EXPORT_ROWS } from '../src/modules/audit-logs/constants/audit-logs.constants.ts';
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
  const detailSchema = detail.responses['200'].content['application/json'].schema.properties;
  assert.equal(detailSchema.id.type, 'string');
  assert.equal(detailSchema.details.properties.oldExpectedCheckout.type, 'string');
  assert.equal(detailSchema.details.properties.newRentalId.type, 'integer');
  assert.equal(detailSchema.details.properties.tableId.type, 'integer');
  assert.equal(detailSchema.details.properties.areaId.type, 'integer');
  assert.equal(detailSchema.details.properties.code.type, 'string');
  assert.deepEqual(detailSchema.related.required, ['orderIds', 'transactionIds', 'shiftIds']);
  assert.equal(paths['/api/v1/audit-logs'].get.responses['200'].content['application/json'].schema.additionalProperties, false);
});

test('room audit details expose only the fields approved for each action', () => {
  const row = {
    id: 453n,
    createdAt: new Date('2026-12-06T12:00:00Z'),
    employee: null,
    entityType: 'RoomRental',
    entityKey: { id: 7 },
  };
  const extension = {
    oldExpectedCheckout: '2026-12-06T12:00:00.000Z',
    newExpectedCheckout: '2026-12-06T13:00:00.000Z',
  };
  const move = { oldRentalId: 6, newRentalId: 7, oldRoomId: 2, newRoomId: 3, orderId: 111, reason: 'Quiet room' };
  const details = { ...extension, ...move, email: 'hidden@example.test', token: 'hidden' };
  assert.deepEqual(auditDetail({ ...row, action: 'ROOM_EXTENDED', details }).details, { ...extension, reason: 'Quiet room' });
  assert.deepEqual(auditDetail({ ...row, action: 'ROOM_MOVED', details }).details, move);
  assert.equal(auditDetail({ ...row, action: 'RECORD_UPDATED', details }).details, null);

  const catalogueMove = { from_rental_id: 6, to_rental_id: 7, from_room_id: 2, to_room_id: 3, order_id: 111 };
  const catalogueExtension = { previous_expected_checkout_at: extension.oldExpectedCheckout, expected_checkout_at: extension.newExpectedCheckout };
  assert.deepEqual(auditDetail({ ...row, action: 'ROOM_MOVED', details: catalogueMove }).details, catalogueMove);
  assert.deepEqual(auditDetail({ ...row, action: 'ROOM_EXTENDED', details: catalogueExtension }).details, catalogueExtension);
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

test('service-area audit details preserve approved fields and soft-delete timestamps', () => {
  const baseRow = {
    id: 501n,
    createdAt: new Date('2026-12-06T12:00:00Z'),
    employee: { id: 2, fullName: 'Admin' },
    entityType: 'service_areas',
    entityKey: { id: 9 },
  };
  assert.deepEqual(
    auditDetail({
      ...baseRow,
      action: 'RECORD_CREATED',
      details: {
        after: { name: 'Acoustic Hall', kind: 'ACOUSTIC', status: 'ACTIVE' },
        token: 'hidden',
      },
    }).details,
    { after: { name: 'Acoustic Hall', kind: 'ACOUSTIC', status: 'ACTIVE' } },
  );
  assert.deepEqual(
    auditDetail({
      ...baseRow,
      action: 'RECORD_UPDATED',
      details: {
        before: { name: 'Acoustic Hall', kind: 'ACOUSTIC', status: 'ACTIVE' },
        after: { name: 'Quiet Hall', kind: 'REGULAR', status: 'INACTIVE' },
      },
    }).details,
    {
      before: { name: 'Acoustic Hall', kind: 'ACOUSTIC', status: 'ACTIVE' },
      after: { name: 'Quiet Hall', kind: 'REGULAR', status: 'INACTIVE' },
    },
  );
  assert.deepEqual(
    auditDetail({
      ...baseRow,
      action: 'RECORD_SOFT_DELETED',
      details: {
        before: { name: 'Quiet Hall', kind: 'REGULAR', status: 'INACTIVE', deleted_at: null },
        after: {
          name: 'Quiet Hall',
          kind: 'REGULAR',
          status: 'INACTIVE',
          deleted_at: '2026-12-06T12:30:00.000Z',
        },
        secret: 'hidden',
      },
    }).details,
    {
      before: { name: 'Quiet Hall', kind: 'REGULAR', status: 'INACTIVE', deleted_at: null },
      after: {
        name: 'Quiet Hall',
        kind: 'REGULAR',
        status: 'INACTIVE',
        deleted_at: '2026-12-06T12:30:00.000Z',
      },
    },
  );
});

test('dining-table audit details preserve approved fields and soft-delete timestamps', () => {
  const baseRow = {
    id: 502n,
    createdAt: new Date('2026-12-06T12:00:00Z'),
    employee: { id: 2, fullName: 'Admin' },
    entityType: 'dining_tables',
    entityKey: { id: 14 },
  };
  assert.deepEqual(
    auditDetail({
      ...baseRow,
      action: 'RECORD_CREATED',
      details: {
        after: { areaId: 3, code: 'A1', seats: 4, status: 'ACTIVE', occupancy: 'VACANT' },
        token: 'hidden',
      },
    }).details,
    { after: { areaId: 3, code: 'A1', seats: 4, status: 'ACTIVE', occupancy: 'VACANT' } },
  );
  assert.deepEqual(
    auditDetail({
      ...baseRow,
      action: 'RECORD_UPDATED',
      details: {
        before: { areaId: 3, code: 'A1', seats: 4, status: 'ACTIVE', occupancy: 'VACANT' },
        after: { areaId: 5, code: 'B2', seats: 6, status: 'INACTIVE', occupancy: 'VACANT' },
      },
    }).details,
    {
      before: { areaId: 3, code: 'A1', seats: 4, status: 'ACTIVE', occupancy: 'VACANT' },
      after: { areaId: 5, code: 'B2', seats: 6, status: 'INACTIVE', occupancy: 'VACANT' },
    },
  );
  assert.deepEqual(
    auditDetail({
      ...baseRow,
      action: 'RECORD_SOFT_DELETED',
      details: {
        before: {
          areaId: 5,
          code: 'B2',
          seats: 6,
          status: 'ACTIVE',
          occupancy: 'VACANT',
          deleted_at: null,
        },
        after: {
          areaId: 5,
          code: 'B2',
          seats: 6,
          status: 'INACTIVE',
          occupancy: 'VACANT',
          deleted_at: '2026-12-06T12:30:00.000Z',
        },
        secret: 'hidden',
      },
    }).details,
    {
      before: {
        areaId: 5,
        code: 'B2',
        seats: 6,
        status: 'ACTIVE',
        occupancy: 'VACANT',
        deleted_at: null,
      },
      after: {
        areaId: 5,
        code: 'B2',
        seats: 6,
        status: 'INACTIVE',
        occupancy: 'VACANT',
        deleted_at: '2026-12-06T12:30:00.000Z',
      },
    },
  );
  assert.deepEqual(
    auditDetail({
      ...baseRow,
      action: 'TABLE_RELEASED',
      details: {
        tableId: 14,
        areaId: 5,
        code: 'B2',
        before: { occupancy: 'OCCUPIED' },
        after: { occupancy: 'VACANT' },
        secret: 'hidden',
      },
    }),
    {
      id: '502',
      createdAt: '2026-12-06T12:00:00.000Z',
      actor: { id: 2, fullName: 'Admin' },
      action: 'TABLE_RELEASED',
      entityType: 'dining_tables',
      entityId: '14',
      details: {
        tableId: 14,
        areaId: 5,
        code: 'B2',
        before: { occupancy: 'OCCUPIED' },
        after: { occupancy: 'VACANT' },
      },
    },
  );

  const detailSchema = openApiDocument.paths['/api/v1/audit-logs/{id}'].get.responses[200]
    .content['application/json'].schema as unknown as {
    properties: {
      details: {
        anyOf?: { properties?: { before?: { properties?: { name?: { maxLength?: number } } }; after?: { properties?: { name?: { maxLength?: number } } } } }[];
        properties?: { before?: { properties?: { name?: { maxLength?: number } } }; after?: { properties?: { name?: { maxLength?: number } } } };
      };
    };
  };
  const detailsProps =
    detailSchema.properties.details.properties ??
    detailSchema.properties.details.anyOf?.find((variant) => variant.properties)?.properties;
  assert.equal(detailsProps?.before?.properties?.name?.maxLength, 150);
  assert.equal(detailsProps?.after?.properties?.name?.maxLength, 150);
});

test('audit reads and exports honor the same filters and export writes only its own event', async (context) => {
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
  const exportRow = {
    id: 9007199254740993n,
    createdAt: new Date('2026-12-06T12:00:00Z'),
    action: 'PAYMENT_CONFIRMED',
    employee: { id: 1, fullName: '=1+1' },
    entityType: 'PaymentTransaction',
    entityKey: { id: 35, secret: 'hidden' },
  };
  let exportRows = [exportRow];
  let failAudit = false;
  const page = context.mock.fn(async (args: Prisma.AuditLogFindManyArgs) => {
    if (args.take === MAX_AUDIT_EXPORT_ROWS + 1) return exportRows;
    return [];
  });
  const count = context.mock.fn(async (_args: Prisma.AuditLogCountArgs) => 2);
  const createAudit = context.mock.fn(async (_args: Prisma.AuditLogCreateArgs) => {
    if (failAudit) throw new Error('Audit unavailable');
    return exportRow;
  });
  const tx = {
    $queryRaw: async () => [{ id: session.employeeId }],
    authSession: { findUnique: async () => session, update: async () => session },
    auditLog: { findMany: page, count, create: createAudit },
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

  const exportUrl = base + '/export?action=PAYMENT_CONFIRMED&employeeId=1&sort=oldest';
  const download = await fetch(exportUrl, { headers });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'text/csv; charset=utf-8');
  const csv = await download.text();
  assert.ok(csv.includes('"9007199254740993"'));
  assert.ok(csv.includes('"\'=1+1"'));
  assert.ok(!csv.includes('hidden'));
  assert.deepEqual(page.mock.calls[1].arguments[0].where, pageArgs.where);
  assert.deepEqual(createAudit.mock.calls[0].arguments[0].data, {
    action: 'REPORT_EXPORTED', employeeId: 1, entityType: 'AuditLogExport',
    details: { format: 'csv', rowCount: 1, filters: { action: 'PAYMENT_CONFIRMED', employeeId: '1', sort: 'oldest' } },
  });

  const head = await fetch(exportUrl, { method: 'HEAD', headers });
  assert.equal(head.status, 200);
  assert.equal(createAudit.mock.callCount(), 1);

  exportRows = Array.from({ length: MAX_AUDIT_EXPORT_ROWS + 1 }, () => exportRow);
  const oversized = await fetch(exportUrl, { headers });
  assert.equal(oversized.status, 422);
  assert.equal(createAudit.mock.callCount(), 1);

  exportRows = [exportRow];
  failAudit = true;
  const failing = await fetch(exportUrl, { headers });
  assert.equal(failing.status, 500);
  assert.equal(failing.headers.get('content-disposition'), null);

  permissions.length = 0;
  const readCount = page.mock.callCount();
  for (const url of [base, exportUrl]) {
    const denied = await fetch(url, { headers });
    assert.equal(denied.status, 403);
  }
  assert.equal(page.mock.callCount(), readCount);
});
