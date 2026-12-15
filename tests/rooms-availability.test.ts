import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { MILLISECONDS_PER_DAY } from '../src/common/constants/time.constants.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import {
  DEFAULT_ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT,
  DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT,
  readEnvironment,
} from '../src/config/env.ts';
import {
  ROOM_DAY_SLOT_COUNT,
  ROOM_SLOT_TIME_PATTERN,
  buildRoomDaySlots,
  estimateRoomPrice,
  roomDayInterval,
} from '../src/modules/rooms/rooms-calendar.ts';
import { ROOM_AVAILABILITY_SORTS } from '../src/modules/rooms/rooms.constants.ts';
import { roomAvailabilityQuery } from '../src/modules/rooms/rooms.schema.ts';
import {
  expectInvalidQueries,
  openApiParameters,
} from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const AVAILABILITY_PATH = '/api/v1/public/rooms/availability';
const STAFF_AVAILABILITY_PATH = '/api/v1/rooms/availability';
const VALID_COOKIE = 'cafeinn_session=' + 'c'.repeat(64);

function sortedKeys(value: object) {
  return Object.keys(value).sort((left, right) => left.localeCompare(right));
}

test('the room day is 32 half-hour cells from 07:00 to 23:00 in Asia/Ho_Chi_Minh', () => {
  const interval = roomDayInterval('2027-01-15');
  assert.equal(interval.start.toISOString(), '2027-01-15T00:00:00.000Z');
  assert.equal(interval.end.toISOString(), '2027-01-15T16:00:00.000Z');

  const slots = buildRoomDaySlots(interval, []);
  assert.equal(slots.length, ROOM_DAY_SLOT_COUNT);
  assert.deepEqual(slots[0], {
    startTime: '07:00',
    endTime: '07:30',
    startsAt: '2027-01-15T00:00:00.000Z',
    endsAt: '2027-01-15T00:30:00.000Z',
    available: true,
  });
  assert.deepEqual(slots.at(-1), {
    startTime: '22:30',
    endTime: '23:00',
    startsAt: '2027-01-15T15:30:00.000Z',
    endsAt: '2027-01-15T16:00:00.000Z',
    available: true,
  });
  for (let index = 1; index < slots.length; index += 1) {
    assert.equal(slots[index]?.startsAt, slots[index - 1]?.endsAt);
  }
});

test('a cell is unavailable only when an effective busy interval intersects it', () => {
  const interval = roomDayInterval('2027-01-15');
  const at = (time: string) => new Date(`2027-01-15T${time}+07:00`);
  const slots = buildRoomDaySlots(interval, [
    { startsAt: at('06:00:00'), endsAt: at('07:00:00') },
    { startsAt: at('09:00:00'), endsAt: at('10:00:00') },
    { startsAt: at('10:30:00'), endsAt: at('10:45:00') },
    { startsAt: at('22:30:00'), endsAt: at('23:00:00') },
    { startsAt: at('23:00:00'), endsAt: at('23:30:00') },
  ]);
  assert.deepEqual(
    slots.filter((slot) => !slot.available).map((slot) => slot.startTime),
    ['09:00', '09:30', '10:30', '22:30'],
  );
});

test('the availability window is optional, paired, aligned, ordered, inside opening hours, and not in the past today', () => {
  const now = new Date('2027-01-15T12:10:00+07:00');
  const parse = (overrides: Record<string, string>) =>
    roomAvailabilityQuery(now).safeParse({
      date: '2027-01-15',
      guestCount: '2',
      ...overrides,
    });

  assert.equal(parse({}).success, true);
  assert.equal(parse({ startTime: '12:30', endTime: '13:00' }).success, true);
  assert.equal(parse({ startTime: '12:00', endTime: '12:30' }).success, false);
  const invalidWindows: Record<string, string>[] = [
    { startTime: '09:00' },
    { endTime: '09:30' },
    { startTime: '09:15', endTime: '09:45' },
    { startTime: '06:59', endTime: '07:30' },
    { startTime: '07:00', endTime: '23:01' },
    { startTime: '06:30', endTime: '07:00' },
    { startTime: '22:30', endTime: '23:30' },
    { startTime: '10:00', endTime: '10:00' },
    { startTime: '10:30', endTime: '10:00' },
  ];
  for (const overrides of invalidWindows) {
    assert.equal(parse(overrides).success, false, JSON.stringify(overrides));
  }

  // After closing time every window of today has already started, while tomorrow may open at 07:00.
  const afterClosing = new Date('2027-01-15T23:30:00+07:00');
  const parseAfterClosing = (date: string, overrides: Record<string, string>) =>
    roomAvailabilityQuery(afterClosing).safeParse({
      date,
      guestCount: '2',
      ...overrides,
    });
  assert.equal(
    parseAfterClosing('2027-01-15', { startTime: '22:30', endTime: '23:00' })
      .success,
    false,
  );
  assert.equal(
    parseAfterClosing('2027-01-16', { startTime: '07:00', endTime: '07:30' })
      .success,
    true,
  );
});

