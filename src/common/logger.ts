import pino from 'pino';
import { readEnvironment } from '../config/env.ts';

const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

type LogLevel = (typeof LOG_LEVELS)[number];

function isLogLevel(value: string | undefined): value is LogLevel {
  return value !== undefined && (LOG_LEVELS as readonly string[]).includes(value);
}

/** Reads the configured level without failing when the process environment is minimal or invalid. */
export function resolveLogLevel(): LogLevel {
  try {
    return readEnvironment().LOG_LEVEL;
  } catch {
    return isLogLevel(process.env.LOG_LEVEL) ? process.env.LOG_LEVEL : 'info';
  }
}

export function createLogger(level: LogLevel = 'info') {
  return pino({
    level,
    base: { service: 'cafeinn-be' },
    redact: {
      paths: ['password', 'token', 'authorization', 'cookie', 'DATABASE_URL',
        'databaseUrl', 'req.headers.authorization', 'req.headers.cookie'],
      remove: true,
    },
  });
}
