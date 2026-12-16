import type { RequestHandler } from 'express';
import { ApiError } from '../api-error.ts';
import { MILLISECONDS_PER_MINUTE } from '../constants/time.constants.ts';
import { createLogger, resolveLogLevel } from '../logger.ts';

export type RateLimitLogDetails = {
  event: 'rate_limit_exceeded';
  method: string;
  route: string;
  address: string;
  limit: number;
};

export type RateLimitLogger = {
  warn: (details: RateLimitLogDetails, message: string) => void;
};

let defaultLogger: RateLimitLogger | undefined;

function getDefaultLogger(): RateLimitLogger {
  defaultLogger ??= createLogger(resolveLogLevel());
  return defaultLogger;
}

// Per-process limit for the single Express demo instance. Expired buckets are swept lazily.
// The first rejection in each bucket window logs a warning so a flood gate trip is visible.
export function rateLimit(max: number, logger?: RateLimitLogger): RequestHandler {
  const buckets = new Map<string, { count: number; end: number }>();
  let sweepAt = 0;
  return (req, _res, next) => {
    const now = Date.now();
    if (now >= sweepAt) {
      for (const [key, bucket] of buckets) if (bucket.end <= now) buckets.delete(key);
      sweepAt = now + MILLISECONDS_PER_MINUTE;
    }
    const key = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    let bucket = buckets.get(key);
    if (!bucket || bucket.end <= now) {
      bucket = { count: 0, end: now + MILLISECONDS_PER_MINUTE };
      buckets.set(key, bucket);
    }
    if (++bucket.count > max) {
      if (bucket.count === max + 1) {
        (logger ?? getDefaultLogger()).warn(
          {
            event: 'rate_limit_exceeded',
            method: req.method,
            route: `${req.baseUrl}${req.route?.path ?? req.path}`,
            address: key,
            limit: max,
          },
          'Rate limit exceeded; requests from this address are rejected until the window resets.',
        );
      }
      return next(new ApiError(429, 'RATE_LIMITED'));
    }
    next();
  };
}
