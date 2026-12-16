import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { createApp } from '../src/app.ts';
import { ApiError } from '../src/common/api-error.ts';
import {
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_MINUTE,
} from '../src/common/constants/time.constants.ts';
import { rateLimit, type RateLimitLogDetails, type RateLimitLogger } from '../src/common/middleware/rate-limit.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import {
  DEFAULT_ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT,
  DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT,
  DEFAULT_ROOM_BOOKING_HORIZON_DAYS,
  MAX_ROOM_BOOKING_HORIZON_DAYS,
  MIN_ROOM_BOOKING_HORIZON_DAYS,
  readEnvironment,
} from '../src/config/env.ts';
import {
  ROOM_DAY_END_TIME,
  ROOM_DAY_SLOT_COUNT,
  ROOM_DAY_START_TIME,
  ROOM_SLOT_MINUTES,
  ROOM_SLOT_TIME_PATTERN,
  addVietnamDays,
  buildRoomDaySlots,
  estimateRoomPrice,
  roomDayInterval,
} from '../src/modules/rooms/rooms-calendar.ts';
import { BOOKING_CODE_PATTERN } from '../src/modules/bookings/bookings.constants.ts';
import {
  ROOM_AVAILABILITY_SORTS,
  ROOM_BUSY_INTERVAL_STATUSES,
} from '../src/modules/rooms/rooms.constants.ts';
import { roomAvailabilityQuery } from '../src/modules/rooms/rooms.schema.ts';
import {
  expectInvalidQueries,
  expectStaffSessionRequired,
  openApiParameters,
} from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const AVAILABILITY_PATH = '/api/v1/public/rooms/availability';
const STAFF_AVAILABILITY_PATH = '/api/v1/rooms/availability';
const VALID_COOKIE = 'cafeinn_session=' + 'c'.repeat(64);

/** Query parameters both calendars accept, and the fields their 200 envelope and page items share. */
const AVAILABILITY_PARAMETER_NAMES = [
  'amenities',
  'date',
  'endTime',
  'guestCount',
  'page',
  'pageSize',
  'sort',
  'startTime',
];
const REQUIRED_AVAILABILITY_PARAMETERS = ['date', 'guestCount'];
const AVAILABILITY_ENVELOPE_PROPERTIES = [
  'advisoryNote',
  'bookingWindow',
  'closesAt',
  'date',
  'emptyMessage',
  'items',
  'opensAt',
  'pagination',
  'slotMinutes',
  'timeZone',
  'window',
];
const PUBLIC_AVAILABILITY_ITEM_PROPERTIES = [
  'amenities',
  'capacity',
  'code',
  'estimate',
  'hourlyRate',
  'id',
  'minimumDurationMinutes',
  'name',
  'roundingMinutes',
  'slots',
];

function sortedKeys(value: object) {
  return Object.keys(value).sort((left, right) => left.localeCompare(right));
}

