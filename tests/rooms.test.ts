import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { ApiError } from '../src/common/api-error.ts';
import {
  type MaintenanceNotificationFailure,
  notifyMaintenanceCustomers,
} from '../src/modules/rooms/rooms-notifier.ts';
import { resolveEffectiveRoundingMinutes } from '../src/modules/rooms/rooms.public.ts';
import {
  amenitiesFilterWhere,
  buildStudyRoomWhere,
  studyRoomDto,
  studyRoomOrderBy,
} from '../src/modules/rooms/rooms.repository.ts';
import {
  createStudyRoom,
  enterMaintenanceBody,
  parseRoundingMinutesSetting,
  patchStudyRoom,
} from '../src/modules/rooms/rooms.schema.ts';
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidQueries,
  expectStaffSessionRequired,
  openApiParameters,
  openApiStaffOnlyOperations,
} from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const VALID_COOKIE = 'cafeinn_session=' + 'b'.repeat(64);

test('anonymous room requests require a staff session and set private no-store', async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ['GET', '/api/v1/rooms', undefined],
    ['GET', '/api/v1/rooms/1', undefined],
    [
      'POST',
      '/api/v1/rooms',
      {
        code: 'R101',
        name: 'Quiet Study',
        capacity: 4,
        hourlyRate: 50_000,
        minimumDurationMinutes: 60,
      },
    ],
    ['PATCH', '/api/v1/rooms/1', { name: 'Updated' }],
    ['DELETE', '/api/v1/rooms/1', undefined],
    ['GET', '/api/v1/rooms/1/maintenance-impact', undefined],
    ['POST', '/api/v1/rooms/1/enter-maintenance', { resolutions: [] }],
    ['POST', '/api/v1/rooms/1/exit-maintenance', undefined],
  ] as const);
});

test('room mutating endpoints reject foreign origins before authentication and validation', async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [
    ['POST', '/api/v1/rooms'],
    ['PATCH', '/api/v1/rooms/1'],
    ['DELETE', '/api/v1/rooms/1'],
    ['POST', '/api/v1/rooms/1/enter-maintenance'],
    ['POST', '/api/v1/rooms/1/exit-maintenance'],
  ]);
});

test('room list and maintenance-impact reject invalid query parameters before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidQueries(
    base,
    '/api/v1/rooms',
    [
      'page=0',
      'pageSize=51',
      'status=INACTIVE',
      'sort=createdAt.asc',
      `search=${'a'.repeat(51)}`,
      'unknown=1',
    ],
    VALID_COOKIE,
  );
  await expectInvalidQueries(
    base,
    '/api/v1/rooms/1/maintenance-impact',
    [
      'windowStart=2026-12-20T10:00:00.000Z&windowEnd=2026-12-20T12:00:00.000Z',
      'extra=1',
    ],
    VALID_COOKIE,
  );
});

