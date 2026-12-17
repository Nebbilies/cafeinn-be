import { z } from 'zod';

/** Envelope shared by every documented error response. */
export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

/** Wraps a zod schema as an OpenAPI request or response content object. */
export function jsonContent(schema: z.ZodType, io: 'input' | 'output' = 'output') {
  return {
    'application/json': {
      schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io }),
    },
  };
}

/** Builds the documented error responses of one operation from its status-to-reason map. */
export function errorResponses(
  codes: readonly number[],
  descriptions: Readonly<Record<number, string>>,
) {
  return Object.fromEntries(
    codes.map((code) => [
      String(code),
      {
        description: descriptions[code] ?? 'Request error.',
        content: jsonContent(errorResponse),
      },
    ]),
  );
}

/**
 * Builds the documented query parameters of one operation, in declaration order, from the request
 * schemas and their descriptions. Names listed in `requiredNames` are marked required.
 */
export function queryParameters(
  fields: Record<string, z.ZodType>,
  descriptions: Record<string, string>,
  requiredNames: readonly string[] = [],
) {
  return Object.entries(fields).map(([name, schema]) => ({
    in: 'query',
    name,
    required: requiredNames.includes(name),
    description: descriptions[name],
    schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }),
  }));
}
