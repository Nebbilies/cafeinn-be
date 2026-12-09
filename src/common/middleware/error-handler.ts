import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { ApiError } from '../api-error.ts';
import { Prisma } from '../../generated/prisma/client.ts';

export const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  const expected =
    error instanceof ApiError
      ? error
      : error instanceof ZodError || error?.type === 'entity.parse.failed'
        ? new ApiError(400, 'INVALID_INPUT')
        : error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
          ? new ApiError(409, 'DUPLICATE_IDENTIFIER')
          : undefined;
  if (expected) {
    const invitationRequest=/^\/api\/v1\/programs\/[^/]+\/invitations(?:\/|$)/i.test(_request.path);
    const invitationMessages:Record<string,string>={
      INVALID_INPUT:'Check the request fields and try again.',
      SESSION_REQUIRED:'Sign in with an active staff account to continue.',
      FORBIDDEN:'Your account does not have permission to manage event invitations.',
      ORIGIN_REJECTED:'This request came from an untrusted website.',
      PROGRAM_NOT_FOUND:'The program was not found.',
      AREA_NOT_FOUND:'The program area was not found.',
      AREA_UNAVAILABLE:'The program area is not active for events.',
      DUPLICATE_IDENTIFIER:'An invitation with these details already exists.',
      RATE_LIMITED:'Too many requests. Wait a minute and try again.',
      STALE_PROGRAM:'The program changed. Reload it and try again.',
      INTERNAL_ERROR:'An unexpected error occurred while processing the invitation.',
    };
    const fallback=invitationMessages[expected.code];
    const message=invitationRequest&&expected.message===expected.code&&fallback?fallback:expected.message;
    response.status(expected.status).json({ error: { code: expected.code, message } });
    return;
  }
  response.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' },
  });
};