test('room create, patch, and enter-maintenance reject invalid bodies before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    'POST',
    '/api/v1/rooms',
    [
      {},
      { code: '  ', name: 'A', capacity: 2, hourlyRate: 10, minimumDurationMinutes: 30 },
      { code: 'A'.repeat(11), name: 'A', capacity: 2, hourlyRate: 10, minimumDurationMinutes: 30 },
      { code: 'R1', name: 'A', capacity: 0, hourlyRate: 10, minimumDurationMinutes: 30 },
      { code: 'R1', name: 'A', capacity: 256, hourlyRate: 10, minimumDurationMinutes: 30 },
      { code: 'R1', name: 'A', capacity: 2, hourlyRate: -1, minimumDurationMinutes: 30 },
      { code: 'R1', name: 'A', capacity: 2, hourlyRate: 10, minimumDurationMinutes: 0 },
      { code: 'R1', name: 'A', capacity: 2, hourlyRate: 10, minimumDurationMinutes: 65_536 },
      { code: 'R1', name: 'A', capacity: 2, hourlyRate: 10, minimumDurationMinutes: 30, extra: 1 },
      { code: 'R1', name: 'A', capacity: 2, hourlyRate: 10, minimumDurationMinutes: 30, amenities: 'a'.repeat(201) },
      { code: 'R1', name: 'A', capacity: 2, hourlyRate: 10, minimumDurationMinutes: 30, amenities: 42 },
    ],
    VALID_COOKIE,
  );

  await expectInvalidBodies(
    base,
    'PATCH',
    '/api/v1/rooms/1',
    [
      {},
      { status: 'MAINTENANCE' },
      { extra: true },
      { amenities: 'a'.repeat(201) },
      { amenities: 42 },
    ],
    VALID_COOKIE,
  );

  await expectInvalidBodies(
    base,
    'POST',
    '/api/v1/rooms/1/enter-maintenance',
    [{
      windowStart: '2026-12-20T10:00:00.000Z',
      windowEnd: '2026-12-20T12:00:00.000Z',
      resolutions: [],
    }],
    VALID_COOKIE,
  );

  // Transfer to source room itself is rejected before DB access
  const selfTransfer = await fetch(`${base}/api/v1/rooms/7/enter-maintenance`, {
    method: 'POST',
    headers: { cookie: VALID_COOKIE, 'content-type': 'application/json' },
    body: JSON.stringify({
      resolutions: [{ bookingId: 1, action: 'TRANSFER', targetRoomId: 7 }],
    }),
  });
  assert.equal(selfTransfer.status, 400);
  assert.equal((await selfTransfer.json()).error.code, 'INVALID_INPUT');

  // Duplicate booking IDs in resolutions are rejected
  assert.equal(
    enterMaintenanceBody.safeParse({
      resolutions: [
        { bookingId: 5, action: 'CANCEL', reason: 'Maintenance' },
        { bookingId: 5, action: 'CANCEL', reason: 'Duplicate' },
      ],
    }).success,
    false,
  );

  // Unknown room subpath falls through to shared 404 NOT_FOUND
  const unknown = await fetch(`${base}/api/v1/rooms/1/unknown-action`, {
    headers: { cookie: VALID_COOKIE },
  });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, 'NOT_FOUND');
});

test('room create and edit validate amenities as trimmed free text up to 200 characters', () => {
  const base = {
    code: 'R1',
    name: 'A',
    capacity: 2,
    hourlyRate: 10,
    minimumDurationMinutes: 30,
  };
  assert.equal(
    createStudyRoom.parse({ ...base, amenities: '  WiFi, Projector  ' }).amenities,
    'WiFi, Projector',
  );
  assert.equal(createStudyRoom.parse(base).amenities, undefined);
  assert.equal(createStudyRoom.parse({ ...base, amenities: null }).amenities, null);
  // An empty edit is accepted and clears the stored value in the data layer.
  assert.equal(patchStudyRoom.parse({ amenities: '' }).amenities, '');
  assert.equal(patchStudyRoom.parse({ amenities: null }).amenities, null);
  assert.equal(patchStudyRoom.parse({ amenities: 'WiFi' }).amenities, 'WiFi');
  for (const amenities of ['a'.repeat(201), 42, ['WiFi']]) {
    assert.equal(
      createStudyRoom.safeParse({ ...base, amenities }).success,
      false,
      String(amenities),
    );
  }
});

test('room DTO excludes deletedAt, LIKE search escapes wildcards, and sort appends id tie-breaker', () => {
  const now = new Date('2026-12-10T00:00:00.000Z');
  const dto = studyRoomDto({
    id: 3,
    code: 'R101',
    name: 'Focus Pod',
    capacity: 6,
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
    amenities: 'WiFi, Projector',
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  });
  assert.equal(dto.amenities, 'WiFi, Projector');
  assert.deepEqual(Object.keys(dto).sort((a, b) => a.localeCompare(b)), [
    'amenities',
    'capacity',
    'code',
    'createdAt',
    'hourlyRate',
    'id',
    'minimumDurationMinutes',
    'name',
    'status',
    'updatedAt',
  ]);
  assert.deepEqual(
    buildStudyRoomWhere({ search: String.raw`50%_\a`, status: 'ACTIVE' }),
    {
      deletedAt: null,
      status: 'ACTIVE',
      OR: [
        { code: { contains: String.raw`50\%\_\\a` } },
        { name: { contains: String.raw`50\%\_\\a` } },
      ],
    },
  );
  assert.deepEqual(studyRoomOrderBy('hourlyRate.desc'), [
    { hourlyRate: 'desc' },
    { id: 'asc' },
  ]);
  // Every amenity term becomes its own required condition, and wildcards match literally.
  assert.deepEqual(amenitiesFilterWhere(['wifi', 'Projector']), {
    AND: [
      { amenities: { contains: 'wifi' } },
      { amenities: { contains: 'Projector' } },
    ],
  });
  assert.deepEqual(amenitiesFilterWhere([String.raw`50%_\a`]), {
    AND: [{ amenities: { contains: String.raw`50\%\_\\a` } }],
  });
  assert.deepEqual(amenitiesFilterWhere([]), {});
  assert.deepEqual(amenitiesFilterWhere(undefined), {});
});

