import assert from 'node:assert/strict';
import { z } from 'zod';
import { MAX_SIGNED_INT } from '../../src/common/constants/database-limits.constants.ts';

export const TEST_STAFF_COOKIE = 'cafeinn_session=' + 'a'.repeat(64);
export const INVALID_RESOURCE_IDS = ['0', '-1', 'abc', '1.5', String(MAX_SIGNED_INT + 1)] as const;

export type OpenApiSchema = {
  enum?: (string | null)[];
  type?: string;
  nullable?: boolean;
  properties?: Record<string, OpenApiSchema>;
  items?: OpenApiSchema;
  required?: string[];
  anyOf?: OpenApiSchema[];
  oneOf?: OpenApiSchema[];
  additionalProperties?: boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
};

export type OpenApiOperation = {
  summary?: string;
  description?: string;
  security?: unknown;
  requestBody?: {
    required?: boolean;
    content?: { 'application/json'?: { schema?: OpenApiSchema } };
  };
  parameters?: { name: string; schema?: Record<string, unknown> }[];
  responses: Record<
    string,
    { description?: string; content?: { 'application/json'?: { schema?: OpenApiSchema } } }
  >;
};

export async function fetchOpenApiDocument(base: string) {
  const response = await fetch(`${base}/api-docs.json`);
  assert.equal(response.status, 200);
  return (await response.json()) as {
    paths: Record<string, Partial<Record<'get' | 'post' | 'patch' | 'delete', OpenApiOperation>>>;
  };
}

export function assertOperationResponses(
  operation: OpenApiOperation,
  statuses: readonly string[],
  label: string,
) {
  for (const status of statuses) {
    assert.ok(operation.responses[status], `${label} ${status}`);
  }
}

export function assertZodSchemaMatches(
  actual: OpenApiSchema | undefined,
  schema: z.ZodType,
) {
  const expected = z.toJSONSchema(schema, {
    target: 'openapi-3.0',
    io: 'output',
  }) as OpenApiSchema;
  assert.deepEqual(
    sortedKeys(actual?.properties ?? {}),
    sortedKeys(expected.properties ?? {}),
  );
  assert.deepEqual(
    [...(actual?.required ?? [])].sort((left, right) => left.localeCompare(right)),
    [...(expected.required ?? [])].sort((left, right) => left.localeCompare(right)),
  );
}

export type StaffRequestCase = readonly [method: string, path: string, body?: unknown];