test('the estimate bills the longer of the window and the minimum duration, rounded up', () => {
  // A 30-minute window is raised to the 60-minute minimum.
  assert.deepEqual(
    estimateRoomPrice({
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
      durationMinutes: 30,
    }),
    {
      amount: 60_000,
      billableMinutes: 60,
      roundingMinutes: 15,
      minimumDurationMinutes: 60,
      estimated: true,
    },
  );
  // 90 minutes is already an exact multiple of the rounding step.
  assert.deepEqual(
    estimateRoomPrice({
      hourlyRate: 40_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 30,
      durationMinutes: 90,
    }),
    {
      amount: 60_000,
      billableMinutes: 90,
      roundingMinutes: 30,
      minimumDurationMinutes: 30,
      estimated: true,
    },
  );
  // 65 minutes rounds up to the next 30-minute step.
  assert.deepEqual(
    estimateRoomPrice({
      hourlyRate: 50_000,
      minimumDurationMinutes: 10,
      roundingMinutes: 30,
      durationMinutes: 65,
    }),
    {
      amount: 75_000,
      billableMinutes: 90,
      roundingMinutes: 30,
      minimumDurationMinutes: 10,
      estimated: true,
    },
  );
  // A free room still bills zero.
  assert.deepEqual(
    estimateRoomPrice({
      hourlyRate: 0,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
      durationMinutes: 30,
    }),
    {
      amount: 0,
      billableMinutes: 60,
      roundingMinutes: 15,
      minimumDurationMinutes: 60,
      estimated: true,
    },
  );
});

test('public availability serves anonymous callers and always sets private no-store', async (context) => {
  const base = await serve(createApp(), context);

  // A session-protected route answers 401 before validation; this endpoint validates first.
  const past = await fetch(`${base}${AVAILABILITY_PATH}?date=2020-01-01&guestCount=2`);
  assert.equal(past.status, 400);
  assert.equal((await past.json()).error.code, 'INVALID_INPUT');
  assert.equal(past.headers.get('cache-control'), 'private, no-store');

  const today = vietnamDate(new Date());
  const wellFormed = await fetch(
    `${base}${AVAILABILITY_PATH}?date=${today}&guestCount=2`,
  );
  assert.equal(wellFormed.headers.get('cache-control'), 'private, no-store');
  assert.notEqual(wellFormed.status, 401);
  assert.notEqual(wellFormed.status, 403);
  const body = await wellFormed.json();
  assert.notEqual(body.error?.code, 'SESSION_REQUIRED');

  // Tomorrow keeps a well-formed window valid whatever the wall clock says.
  const tomorrow = vietnamDate(new Date(Date.now() + MILLISECONDS_PER_DAY));
  const windowed = await fetch(
    `${base}${AVAILABILITY_PATH}?date=${tomorrow}&guestCount=2&startTime=09:00&endTime=10:00`,
  );
  assert.notEqual(windowed.status, 400);
  assert.equal(windowed.headers.get('cache-control'), 'private, no-store');
});

