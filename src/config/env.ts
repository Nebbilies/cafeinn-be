import { z } from 'zod';

export const databaseUrlSchema = z.url().startsWith('mysql://');
export const trustedOriginSchema = z.url().refine((value) => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && url.pathname === '/' &&
    !url.search && !url.hash && !url.username && !url.password;
});

export const localPortalOrigin = 'http://localhost:3000';
const portalOriginSchema = trustedOriginSchema;

/**
 * Per-minute request budgets for the study-room availability calendars. The public lookup is
 * anonymous and scrapeable, so it receives the stricter budget; staff reads drive assisted booking.
 */
export const DEFAULT_ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT = 60;
// One shared bucket per caller address: three counter machines at 240 requests each. Trips are
// treated as floods and logged, not as a staff-only quota.
export const DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT = 720;
const perMinuteLimitSchema = z.coerce.number().int().min(1);

/**
 * Study-room availability publishes the booking horizon so callers can bound a date picker:
 * today through `ROOM_BOOKING_HORIZON_DAYS - 1` days ahead in Asia/Ho_Chi_Minh.
 */
export const DEFAULT_ROOM_BOOKING_HORIZON_DAYS = 7;
export const MIN_ROOM_BOOKING_HORIZON_DAYS = 1;
export const MAX_ROOM_BOOKING_HORIZON_DAYS = 365;
const bookingHorizonDaysSchema = z.coerce
  .number()
  .int()
  .min(MIN_ROOM_BOOKING_HORIZON_DAYS)
  .max(MAX_ROOM_BOOKING_HORIZON_DAYS);

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.union([z.literal('*'), portalOriginSchema]).default(localPortalOrigin),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUSTED_PROXY_IP: z.union([z.ipv4(),z.ipv6()]).optional(),
  SMTP_HOST: z.string().min(1).default('127.0.0.1'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_FROM: z.email().default('cafeinn@example.com'),
  RECOVERY_SECRET: z.string().min(32).optional(),
  EVENT_INVITATION_SECRET: z.string().min(32).optional(),
  EVENT_BOOKING_SECRET: z.string().min(32).optional(),
  ROOM_BOOKING_SECRET: z.string().min(32).optional(),
  EVENT_BOOKING_ORIGIN: trustedOriginSchema.optional(),
  PUBLIC_APP_ORIGIN: trustedOriginSchema.optional(),
  ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE: perMinuteLimitSchema.default(
    DEFAULT_ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT,
  ),
  ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE: perMinuteLimitSchema.default(
    DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT,
  ),
  ROOM_BOOKING_HORIZON_DAYS: bookingHorizonDaysSchema.default(
    DEFAULT_ROOM_BOOKING_HORIZON_DAYS,
  ),
  DATABASE_URL: databaseUrlSchema.optional(),
  CLOUDINARY_URL: z.url().refine((value) => {
    const url = new URL(value);
    return url.protocol === 'cloudinary:' && !!url.hostname && !!url.username && !!url.password;
  }).optional(),
});

export type Environment = z.infer<typeof environmentSchema>;

export function readEnvironment(source: NodeJS.ProcessEnv = process.env): Environment {
  const result = environmentSchema.safeParse(source);
  if (!result.success) {
    throw new Error('Invalid environment fields: ' +
      [...new Set(result.error.issues.map((issue) => issue.path.join('.')))].join(', '));
  }
  const corsOrigin = result.data.CORS_ORIGIN;
  const publicOrigin = result.data.PUBLIC_APP_ORIGIN ? new URL(result.data.PUBLIC_APP_ORIGIN) : undefined;
  if (result.data.NODE_ENV === 'production' && publicOrigin && publicOrigin.protocol !== 'https:')
    throw new Error('Invalid environment fields: PUBLIC_APP_ORIGIN');
  const bookingOrigin = result.data.EVENT_BOOKING_ORIGIN ? new URL(result.data.EVENT_BOOKING_ORIGIN) : undefined;
  if (result.data.NODE_ENV === 'production' && bookingOrigin && bookingOrigin.protocol !== 'https:')
    throw new Error('Invalid environment fields: EVENT_BOOKING_ORIGIN');
  if (result.data.ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE >=
    result.data.ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE)
    throw new Error('Invalid environment fields: ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE ' +
      '(must be lower than ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE)');
  return {
    ...result.data,
    CORS_ORIGIN: corsOrigin === '*' ? corsOrigin : new URL(corsOrigin).origin,
    PUBLIC_APP_ORIGIN: publicOrigin?.origin,
    EVENT_BOOKING_ORIGIN: bookingOrigin?.origin,
  };
}