function sortedNames(names: readonly string[]) {
  return [...names].sort((left, right) => left.localeCompare(right));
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

test('business calendar dates advance by whole days across month, leap-day, and year ends', () => {
  assert.equal(addVietnamDays('2027-01-15', 6), '2027-01-21');
  assert.equal(addVietnamDays('2027-01-31', 1), '2027-02-01');
  assert.equal(addVietnamDays('2027-12-31', 1), '2028-01-01');
  assert.equal(addVietnamDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addVietnamDays('2027-01-01', -1), '2026-12-31');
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
    roomAvailabilityQuery({ now }).safeParse({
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
    roomAvailabilityQuery({ now: afterClosing }).safeParse({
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

test('the staff calendar accepts past opening days and past window starts', () => {
  const now = new Date('2027-01-15T12:10:00+07:00');
  const parse = (allowPast: boolean, overrides: Record<string, string>) =>
    roomAvailabilityQuery({ now, allowPast }).safeParse({
      date: '2027-01-14',
      guestCount: '2',
      ...overrides,
    });

  // The anonymous calendar only looks forward from today.
  assert.equal(parse(false, {}).success, false);
  assert.equal(parse(true, {}).success, true);
  // Yesterday's window is reviewable even though it has already passed.
  assert.equal(
    parse(true, { startTime: '09:00', endTime: '10:00' }).success,
    true,
  );
  // So is a window of today that already started.
  assert.equal(
    roomAvailabilityQuery({ now, allowPast: true }).safeParse({
      date: '2027-01-15',
      guestCount: '2',
      startTime: '07:00',
      endTime: '07:30',
    }).success,
    true,
  );
  // Every other calendar rule still applies.
  const stillInvalid: Record<string, string>[] = [
    { startTime: '09:00' },
    { startTime: '09:15', endTime: '09:45' },
    { startTime: '10:30', endTime: '10:00' },
    { startTime: '22:30', endTime: '23:30' },
    { startTime: '07:00', endTime: '23:01' },
    { startTime: '06:30', endTime: '07:00' },
    { guestCount: '0' },
    { unknown: '1' },
  ];
  for (const overrides of stillInvalid) {
    assert.equal(parse(true, overrides).success, false, JSON.stringify(overrides));
  }
});

test('the amenities filter is optional, comma-separated, trimmed, non-empty, bounded, and deduplicated', () => {
  const now = new Date('2027-01-15T12:10:00+07:00');
  const parse = (amenities?: string) =>
    roomAvailabilityQuery({ now }).safeParse({
      date: '2027-01-15',
      guestCount: '2',
      ...(amenities === undefined ? {} : { amenities }),
    });

  const omitted = parse();
  assert.equal(omitted.success, true);
  assert.equal(omitted.data?.amenities, undefined);

  assert.deepEqual(parse('wifi')?.data?.amenities, ['wifi']);
  // Terms are trimmed and repeated terms match once, ignoring case.
  assert.deepEqual(parse(' wifi , Projector ,WiFi')?.data?.amenities, [
    'wifi',
    'Projector',
  ]);
  assert.deepEqual(
    parse(Array.from({ length: 10 }, (_, index) => `term${index}`).join(','))?.data
      ?.amenities?.length,
    10,
  );

  const invalid = [
    '',
    'wifi,',
    ',wifi',
    'wifi,,projector',
    'wifi, ,projector',
    Array.from({ length: 11 }, (_, index) => `term${index}`).join(','),
    // A repeated term still counts toward the limit supplied by the caller.
    `${Array.from({ length: 10 }, (_, index) => `term${index}`).join(',')},term0`,
    'a'.repeat(51),
  ];
  for (const amenities of invalid) {
    assert.equal(parse(amenities).success, false, amenities);
  }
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

/**
 * Query strings both availability calendars reject before touching storage. The anonymous
 * calendar runs the shared list plus the extra cases it alone exercises, which include the past
 * dates only it rejects.
 */
function invalidAvailabilityQueries(today: string) {
  const valid = `date=${today}&guestCount=2`;
  return {
    shared: [
      'guestCount=2',
      `date=${today}`,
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
    anonymousExtras: [
      // An opening day before today is a review-only query for staff.
      'date=2020-01-01&guestCount=2',
      // An impossible calendar day, a non-numeric guest count, and an order key the calendar refuses.
      'date=2027-02-30&guestCount=2',
      `date=${today}&guestCount=abc`,
      `${valid}&sort=id.asc`,
      // Windows that reach past closing, sit inside one cell, or have zero length.
      `${valid}&startTime=22:30&endTime=23:30`,
      `${valid}&startTime=10:00&endTime=10:00`,
    ],
  };
}

test('public availability rejects missing, past, malformed, and unknown query parameters', async (context) => {
  const base = await serve(createApp(), context);
  const { shared, anonymousExtras } = invalidAvailabilityQueries(vietnamDate(new Date()));
  await expectInvalidQueries(base, AVAILABILITY_PATH, [...shared, ...anonymousExtras]);
});

test('staff availability refuses anonymous callers and is routed before the room detail route', async (context) => {
  const base = await serve(createApp(), context);

  await expectStaffSessionRequired(base, [['GET', STAFF_AVAILABILITY_PATH]]);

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
  const { shared } = invalidAvailabilityQueries(vietnamDate(new Date()));
  await expectInvalidQueries(base, STAFF_AVAILABILITY_PATH, shared, VALID_COOKIE);
});

test('staff availability accepts the past opening days the anonymous calendar rejects', async (context) => {
  const base = await serve(createApp(), context);
  const pastQuery = 'date=2020-01-01&guestCount=2&startTime=09:00&endTime=10:00';

  const anonymous = await fetch(`${base}${AVAILABILITY_PATH}?${pastQuery}`);
  assert.equal(anonymous.status, 400);
  assert.equal((await anonymous.json()).error.code, 'INVALID_INPUT');

  // The staff query clears validation; storage access comes next and fails without a database.
  const staff = await fetch(`${base}${STAFF_AVAILABILITY_PATH}?${pastQuery}`, {
    headers: { cookie: VALID_COOKIE },
  });
  assert.notEqual(staff.status, 400);
  assert.notEqual((await staff.json()).error?.code, 'INVALID_INPUT');
});

type OpenApiSchema = {
  type?: string;
  nullable?: boolean;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  format?: string;
  minItems?: number;
  maxItems?: number;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, OpenApiSchema>;
  items?: OpenApiSchema;
};

type OpenApiResponseBody = { schema: OpenApiSchema; example?: unknown };

type OpenApiResponse = {
  description?: string;
  content?: Record<string, OpenApiResponseBody>;
};

type OpenApiOperation = {
  security?: unknown;
  parameters: {
    name: string;
    required?: boolean;
    schema: Record<string, unknown>;
  }[];
  responses: Record<string, OpenApiResponse | undefined>;
};

/** Both availability operations of the served OpenAPI document, keyed by path. */
async function availabilityOperations(base: string) {
  const document = await (await fetch(`${base}/api-docs.json`)).json();
  const publicOperation: OpenApiOperation | undefined =
    document.paths[AVAILABILITY_PATH]?.get;
  const staffOperation: OpenApiOperation | undefined =
    document.paths[STAFF_AVAILABILITY_PATH]?.get;
  assert.ok(publicOperation, AVAILABILITY_PATH);
  assert.ok(staffOperation, STAFF_AVAILABILITY_PATH);
  return {
    publicOperation,
    staffOperation,
    byPath: new Map<string, OpenApiOperation>([
      [AVAILABILITY_PATH, publicOperation],
      [STAFF_AVAILABILITY_PATH, staffOperation],
    ]),
  };
}

function openApiResponse(
  operation: OpenApiOperation,
  status: string,
): OpenApiResponse {
  const response = operation.responses[status];
  assert.ok(response, status);
  return response;
}

function openApiContent(
  operation: OpenApiOperation,
  status: string,
): OpenApiResponseBody {
  const body = openApiResponse(operation, status).content?.['application/json'];
  assert.ok(body, status);
  return body;
}

function responseErrorCode(operation: OpenApiOperation, status: string) {
  const example = openApiContent(operation, status).example as
    | { error?: { code?: string } }
    | undefined;
  return example?.error?.code;
}

function propertyOf(schema: OpenApiSchema, name: string): OpenApiSchema {
  const property = schema.properties?.[name];
  assert.ok(property, name);
  return property;
}

/**
 * Both calendars document the same query contract: one allowlisted parameter set, the same two
 * required fields, and an invalid-query error.
 */
function expectAvailabilityQueryContract(operation: OpenApiOperation) {
  const parameters = openApiParameters(operation);
  assert.deepEqual(sortedKeys(parameters), AVAILABILITY_PARAMETER_NAMES);
  const required = operation.parameters
    .filter((parameter) => parameter.required === true)
    .map((parameter) => parameter.name)
    .sort((left, right) => left.localeCompare(right));
  assert.deepEqual(required, REQUIRED_AVAILABILITY_PARAMETERS);
  assert.ok(openApiResponse(operation, '400'), '400');
  return parameters;
}

/**
 * Both calendars wrap their page items in the same envelope. Returns the envelope schema and the
 * schema of one page item.
 */
function expectAvailabilityEnvelope(operation: OpenApiOperation) {
  const schema = openApiContent(operation, '200').schema;
  assert.deepEqual(
    sortedKeys(schema.properties ?? {}),
    AVAILABILITY_ENVELOPE_PROPERTIES,
  );
  const item = schema.properties?.items?.items;
  assert.ok(item, 'items');
  return { schema, item };
}

test('OpenAPI documents staff availability with staff cookie security and contact intervals', async (context) => {
  const base = await serve(createApp(), context);
  const { publicOperation, staffOperation } = await availabilityOperations(base);
  assert.deepEqual(staffOperation.security, [{ staffCookie: [] }]);

  expectAvailabilityQueryContract(staffOperation);
  for (const status of ['401', '403']) {
    assert.ok(openApiResponse(staffOperation, status), status);
  }
  assert.match(openApiResponse(staffOperation, '403').description ?? '', /FORBIDDEN/);
  assert.equal(responseErrorCode(staffOperation, '403'), 'FORBIDDEN');
  assert.equal(responseErrorCode(staffOperation, '401'), 'SESSION_REQUIRED');

  const { item } = expectAvailabilityEnvelope(staffOperation);
  // The staff page item adds the occupying stays to the anonymous fields.
  assert.deepEqual(
    sortedKeys(item.properties ?? {}),
    sortedNames([...PUBLIC_AVAILABILITY_ITEM_PROPERTIES, 'busyIntervals']),
  );
  const busyInterval = item.properties?.busyIntervals?.items;
  assert.ok(busyInterval, 'busyIntervals');
  assert.deepEqual(sortedKeys(busyInterval.properties ?? {}), [
    'bookingCode',
    'bookingId',
    'contactName',
    'endsAt',
    'kind',
    'phone',
    'rentalId',
    'startsAt',
    'status',
  ]);
  assert.deepEqual(propertyOf(busyInterval, 'kind').enum, ['BOOKING', 'RENTAL']);
  assert.deepEqual(
    propertyOf(busyInterval, 'status').enum,
    [...ROOM_BUSY_INTERVAL_STATUSES],
  );
  assert.equal(
    propertyOf(busyInterval, 'bookingCode').pattern,
    BOOKING_CODE_PATTERN.source,
  );

  // The anonymous calendar stays free of stays, statuses, contacts, and identifiers.
  const publicItem = expectAvailabilityEnvelope(publicOperation).item;
  for (const banned of [
    'bookingCode',
    'bookingId',
    'busyIntervals',
    'contactName',
    'phone',
    'rentalId',
    'status',
  ]) {
    assert.equal(publicItem.properties?.[banned], undefined, banned);
  }
});

test('OpenAPI documents the public availability calendar without staff security', async (context) => {
  const base = await serve(createApp(), context);
  const { publicOperation: operation } = await availabilityOperations(base);
  assert.deepEqual(operation.security, []);

  const parameters = expectAvailabilityQueryContract(operation);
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
  // The comma-separated amenities filter is one optional string parameter.
  assert.equal(parameters.amenities?.type, 'string');

  const { schema, item } = expectAvailabilityEnvelope(operation);
  assert.deepEqual(
    sortedKeys(item.properties ?? {}),
    PUBLIC_AVAILABILITY_ITEM_PROPERTIES,
  );
  const slots = propertyOf(item, 'slots');
  assert.equal(slots.minItems, ROOM_DAY_SLOT_COUNT);
  assert.equal(slots.maxItems, ROOM_DAY_SLOT_COUNT);

  // The envelope publishes the opening hours, the slot width, and the booking horizon.
  assert.deepEqual(propertyOf(schema, 'opensAt').enum, [ROOM_DAY_START_TIME]);
  assert.deepEqual(propertyOf(schema, 'closesAt').enum, [ROOM_DAY_END_TIME]);
  assert.deepEqual(propertyOf(schema, 'slotMinutes').enum, [ROOM_SLOT_MINUTES]);
  const bookingWindow = propertyOf(schema, 'bookingWindow');
  assert.deepEqual(sortedKeys(bookingWindow.properties ?? {}), [
    'firstDate',
    'lastDate',
  ]);
  assert.deepEqual(bookingWindow.required, ['firstDate', 'lastDate']);
  assert.equal(propertyOf(bookingWindow, 'firstDate').format, 'date');
  assert.equal(propertyOf(bookingWindow, 'lastDate').format, 'date');

  const window = propertyOf(schema, 'window');
  assert.equal(window.nullable, true);
  assert.equal(window.type, 'object');
  assert.deepEqual(sortedKeys(window.properties ?? {}), [
    'endsAt',
    'endTime',
    'startsAt',
    'startTime',
  ]);
  assert.deepEqual(window.required, ['startTime', 'endTime', 'startsAt', 'endsAt']);

  const estimate = propertyOf(item, 'estimate');
  assert.equal(estimate.nullable, true);
  assert.equal(estimate.type, 'object');
  assert.deepEqual(sortedKeys(estimate.properties ?? {}), [
    'amount',
    'billableMinutes',
    'estimated',
    'minimumDurationMinutes',
    'roundingMinutes',
  ]);
  assert.deepEqual(propertyOf(estimate, 'estimated').enum, [true]);
});

test('OpenAPI documents the rate limit on both availability calendars', async (context) => {
  const base = await serve(createApp(), context);
  const { byPath } = await availabilityOperations(base);
  for (const [path, operation] of byPath) {
    const limited = openApiResponse(operation, '429');
    assert.match(limited.description ?? '', /RATE_LIMITED/, path);
    const body = openApiContent(operation, '429');
    assert.deepEqual(
      body.example,
      { error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' } },
      path,
    );
    const errorSchema = propertyOf(body.schema, 'error');
    assert.equal(propertyOf(errorSchema, 'code').type, 'string');
    assert.equal(propertyOf(errorSchema, 'message').type, 'string');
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
  assert.equal(DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT, 720);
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

test('the booking horizon defaults to seven days and rejects out-of-range values', () => {
  assert.equal(DEFAULT_ROOM_BOOKING_HORIZON_DAYS, 7);
  assert.equal(
    readEnvironment({}).ROOM_BOOKING_HORIZON_DAYS,
    DEFAULT_ROOM_BOOKING_HORIZON_DAYS,
  );
  const horizon = (value: string) =>
    readEnvironment({ ROOM_BOOKING_HORIZON_DAYS: value })
      .ROOM_BOOKING_HORIZON_DAYS;
  assert.equal(horizon(String(MIN_ROOM_BOOKING_HORIZON_DAYS)), 1);
  assert.equal(horizon(String(MAX_ROOM_BOOKING_HORIZON_DAYS)), 365);
  assert.equal(horizon('30'), 30);

  for (const value of [
    String(MIN_ROOM_BOOKING_HORIZON_DAYS - 1),
    String(MAX_ROOM_BOOKING_HORIZON_DAYS + 1),
    '1.5',
    'abc',
    '',
  ]) {
    assert.throws(
      () => readEnvironment({ ROOM_BOOKING_HORIZON_DAYS: value }),
      /ROOM_BOOKING_HORIZON_DAYS/,
      value,
    );
  }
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
  await Promise.all(
    [1, 2].map(async (attempt) => {
      const staff = await readStaff();
      assert.notEqual(staff.status, 429, `staff attempt ${attempt}`);
      await staff.text();
    }),
  );

  const publicAllowed = await fetch(`${base}${AVAILABILITY_PATH}${query}`);
  assert.notEqual(publicAllowed.status, 429);
  await publicAllowed.text();

  const publicLimited = await fetch(`${base}${AVAILABILITY_PATH}${query}`);
  assert.equal(publicLimited.status, 429);
  assert.deepEqual(await publicLimited.json(), {
    error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' },
  });
  assert.equal(publicLimited.headers.get('cache-control'), 'private, no-store');

  // The staff budget keeps its own bucket; each trip is warned once per window.
  const staffLimited = await readStaff();
  assert.equal(staffLimited.status, 429);
  assert.deepEqual(await staffLimited.json(), {
    error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' },
  });
  assert.equal(staffLimited.headers.get('cache-control'), 'private, no-store');
});

test('an exhausted rate limit logs one warning per bucket window', async (context) => {
  const warnings: { details: RateLimitLogDetails; message: string }[] = [];
  const logger: RateLimitLogger = {
    warn: (details, message) => warnings.push({ details, message }),
  };
  const router = express.Router();
  router.get('/availability', rateLimit(2, logger), (_req, res) => {
    res.json({ ok: true });
  });
  const app = express();
  app.use('/api/v1/rooms', router);
  app.use(
    (error: ApiError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error.status).json({ error: { code: error.code, message: error.code } });
    },
  );
  const base = await serve(app, context);
  const startedAt = Date.now();
  context.mock.timers.enable({ apis: ['Date'], now: new Date(startedAt) });
  const read = () => fetch(`${base}/api/v1/rooms/availability`);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const allowed = await read();
    assert.equal(allowed.status, 200);
    await allowed.text();
  }
  const limited = await read();
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), {
    error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' },
  });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].details.event, 'rate_limit_exceeded');
  assert.equal(warnings[0].details.method, 'GET');
  assert.equal(warnings[0].details.route, '/api/v1/rooms/availability');
  assert.equal(warnings[0].details.limit, 2);
  assert.ok(warnings[0].details.address.length > 0);
  assert.match(warnings[0].message, /Rate limit exceeded/);

  // Further rejections in the same window do not repeat the warning.
  assert.equal((await read()).status, 429);
  assert.equal(warnings.length, 1);

  // The next window admits traffic again and warns on its own first rejection.
  context.mock.timers.setTime(startedAt + MILLISECONDS_PER_MINUTE + 1);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const allowed = await read();
    assert.equal(allowed.status, 200);
    await allowed.text();
  }
  assert.equal((await read()).status, 429);
  assert.equal(warnings.length, 2);
});
