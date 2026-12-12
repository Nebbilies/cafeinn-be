import { createLogger } from '../../common/logger.ts';
import { readEnvironment } from '../../config/env.ts';
import { sendMail } from '../notifications/mail.service.ts';

export type MailSender = typeof sendMail;

export type MaintenanceNotificationItem =
  | {
      kind: 'TRANSFER';
      bookingId: number;
      recipient: string | null;
      sourceRoomCode: string;
      sourceRoomName: string;
      targetRoomCode: string;
      targetRoomName: string;
      expectedCheckinAt: Date;
      expectedCheckoutAt: Date;
    }
  | {
      kind: 'CANCEL';
      bookingId: number;
      recipient: string | null;
      sourceRoomCode: string;
      sourceRoomName: string;
      reason: string;
      expectedCheckinAt: Date;
      expectedCheckoutAt: Date;
    };

export type MaintenanceNotificationFailure = {
  roomId: number;
  bookingIds: number[];
  resolution: 'TRANSFER' | 'CANCEL' | 'MIXED';
  errorClass: string;
};

function formatInterval(start: Date, end: Date): string {
  return `${start.toISOString()} to ${end.toISOString()}`;
}

/** Reads the configured level without failing when the process environment is minimal or invalid. */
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

function resolveLogLevel(): LogLevel {
  try {
    return readEnvironment().LOG_LEVEL;
  } catch {
    return isLogLevel(process.env.LOG_LEVEL) ? process.env.LOG_LEVEL : 'info';
  }
}

let cachedLogger: ReturnType<typeof createLogger> | undefined;

function getLogger() {
  cachedLogger ??= createLogger(resolveLogLevel());
  return cachedLogger;
}

function summarizeResolution(
  items: readonly MaintenanceNotificationItem[],
): 'TRANSFER' | 'CANCEL' | 'MIXED' {
  const kinds = new Set(items.map((item) => item.kind));
  if (kinds.size > 1) return 'MIXED';
  return items[0]?.kind ?? 'CANCEL';
}

const MAINTENANCE_SUBJECTS: Record<'TRANSFER' | 'CANCEL' | 'MIXED', string> = {
  TRANSFER: 'Study room booking transferred due to maintenance',
  CANCEL: 'Study room booking cancelled due to maintenance',
  MIXED: 'Study room booking updates due to maintenance',
};

function buildMessage(
  items: readonly MaintenanceNotificationItem[],
): { subject: string; text: string } {
  const subject = MAINTENANCE_SUBJECTS[summarizeResolution(items)];

  const lines = items.map((item) => {
    const interval = formatInterval(
      item.expectedCheckinAt,
      item.expectedCheckoutAt,
    );
    if (item.kind === 'TRANSFER') {
      return `Booking #${item.bookingId} (${interval}): moved from ${item.sourceRoomCode} (${item.sourceRoomName}) to ${item.targetRoomCode} (${item.targetRoomName}).`;
    }
    return `Booking #${item.bookingId} (${interval}): cancelled for ${item.sourceRoomCode} (${item.sourceRoomName}). Reason: ${item.reason}`;
  });

  return { subject, text: lines.join('\n') };
}

/** Sends one post-commit email per distinct non-empty recipient; failures are logged and never thrown. */
export async function notifyMaintenanceCustomers(
  roomId: number,
  items: readonly MaintenanceNotificationItem[],
  sender: MailSender = sendMail,
  logFailure: (failure: MaintenanceNotificationFailure) => void = (failure) => {
    getLogger().error(
      { event: 'maintenance_notification_failed', ...failure },
      'Failed to send maintenance notification email',
    );
  },
): Promise<void> {
  const grouped = new Map<string, { recipient: string; items: MaintenanceNotificationItem[] }>();
  for (const item of items) {
    const trimmed = item.recipient?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    const existing = grouped.get(key);
    if (existing) existing.items.push(item);
    else grouped.set(key, { recipient: trimmed, items: [item] });
  }

  await Promise.all(
    [...grouped.values()].map(async ({ recipient, items: recipientItems }) => {
      try {
        const message = buildMessage(recipientItems);
        await sender({
          to: recipient,
          subject: message.subject,
          text: message.text,
        });
      } catch (error) {
        logFailure({
          roomId,
          bookingIds: recipientItems.map((entry) => entry.bookingId),
          resolution: summarizeResolution(recipientItems),
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    }),
  );
}
