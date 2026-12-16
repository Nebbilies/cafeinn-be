import { createApp } from "./app.ts";
import { loadEnvironment } from "./config/load-env.ts";
import { readEnvironment } from "./config/env.ts";
import { createLogger } from "./common/logger.ts";
import { disconnectDatabase } from "./database/prisma.ts";
import { startScheduleNotificationWorker } from "./modules/event-schedules/schedule-notifications.ts";
import { startEventReservationExpiry } from "./modules/event-reservations/event-reservation-expiry.service.ts";

try {
  loadEnvironment();
  const environment = readEnvironment();
  const logger = createLogger(environment.LOG_LEVEL);
  let stopScheduleNotifications: (() => Promise<void>) | undefined;
  let stopEventExpiry: (() => Promise<void>) | undefined;
  const server = createApp({
    corsOrigin: environment.CORS_ORIGIN,
    trustedProxyIp: environment.TRUSTED_PROXY_IP,
    eventBookingOrigin: environment.EVENT_BOOKING_ORIGIN,
    roomAvailabilityRateLimits: {
      publicPerMinute: environment.ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT_PER_MINUTE,
      staffPerMinute: environment.ROOM_AVAILABILITY_STAFF_RATE_LIMIT_PER_MINUTE,
    },
    roomBookingHorizonDays: environment.ROOM_BOOKING_HORIZON_DAYS,
  }).listen(environment.PORT, () => {
    logger.info({ port: environment.PORT }, "API listening");
    if (!environment.DATABASE_URL) return;
    stopScheduleNotifications = startScheduleNotificationWorker(() => {
      logger.warn(
        "Unable to process one or more pending schedule notifications.",
      );
    });
    stopEventExpiry = startEventReservationExpiry(() => {
      logger.warn("Unable to reconcile one or more event booking holds.");
    });
  });
  server.on("error", () => {
    logger.error("Unable to open the API listener.");
    process.exitCode = 1;
  });
  const shutdown = () => {
    const workersStopped = Promise.all([
      stopScheduleNotifications?.(),
      stopEventExpiry?.(),
    ]);
    const timeout = setTimeout(() => server.closeAllConnections(), 5000);
    timeout.unref();
    server.close(() => {
      void workersStopped
        .then(disconnectDatabase)
        .then(() => {
          clearTimeout(timeout);
          logger.info("API stopped");
        })
        .catch(() => {
          logger.error("Unable to close database resources.");
          process.exitCode = 1;
        });
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch {
  process.stderr.write(
    "Unable to start the API. Check the environment configuration.\n",
  );
  process.exitCode = 1;
}