export async function expectStaffSessionRequired(
  base: string,
  cases: readonly StaffRequestCase[],
  expectedMessage?: string,
) {
  await Promise.all(
    cases.map(async ([method, path, body]) => {
      const label = `${method} ${path}`;
      const response = await fetch(base + path, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(response.status, 401, label);
      const { error } = await response.json();
      assert.equal(error.code, 'SESSION_REQUIRED', label);
      if (expectedMessage !== undefined) assert.equal(error.message, expectedMessage, label);
      assert.equal(response.headers.get('cache-control'), 'private, no-store', label);
    }),
  );
}

export async function expectForeignOriginRejected(
  base: string,
  cases: readonly (readonly [method: string, path: string])[],
) {
  const headerCases: Record<string, string>[] = [
    { Origin: 'https://outside.example' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Origin: 'https://outside.example', 'content-type': 'application/json' },
  ];
  await Promise.all(
    cases.map(async ([method, path]) => {
      await Promise.all(
        headerCases.map(async (headers) => {
          const response = await fetch(base + path, {
            method,
            headers,
            body: headers['content-type'] ? JSON.stringify({}) : undefined,
          });
          assert.equal(response.status, 403, `${method} ${path}`);
          assert.equal((await response.json()).error.code, 'ORIGIN_REJECTED', `${method} ${path}`);
        }),
      );
    }),
  );
}

export async function expectInvalidQueries(
  base: string,
  path: string,
  queries: readonly string[],
  cookie?: string,
) {
  await Promise.all(
    queries.map(async (query) => {
      const label = `${path}?${query}`;
      const response = await fetch(`${base}${path}?${query}`, {
        headers: cookie ? { cookie } : undefined,
      });
      assert.equal(response.status, 400, label);
      assert.equal((await response.json()).error.code, 'INVALID_INPUT', label);
    }),
  );
}

export async function expectInvalidBodies(
  base: string,
  method: 'POST' | 'PATCH',
  path: string,
  bodies: readonly unknown[],
  cookie?: string,
  authorization?: string,
) {
  await Promise.all(
    bodies.map(async (body) => {
      const label = `${method} ${path} ${JSON.stringify(body)}`;
      const response = await fetch(base + path, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, label);
      assert.equal((await response.json()).error.code, 'INVALID_INPUT', label);
    }),
  );
}

/**
 * Shared boundary checks for one staff-only JSON POST route addressed by an
 * order-style path identifier: missing session, foreign origin, malformed IDs,
 * and malformed bodies are all refused before storage access.
 */
export async function expectStaffWriteBoundaries(
  base: string,
  path: (id: string | number) => string,
  validBody: unknown,
  invalidBodies: readonly unknown[],
) {
  await expectStaffSessionRequired(base, [['POST', path(7), validBody]]);
  await expectForeignOriginRejected(base, [['POST', path(7)]]);
  await expectInvalidIds(
    base,
    [...INVALID_RESOURCE_IDS, '01'],
    [{ path, method: 'POST', body: validBody }],
    { cookie: TEST_STAFF_COOKIE },
  );
  await expectInvalidBodies(base, 'POST', path(7), invalidBodies, TEST_STAFF_COOKIE);
}

export type InvalidIdCase = {
  /** Builds the request path of one malformed identifier. */
  path: (id: string) => string;
  method?: 'GET' | 'POST' | 'PATCH';
  body?: unknown;
};

/**
 * Asserts that every malformed path identifier is refused as 400 INVALID_INPUT before storage is
 * reached, for each route that addresses a resource by ID.
 */
export async function expectInvalidIds(
  base: string,
  ids: readonly string[],
  cases: readonly InvalidIdCase[],
  headers: Record<string, string> = {},
) {
  await Promise.all(
    ids.flatMap((id) =>
      cases.map(async ({ path, method = 'GET', body }) => {
        const label = `${method} ${path(id)}`;
        const response = await fetch(base + path(id), {
          method,
          headers: {
            ...headers,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        assert.equal(response.status, 400, label);
        assert.equal((await response.json()).error.code, 'INVALID_INPUT', label);
      }),
    ),
  );
}

/** Sends one JSON POST and returns the raw response, for rate-limit and body-limit assertions. */
export function sendJsonPost(base: string, path: string, body?: unknown) {
  return fetch(base + path, {
    method: 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * Spends one anonymous rate-limit budget and asserts the next request is refused. Each of the
 * `budget` requests before the limit must answer `allowedStatus`; the following one must be
 * 429 RATE_LIMITED, so the budget is proven to be consumed by the route itself.
 */
export async function expectRateLimited(
  label: string,
  budget: number,
  send: () => Promise<Response>,
  allowedStatus = 400,
) {
  for (let sent = 0; sent < budget; sent += 1) {
    assert.equal((await send()).status, allowedStatus, `${label} request ${sent + 1}`);
  }
  const limited = await send();
  assert.equal(limited.status, 429, `${label} budget exhausted`);
  assert.equal(
    (await limited.json()).error.code,
    'RATE_LIMITED',
    `${label} budget exhausted`,
  );
}

/** Asserts that a body above the documented limit answers 413 REQUEST_TOO_LARGE on every route. */
export async function expectPayloadTooLarge(
  base: string,
  paths: readonly string[],
) {
  for (const path of paths) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'a'.repeat(9 * 1024) }),
    });
    assert.equal(response.status, 413, path);
    assert.equal((await response.json()).error.code, 'REQUEST_TOO_LARGE', path);
  }
}

/** The property names of one object, sorted so an assertion does not depend on insertion order. */
export function sortedKeys(value: object) {
  return Object.keys(value).sort((left, right) => left.localeCompare(right));
}

/** Sorted property names of the `RoomRental` DTO, shared by the rental route suites. */
export const ROOM_RENTAL_PROPERTY_NAMES = [
  "allowedActions",
  "billing",
  "booking",
  "checkedInAt",
  "checkedOutAt",
  "checkInType",
  "contactName",
  "endReason",
  "estimatedAmount",
  "expectedCheckoutAt",
  "guestCount",
  "id",
  "movedFromRentalId",
  "movedToRentalId",
  "order",
  "overstay",
  "phone",
  "readyBlockers",
  "room",
  "snapshot",
  "status",
] as const;

/** Sorted property names of the rental's linked order summary. */
export const ROOM_RENTAL_ORDER_PROPERTY_NAMES = [
  "code",
  "id",
  "itemsAmount",
  "paidAmount",
  "roomCharge",
  "status",
  "total",
] as const;

export function openApiParameters(operation: {
  parameters?: readonly { name: string; schema?: Record<string, unknown> }[];
}): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    (operation.parameters ?? []).map((parameter) => [
      parameter.name,
      parameter.schema ?? {},
    ]),
  );
}