test('public availability rejects missing, past, malformed, and unknown query parameters', async (context) => {
  const base = await serve(createApp(), context);
  const today = vietnamDate(new Date());
  const valid = `date=${today}&guestCount=2`;
  await expectInvalidQueries(base, AVAILABILITY_PATH, [
    'guestCount=2',
    `date=${today}`,
    'date=2020-01-01&guestCount=2',
    'date=not-a-date&guestCount=2',
    'date=2027-02-30&guestCount=2',
    `date=${today}&guestCount=0`,
    `date=${today}&guestCount=256`,
    `date=${today}&guestCount=abc`,
    `date=${today}&guestCount=1.5`,
    `${valid}&page=0`,
    `${valid}&pageSize=51`,
    `${valid}&sort=name.asc`,
    `${valid}&sort=id.asc`,
    `${valid}&unknown=1`,
    `${valid}&startTime=09:00`,
    `${valid}&endTime=09:30`,
    `${valid}&startTime=09:15&endTime=09:45`,
    `${valid}&startTime=06:59&endTime=07:30`,
    `${valid}&startTime=07:00&endTime=23:01`,
    `${valid}&startTime=22:30&endTime=23:30`,
    `${valid}&startTime=10:00&endTime=10:00`,
    `${valid}&startTime=10:30&endTime=10:00`,
  ]);
});

test('staff availability refuses anonymous callers and is routed before the room detail route', async (context) => {
  const base = await serve(createApp(), context);

  const anonymous = await fetch(`${base}${STAFF_AVAILABILITY_PATH}`);
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'SESSION_REQUIRED');
  assert.equal(anonymous.headers.get('cache-control'), 'private, no-store');

  // A well-formed query reaches the availability handler; the detail route would answer
  // 400 INVALID_INPUT because "availability" is not a room ID.
  const tomorrow = vietnamDate(new Date(Date.now() + MILLISECONDS_PER_DAY));
  const available = await fetch(
    `${base}${STAFF_AVAILABILITY_PATH}?date=${tomorrow}&guestCount=2`,
    { headers: { cookie: VALID_COOKIE } },
  );
  assert.notEqual(available.status, 400, 'availability must be registered before /:id');
  assert.notEqual((await available.json()).error?.code, 'INVALID_INPUT');

  // The detail route keeps rejecting a non-numeric ID.
  const detail = await fetch(`${base}/api/v1/rooms/not-a-room-id`, {
    headers: { cookie: VALID_COOKIE },
  });
  assert.equal(detail.status, 400);
  assert.equal((await detail.json()).error.code, 'INVALID_INPUT');
});

test('staff availability validates its query before storage access', async (context) => {
  const base = await serve(createApp(), context);
  const today = vietnamDate(new Date());
  const valid = `date=${today}&guestCount=2`;
  await expectInvalidQueries(
    base,
    STAFF_AVAILABILITY_PATH,
    [
      'guestCount=2',
      `date=${today}`,
      'date=2020-01-01&guestCount=2',
      'date=not-a-date&guestCount=2',
      `date=${today}&guestCount=0`,
      `date=${today}&guestCount=256`,
      `date=${today}&guestCount=1.5`,
      `${valid}&page=0`,
      `${valid}&pageSize=51`,
      `${valid}&sort=name.asc`,
      `${valid}&unknown=1`,
      `${valid}&startTime=09:00`,
      `${valid}&endTime=09:30`,
      `${valid}&startTime=09:15&endTime=09:45`,
      `${valid}&startTime=06:59&endTime=07:30`,
      `${valid}&startTime=07:00&endTime=23:01`,
      `${valid}&startTime=10:30&endTime=10:00`,
    ],
    VALID_COOKIE,
  );
});