test('rounding policy parser and precedence enforce positive uint16 and 15-minute fallback', () => {
  assert.equal(parseRoundingMinutesSetting(' 30 '), 30);
  assert.equal(
    resolveEffectiveRoundingMinutes({ globalValue: null, roomValue: null }),
    15,
  );
  assert.equal(
    resolveEffectiveRoundingMinutes({ globalValue: '30', roomValue: null }),
    30,
  );
  assert.equal(
    resolveEffectiveRoundingMinutes({ globalValue: '30', roomValue: '10' }),
    10,
  );
  for (const invalid of ['0', '-5', '15.5', 'abc', '65536', '']) {
    assert.throws(
      () => parseRoundingMinutesSetting(invalid),
      (error) =>
        error instanceof ApiError &&
        error.status === 500 &&
        error.code === 'ROOM_POLICY_INVALID',
    );
  }
});

test('maintenance notifier deduplicates by email, skips missing email, and logs per-recipient failures', async () => {
  const sent: { to: string; subject: string; text: string }[] = [];
  const failures: MaintenanceNotificationFailure[] = [];
  const start = new Date('2026-12-20T10:00:00.000Z');
  const end = new Date('2026-12-20T12:00:00.000Z');

  await notifyMaintenanceCustomers(
    4,
    [
      {
        kind: 'TRANSFER',
        bookingId: 11,
        recipient: 'Alice@Example.com',
        sourceRoomCode: 'R1',
        sourceRoomName: 'Room One',
        targetRoomCode: 'R2',
        targetRoomName: 'Room Two',
        expectedCheckinAt: start,
        expectedCheckoutAt: end,
      },
      {
        kind: 'CANCEL',
        bookingId: 12,
        recipient: 'alice@example.com',
        sourceRoomCode: 'R1',
        sourceRoomName: 'Room One',
        reason: 'Electrical work',
        expectedCheckinAt: start,
        expectedCheckoutAt: end,
      },
      {
        kind: 'CANCEL',
        bookingId: 13,
        recipient: null,
        sourceRoomCode: 'R1',
        sourceRoomName: 'Room One',
        reason: 'Walk-in phone only',
        expectedCheckinAt: start,
        expectedCheckoutAt: end,
      },
      {
        kind: 'CANCEL',
        bookingId: 14,
        recipient: 'fail@example.com',
        sourceRoomCode: 'R1',
        sourceRoomName: 'Room One',
        reason: 'Plumbing',
        expectedCheckinAt: start,
        expectedCheckoutAt: end,
      },
    ],
    (mail) => {
      if (mail.to === 'fail@example.com') {
        return Promise.reject(new TypeError('SMTP offline'));
      }
      sent.push(mail);
      return Promise.resolve();
    },
    (failure) => failures.push(failure),
  );

  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.to, 'Alice@Example.com');
  assert.match(sent[0]?.text ?? '', /R1.*R2/);
  assert.match(sent[0]?.text ?? '', /Electrical work/);

  assert.deepEqual(failures, [
    {
      roomId: 4,
      bookingIds: [14],
      resolution: 'CANCEL',
      errorClass: 'TypeError',
    },
  ]);
});

