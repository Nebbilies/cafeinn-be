import type { RequestHandler } from 'express';
import { ApiError } from '../api-error.ts';
import { MILLISECONDS_PER_MINUTE } from '../constants/time.constants.ts';

// Per-process limit for the single Express demo instance. Expired buckets are swept lazily.
export function rateLimit(max: number): RequestHandler {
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
    if (++bucket.count > max) return next(new ApiError(429, 'RATE_LIMITED'));
    next();
  };
}
