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