test('OpenAPI documents staff availability with staff cookie security and contact intervals', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();
  const operation = document.paths[STAFF_AVAILABILITY_PATH]?.get;
  assert.ok(operation);
  assert.deepEqual(operation.security, [{ staffCookie: [] }]);

  const parameters = openApiParameters(operation);
  assert.deepEqual(sortedKeys(parameters), [
    'date',
    'endTime',
    'guestCount',
    'page',
    'pageSize',
    'sort',
    'startTime',
  ]);
  const required = operation.parameters
    .filter((parameter: { required?: boolean }) => parameter.required)
    .map((parameter: { name: string }) => parameter.name)
    .sort((left: string, right: string) => left.localeCompare(right));
  assert.deepEqual(required, ['date', 'guestCount']);
  for (const status of ['400', '401', '403']) {
    assert.ok(operation.responses[status], status);
  }
  assert.match(operation.responses['403'].description, /FORBIDDEN/);
  assert.equal(
    operation.responses['403'].content['application/json'].example.error.code,
    'FORBIDDEN',
  );
  assert.equal(
    operation.responses['401'].content['application/json'].example.error.code,
    'SESSION_REQUIRED',
  );

  const schema = operation.responses['200'].content['application/json'].schema;
  assert.deepEqual(sortedKeys(schema.properties), [
    'advisoryNote',
    'date',
    'emptyMessage',
    'items',
    'pagination',
    'timeZone',
    'window',
  ]);
  const itemProperties = schema.properties.items.items.properties;
  assert.deepEqual(sortedKeys(itemProperties), [
    'busyIntervals',
    'capacity',
    'code',
    'estimate',
    'hourlyRate',
    'id',
    'minimumDurationMinutes',
    'name',
    'roundingMinutes',
    'slots',
  ]);
  const busyInterval = itemProperties.busyIntervals.items;
  assert.deepEqual(sortedKeys(busyInterval.properties), [
    'bookingId',
    'contactName',
    'endsAt',
    'kind',
    'phone',
    'rentalId',
    'startsAt',
  ]);
  assert.deepEqual(busyInterval.properties.kind.enum, ['BOOKING', 'RENTAL']);

  // The anonymous calendar stays free of stays, contacts, and identifiers.
  const publicItem =
    document.paths[AVAILABILITY_PATH].get.responses['200'].content['application/json']
      .schema.properties.items.items;
  assert.equal(publicItem.properties.busyIntervals, undefined);
  assert.equal(publicItem.properties.contactName, undefined);
});

test('OpenAPI documents the public availability calendar without staff security', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();
  const operation = document.paths[AVAILABILITY_PATH]?.get;
  assert.ok(operation);
  assert.deepEqual(operation.security, []);

  const parameters = openApiParameters(operation);
  assert.deepEqual(sortedKeys(parameters), [
    'date',
    'endTime',
    'guestCount',
    'page',
    'pageSize',
    'sort',
    'startTime',
  ]);
  assert.equal(parameters.page?.default, 1);
  assert.equal(parameters.pageSize?.default, 10);
  assert.equal(parameters.pageSize?.maximum, 50);
  assert.equal(parameters.sort?.default, 'code.asc');
  assert.deepEqual(parameters.sort?.enum, [...ROOM_AVAILABILITY_SORTS]);
  assert.deepEqual(parameters.guestCount, {
    type: 'integer',
    minimum: 1,
    maximum: 255,
  });
  for (const name of ['startTime', 'endTime']) {
    assert.equal(parameters[name]?.type, 'string');
    assert.equal(parameters[name]?.pattern, ROOM_SLOT_TIME_PATTERN.source);
  }
  const required = operation.parameters
    .filter((parameter: { required?: boolean }) => parameter.required)
    .map((parameter: { name: string }) => parameter.name)
    .sort((left: string, right: string) => left.localeCompare(right));
  assert.deepEqual(required, ['date', 'guestCount']);
  assert.ok(operation.responses['400']);

  const schema = operation.responses['200'].content['application/json'].schema;
  assert.deepEqual(sortedKeys(schema.properties), [
    'advisoryNote',
    'date',
    'emptyMessage',
    'items',
    'pagination',
    'timeZone',
    'window',
  ]);
  assert.deepEqual(sortedKeys(schema.properties.items.items.properties), [
    'capacity',
    'code',
    'estimate',
    'hourlyRate',
    'id',
    'minimumDurationMinutes',
    'name',
    'roundingMinutes',
    'slots',
  ]);
  const slots = schema.properties.items.items.properties.slots;
  assert.equal(slots.minItems, ROOM_DAY_SLOT_COUNT);
  assert.equal(slots.maxItems, ROOM_DAY_SLOT_COUNT);

  const window = schema.properties.window;
  assert.equal(window.nullable, true);
  assert.equal(window.type, 'object');
  assert.deepEqual(sortedKeys(window.properties), [
    'endsAt',
    'endTime',
    'startsAt',
    'startTime',
  ]);
  assert.deepEqual(window.required, ['startTime', 'endTime', 'startsAt', 'endsAt']);

  const estimate = schema.properties.items.items.properties.estimate;
  assert.equal(estimate.nullable, true);
  assert.equal(estimate.type, 'object');
  assert.deepEqual(sortedKeys(estimate.properties), [
    'amount',
    'billableMinutes',
    'estimated',
    'minimumDurationMinutes',
    'roundingMinutes',
  ]);
  assert.deepEqual(estimate.properties.estimated.enum, [true]);
});

