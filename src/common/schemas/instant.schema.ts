import { z } from 'zod';
import {
  EXCESS_TIMESTAMP_PRECISION_PATTERN,
  MAX_SUPPORTED_TIMESTAMP_MS,
  MIN_SUPPORTED_TIMESTAMP_MS,
} from '../constants/date-time-limits.constants.ts';

export const instant = z.iso.datetime({ offset: true })
  .refine(
    (value) => !EXCESS_TIMESTAMP_PRECISION_PATTERN.test(value),
    'Instant supports at most three fractional-second digits.',
  )
  .refine((value) => {
    const time = Date.parse(value);
    return time >= MIN_SUPPORTED_TIMESTAMP_MS && time <= MAX_SUPPORTED_TIMESTAMP_MS;
  }, 'Instant is outside the supported MySQL timestamp range.');
