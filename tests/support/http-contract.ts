import assert from 'node:assert/strict';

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

export function openApiParameters(operation: {
  parameters: readonly { name: string; schema: Record<string, unknown> }[];
}): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    operation.parameters.map((parameter) => [parameter.name, parameter.schema]),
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
