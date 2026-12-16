import { startHoldExpirySweep } from './modules/bookings/bookings.expiry.ts';
import { startEventReservationExpiry } from './modules/event-reservations/event-reservation-expiry.service.ts';
import { startScheduleNotificationWorker } from './modules/event-schedules/schedule-notifications.ts';

/** A periodic reconciler: it reports a failed pass and returns its own stop function. */
export type PeriodicWorker = (onFailure: () => void) => () => Promise<void>;

/** One reconciler the API runs while it has a database to reconcile. */
export type DatabaseWorker = {
  /** Warning the API logs when one pass fails. */
  failureMessage: string;
  start: PeriodicWorker;
};

/**
 * The reconcilers that need the database: schedule notifications, event booking holds, and study
 * room holds. HTTP handling, liveness, and the offline suite must work without a database, so the
 * API starts these only when `DATABASE_URL` is configured.
 */
export const DATABASE_WORKERS: readonly DatabaseWorker[] = [
  {
    failureMessage: 'Unable to process one or more pending schedule notifications.',
    start: startScheduleNotificationWorker,
  },
  {
    failureMessage: 'Unable to reconcile one or more event booking holds.',
    start: startEventReservationExpiry,
  },
  {
    failureMessage: 'Unable to release one or more expired study-room holds.',
    start: startHoldExpirySweep,
  },
];

/**
 * Starts every database worker once when a database is configured, and nothing at all when it is
 * not. Returns the stop function the shutdown path awaits, which clears every cadence and waits
 * for the passes in flight.
 */
export function startDatabaseWorkers(
  databaseUrl: string | undefined,
  reportFailure: (message: string) => void,
  workers: readonly DatabaseWorker[] = DATABASE_WORKERS,
): () => Promise<void> {
  if (!databaseUrl) return () => Promise.resolve();
  const stops = workers.map((worker) =>
    worker.start(() => reportFailure(worker.failureMessage)),
  );
  return async () => {
    await Promise.all(stops.map((stop) => stop()));
  };
}