test('OpenAPI documents all study-room endpoints with staff cookie security and parameters', async (context) => {
  const base = await serve(createApp(), context);
  const docsResponse = await fetch(`${base}/api-docs.json`);
  assert.equal(docsResponse.status, 200);
  const document = await docsResponse.json();

  assert.ok(document.paths['/api/v1/rooms']?.get);
  assert.ok(document.paths['/api/v1/rooms']?.post);
  const roomDetail = openApiStaffOnlyOperations(document, '/api/v1/rooms/{id}');
  assert.ok(document.paths['/api/v1/rooms/{id}/maintenance-impact']?.get);
  assert.ok(document.paths['/api/v1/rooms/{id}/enter-maintenance']?.post);
  assert.ok(document.paths['/api/v1/rooms/{id}/exit-maintenance']?.post);

  const listParams = openApiParameters(document.paths['/api/v1/rooms'].get);
  assert.ok(listParams.search);
  assert.ok(listParams.status);
  assert.ok(listParams.sort);

  // Amenities appear on both the room write contract and the room response.
  const createRoomSchema =
    document.paths['/api/v1/rooms'].post.requestBody.content['application/json'].schema;
  assert.ok(createRoomSchema.properties.amenities);
  const roomResponseSchema =
    document.paths['/api/v1/rooms'].post.responses['201'].content['application/json'].schema;
  assert.equal(roomResponseSchema.properties.amenities.type, 'string');
  assert.equal(roomResponseSchema.properties.amenities.nullable, true);
  assert.equal(roomResponseSchema.properties.amenities.maxLength, 200);

  const impact = document.paths['/api/v1/rooms/{id}/maintenance-impact'].get;
  assert.deepEqual(impact.parameters.map((parameter: { name: string }) => parameter.name), ['id']);
  const impactSchema = impact.responses['200'].content['application/json'].schema;
  assert.ok(impactSchema.properties.bookings.items.properties.manualContactPhone);

  const enter = document.paths['/api/v1/rooms/{id}/enter-maintenance'].post;
  assert.match(enter.description, /after commit/i);
  assert.deepEqual(
    Object.keys(enter.requestBody.content['application/json'].schema.properties),
    ['resolutions'],
  );
  const enterResponse = enter.responses['200'].content['application/json'];
  assert.ok(enterResponse.schema.properties.manualContacts);
  assert.equal(enterResponse.example.manualContacts[1].action, 'TRANSFER');
  assert.equal(enter.responses['204'], undefined);
  assert.equal(
    document.paths['/api/v1/rooms'].post.responses['409'].content['application/json'].example.error.code,
    'ROOM_CODE_EXISTS',
  );
  assert.equal(
    document.paths['/api/v1/rooms/{id}/enter-maintenance'].post.responses['409'].content['application/json'].example.error.code,
    'ROOM_MAINTENANCE_PLAN_CHANGED',
  );

  const impactForbiddenDescription: string =
    document.paths['/api/v1/rooms/{id}/maintenance-impact'].get.responses['403'].description;
  assert.doesNotMatch(impactForbiddenDescription, /Origin rejected/i);

  const deleteConflictDescription: string =
    roomDetail.delete.responses['409'].description;
  for (const code of [
    'ROOM_IN_USE',
    'ROOM_HAS_FUTURE_BOOKING',
    'ROOM_HAS_OUTSTANDING_CHARGE',
    'ROOM_HAS_RENTAL_HISTORY',
  ]) {
    assert.match(deleteConflictDescription, new RegExp(code));
  }

  const enterConflictDescription: string =
    document.paths['/api/v1/rooms/{id}/enter-maintenance'].post.responses['409'].description;
  for (const code of [
    'ROOM_ALREADY_IN_MAINTENANCE',
    'ROOM_IN_USE',
    'ROOM_CAPACITY_EXCEEDED',
    'BOOKING_SLOT_TAKEN',
    'BOOKING_NOT_RESOLVABLE',
  ]) {
    assert.match(enterConflictDescription, new RegExp(code));
  }

  for (const operation of [
    document.paths['/api/v1/rooms/{id}/maintenance-impact'].get,
    document.paths['/api/v1/rooms/{id}/enter-maintenance'].post,
  ]) {
    assert.match(operation.responses['500'].description, /BOOKING_POLICY_INVALID/);
    assert.equal(
      operation.responses['500'].content['application/json'].example.error.code,
      'BOOKING_POLICY_INVALID',
    );
  }

  const uiResponse = await fetch(`${base}/api-docs/`);
  assert.equal(uiResponse.status, 200);
});
