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

export const DEFAULT_PAYMENT_QR_TTL_SECONDS = 900;
export const DEFAULT_PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS = 300;
export const MIN_PAYMENT_WEBHOOK_SECRET_LENGTH = 16;
export const vietQrBankBinSchema = z.string().regex(/^\d{6}$/);
export const vietQrAccountNumberSchema = z.string().regex(/^[A-Za-z0-9]{1,55}$/);
const paymentQrTtlSecondsSchema = z.coerce.number().int().min(1);
const paymentWebhookMaxDriftSecondsSchema = z.coerce.number().int().min(1);
const vietQrAccountNameSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0);

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  CORS_ORIGIN: z.union([z.literal('*'), portalOriginSchema]).default(localPortalOrigin),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUSTED_PROXY_IP: z.union([z.ipv4(),z.ipv6()]).optional(),
  SMTP_HOST: z.string().min(1).default('127.0.0.1'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
  SMTP_FROM: z.email().default('cafeinn@example.com'),
  SMTP_USER: z.string().trim().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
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
  VIETQR_BANK_BIN: vietQrBankBinSchema.optional(),
  VIETQR_ACCOUNT_NUMBER: vietQrAccountNumberSchema.optional(),
  VIETQR_ACCOUNT_NAME: vietQrAccountNameSchema.optional(),
  PAYMENT_QR_TTL_SECONDS: paymentQrTtlSecondsSchema.default(
    DEFAULT_PAYMENT_QR_TTL_SECONDS,
  ),
  PAYMENT_WEBHOOK_SECRET: z
    .string()
    .min(MIN_PAYMENT_WEBHOOK_SECRET_LENGTH)
    .optional(),
  PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS: paymentWebhookMaxDriftSecondsSchema.default(
    DEFAULT_PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS,
  ),
  DATABASE_URL: databaseUrlSchema.optional(),
  CLOUDINARY_URL: z.url().refine((value) => {
    const url = new URL(value);
    return url.protocol === 'cloudinary:' && !!url.hostname && !!url.username && !!url.password;
  }).optional(),
});

export type Environment = z.infer<typeof environmentSchema>;

/** Resolved payment settings; optional values are only required when a feature uses them. */
export type PaymentConfig = {
  vietQrBankBin?: string;
  vietQrAccountNumber?: string;
  vietQrAccountName?: string;
  qrTtlSeconds: number;
  webhookSecret?: string;
  webhookMaxDriftSeconds: number;
};

export const defaultPaymentConfig: PaymentConfig = {
  qrTtlSeconds: DEFAULT_PAYMENT_QR_TTL_SECONDS,
  webhookMaxDriftSeconds: DEFAULT_PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS,
};

export function resolvePaymentConfig(
  override: Partial<PaymentConfig> = {},
): PaymentConfig {
  return {
    vietQrBankBin: override.vietQrBankBin,
    vietQrAccountNumber: override.vietQrAccountNumber,
    vietQrAccountName: override.vietQrAccountName,
    qrTtlSeconds: override.qrTtlSeconds ?? defaultPaymentConfig.qrTtlSeconds,
    webhookSecret: override.webhookSecret,
    webhookMaxDriftSeconds:
      override.webhookMaxDriftSeconds ??
      defaultPaymentConfig.webhookMaxDriftSeconds,
  };
}

export function paymentConfigFromEnvironment(
  environment: Environment,
): PaymentConfig {
  return {
    vietQrBankBin: environment.VIETQR_BANK_BIN,
    vietQrAccountNumber: environment.VIETQR_ACCOUNT_NUMBER,
    vietQrAccountName: environment.VIETQR_ACCOUNT_NAME,
    qrTtlSeconds: environment.PAYMENT_QR_TTL_SECONDS,
    webhookSecret: environment.PAYMENT_WEBHOOK_SECRET,
    webhookMaxDriftSeconds: environment.PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS,
  };
}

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
  if (Boolean(result.data.SMTP_USER) !== Boolean(result.data.SMTP_PASS))
    throw new Error('Invalid environment fields: SMTP_USER, SMTP_PASS ' +
      '(must both be set or both omitted)');
  return {
    ...result.data,
    CORS_ORIGIN: corsOrigin === '*' ? corsOrigin : new URL(corsOrigin).origin,
    PUBLIC_APP_ORIGIN: publicOrigin?.origin,
    EVENT_BOOKING_ORIGIN: bookingOrigin?.origin,
  };
}