test('OpenAPI documents the rate limit on both availability calendars', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();
  for (const path of [AVAILABILITY_PATH, STAFF_AVAILABILITY_PATH]) {
    const operation = document.paths[path]?.get;
    assert.ok(operation, path);
    const limited = operation.responses['429'];
    assert.ok(limited, path);
    assert.match(limited.description, /RATE_LIMITED/);
    const body = limited.content['application/json'];
    assert.deepEqual(body.example, {
      error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' },
    });
    assert.equal(body.schema.properties.error.properties.code.type, 'string');
    assert.equal(body.schema.properties.error.properties.message.type, 'string');
  }
});

test('availability rate-limit budgets default to a stricter public budget and reject invalid values', () => {
  const defaults = readEnvironment({});
  assert.equal(
    defaults.ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE,
    DEFAULT_ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT,
  );
  assert.equal(
    defaults.ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE,
    DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT,
  );
  assert.ok(
    defaults.ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE <
      defaults.ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE,
  );

  const configured = readEnvironment({
    ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE: '5',
    ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE: '9',
  });
  assert.equal(configured.ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE, 5);
  assert.equal(configured.ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE, 9);

  for (const field of [
    'ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE',
    'ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE',
  ]) {
    for (const value of ['0', '-1', '1.5', 'abc', '']) {
      assert.throws(() => readEnvironment({ [field]: value }), new RegExp(field), `${field}=${value}`);
    }
  }

  // The public calendar must never receive a budget as generous as the staff calendar.
  assert.throws(
    () =>
      readEnvironment({
        ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE: '60',
        ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE: '60',
      }),
    /ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE/,
  );
  assert.throws(
    () =>
      readEnvironment({
        ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE: String(
          DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT,
        ),
      }),
    /ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE/,
  );
});

test('public and staff availability enforce independent per-minute budgets', async (context) => {
  const base = await serve(
    createApp({
      roomAvailabilityRateLimits: { publicPerMinute: 1, staffPerMinute: 2 },
    }),
    context,
  );
  const tomorrow = vietnamDate(new Date(Date.now() + MILLISECONDS_PER_DAY));
  const query = `?date=${tomorrow}&guestCount=2`;
  const readStaff = () =>
    fetch(`${base}${STAFF_AVAILABILITY_PATH}${query}`, {
      headers: { cookie: VALID_COOKIE },
    });

  // Staff traffic must not consume the anonymous budget.
  for (const attempt of [1, 2]) {
    const staff = await readStaff();
    assert.notEqual(staff.status, 429, `staff attempt ${attempt}`);
    await staff.text();
  }

  const publicAllowed = await fetch(`${base}${AVAILABILITY_PATH}${query}`);
  assert.notEqual(publicAllowed.status, 429);
  await publicAllowed.text();

  const publicLimited = await fetch(`${base}${AVAILABILITY_PATH}${query}`);
  assert.equal(publicLimited.status, 429);
  assert.deepEqual(await publicLimited.json(), {
    error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' },
  });
  assert.equal(publicLimited.headers.get('cache-control'), 'private, no-store');

  // Anonymous traffic must not consume the staff budget, and the staff budget counts only staff reads.
  const staffLimited = await readStaff();
  assert.equal(staffLimited.status, 429);
  assert.deepEqual(await staffLimited.json(), {
    error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' },
  });
  assert.equal(staffLimited.headers.get('cache-control'), 'private, no-store');
});
