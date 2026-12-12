import type { Request } from 'express';
import { ApiError } from '../../common/api-error.ts';
export const cookieName = 'cafeinn_session';
export function sessionToken(request: Request) {
  return /(?:^|;\s*)cafeinn_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
}
export function requireToken(request: Request) {
  const token = sessionToken(request);
  if (!token) throw new ApiError(401, 'SESSION_REQUIRED');
  return token;
}