type StaffProtectedOperation = { security?: unknown };

export function openApiStaffOnlyOperations<
  TDocument extends { paths: Record<string, unknown> },
>(
  document: TDocument,
  path: string,
  methods: readonly string[] = ['get', 'patch', 'delete'],
): TDocument['paths'][string] {
  const detail = document.paths[path];
  assert.ok(detail, path);
  for (const method of methods) {
    const operation: StaffProtectedOperation | undefined = (
      detail as Record<string, StaffProtectedOperation | undefined>
    )[method];
    assert.ok(operation, `${method.toUpperCase()} ${path}`);
    assert.deepEqual(operation.security, [{ staffCookie: [] }], `${method.toUpperCase()} ${path}`);
  }
  return detail as TDocument['paths'][string];
}

export const ORDERS_PATH = '/api/v1/orders';
export const REFUNDS_PATH = '/api/v1/refunds';
export const itemCancellationPath = (orderId: string | number, itemId: string | number) =>
  `${ORDERS_PATH}/${orderId}/items/${itemId}/cancellations`;
export const orderCancelPath = (orderId: string | number) => `${ORDERS_PATH}/${orderId}/cancel`;
export const refundDetailPath = (id: string | number) => `${REFUNDS_PATH}/${id}`;
export const refundApprovePath = (id: string | number) => `${REFUNDS_PATH}/${id}/approve`;
export const refundRejectPath = (id: string | number) => `${REFUNDS_PATH}/${id}/reject`;
export const refundExecutePath = (id: string | number) => `${REFUNDS_PATH}/${id}/execute`;
export const refundReconcilePath = (id: string | number) => `${REFUNDS_PATH}/${id}/reconcile`;

export function openApiOperation(
  document: Awaited<ReturnType<typeof fetchOpenApiDocument>>,
  routePath: string,
  method: 'get' | 'post',
): OpenApiOperation {
  const route = openApiStaffOnlyOperations(document, routePath, [method]) as Record<
    string,
    OpenApiOperation | undefined
  >;
  const operation = route[method];
  assert.ok(operation, `${method.toUpperCase()} ${routePath}`);
  return operation;
}

export function assertOperationMentionsErrors(
  operation: { responses: Record<string, { description?: string }> },
  codes: readonly string[],
) {
  const combined = Object.values(operation.responses)
    .map((response) => response.description ?? '')
    .join(' ');
  for (const code of codes) {
    assert.match(combined, new RegExp(code), code);
  }
}

export function assertStrictBodyProperties(
  operation: {
    requestBody?: {
      content?: {
        'application/json'?: {
          schema?: { properties?: Record<string, unknown>; additionalProperties?: boolean };
        };
      };
    };
  },
  expected: readonly string[],
) {
  const schema = operation.requestBody?.content?.['application/json']?.schema;
  assert.deepEqual(sortedKeys(schema?.properties ?? {}), expected);
  assert.equal(schema?.additionalProperties, false);
}
