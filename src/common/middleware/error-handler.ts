import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { ApiError } from '../api-error.ts';
import { Prisma } from '../../generated/prisma/client.ts';

function expectedError(error: unknown) {
  if (error instanceof ApiError) return error;
  if (error instanceof ZodError ||
    (typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.parse.failed')) {
    return new ApiError(400, 'INVALID_INPUT');
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    return new ApiError(409, 'DUPLICATE_IDENTIFIER');
  }
}

export function createErrorHandler(messages?: Readonly<Record<string, string>>): ErrorRequestHandler {
  return (error, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    const expected = expectedError(error);
    if (expected) {
      const { status, code } = expected;
      const message = expected.message === code ? messages?.[code] ?? code : expected.message;
      response.status(status).json({ error: { code, message } });
      return;
    }
    response.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' },
    });
  };
}

export const errorHandler = createErrorHandler();
