import express from "express";
import { authRoutes } from "./modules/auth/auth.routes.ts";
import { employees } from "./modules/employees/employees.routes.ts";
import { artistsRoutes } from "./modules/artists/artists.routes.ts";
import { auditLogRoutes } from "./modules/audit-logs/audit-logs.routes.ts";
import { collectionRefundRoutes } from "./modules/collection-refunds/collection-refunds.routes.ts";
import { operationalMetricsRoutes } from "./modules/operational-metrics/operational-metrics.routes.ts";
import { ApiError } from "./common/api-error.ts";
import cors from "cors";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { openApiDocument } from "./config/openapi.ts";
import { healthRoutes } from "./modules/health/health.routes.ts";
import { errorHandler } from "./common/middleware/error-handler.ts";
import {
  DEFAULT_ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT,
  DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT,
  DEFAULT_ROOM_BOOKING_HORIZON_DAYS,
  localPortalOrigin,
} from "./config/env.ts";
import {
  programsRoutes,
  recurringBatchRoutes,
} from "./modules/programs/programs.routes.ts";
import { publicProgramRoutes } from "./modules/programs/public-programs.routes.ts";
import {
  invitationResponseRoutes,
  invitationStaffRoutes,
} from "./modules/event-invitations/event-invitations.routes.ts";
import { invitationStaffErrorHandler } from "./modules/event-invitations/event-invitations.errors.ts";
import {
  publicScheduleRoutes,
  saveScheduleDraftPath,
  scheduleErrorHandler,
  scheduleRoutes,
} from "./modules/event-schedules/event-schedules.routes.ts";
import { MAX_SCHEDULE_DRAFT_BODY_BYTES } from "./modules/event-schedules/constants/event-schedule-limits.constants.ts";
import { expensesRoutes } from "./modules/expenses/expenses.routes.ts";
import { profitReportsRoutes } from "./modules/profit-reports/profit-reports.routes.ts";
import { menuRoutes } from "./modules/menu/menu.routes.ts";
import { publicMenuRoutes } from "./modules/menu/public-menu.routes.ts";
import { serviceAreaRoutes } from "./modules/tables/service-areas.routes.ts";
import { diningTableRoutes } from "./modules/tables/dining-tables.routes.ts";
import {
  createRoomRoutes,
  type RoomAvailabilityRateLimits,
} from "./modules/rooms/rooms.routes.ts";
import { preparationRoutes } from "./modules/preparation-queue/preparation-queue.routes.ts";

const programSchedulePath = "/api/v1/programs/:programId";
const defaultRoomAvailabilityRateLimits: RoomAvailabilityRateLimits = {
  publicPerMinute: DEFAULT_ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT,
  staffPerMinute: DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT,
};

export function createApp({
  corsOrigin = localPortalOrigin,
  trustedProxyIp,
  roomAvailabilityRateLimits = defaultRoomAvailabilityRateLimits,
  roomBookingHorizonDays = DEFAULT_ROOM_BOOKING_HORIZON_DAYS,
}: {
  corsOrigin?: string;
  trustedProxyIp?: string;
  roomAvailabilityRateLimits?: RoomAvailabilityRateLimits;
  roomBookingHorizonDays?: number;
} = {}) {
  const { roomRoutes, publicRoomRoutes } = createRoomRoutes({
    ...roomAvailabilityRateLimits,
    bookingHorizonDays: roomBookingHorizonDays,
  });
  const app = express();
  const staffOrigin = corsOrigin === "*" ? localPortalOrigin : corsOrigin;
  app.disable("x-powered-by");
  if (trustedProxyIp) app.set("trust proxy", trustedProxyIp);
  app.use(helmet());
  app.use(
    cors((request, callback) => {
      const origin = request.headers.origin;
      if (corsOrigin === "*") request.res?.vary("Origin");
      if (origin === staffOrigin)
        return callback(null, { origin: staffOrigin, credentials: true });
      callback(null, { origin: corsOrigin === "*" ? "*" : false });
    }),
  );
  app.use("/invitation-response", invitationResponseRoutes);
  app.get("/api-docs.json", (_request, response) => {
    response.json(openApiDocument);
  });
  const swaggerOptions = {
    customSiteTitle: "CafeInn API docs",
    swaggerOptions: { url: "/api-docs.json", validatorUrl: null },
  };
  app.use(
    "/api-docs",
    // Allow local HTTP documentation assets without changing API security headers.
    helmet.contentSecurityPolicy({
      directives: { upgradeInsecureRequests: null },
    }),
    swaggerUi.serveFiles(undefined, swaggerOptions),
    swaggerUi.setup(undefined, swaggerOptions),
  );
  app.use("/api/v1", healthRoutes);
  app.use(
    [
      "/api/v1/auth",
      "/api/v1/employees",
      "/api/v1/artists",
      "/api/v1/audit-logs",
      "/api/v1/collection-refund-reports",
      "/api/v1/reports",
      "/api/v1/programs",
      "/api/v1/recurring-batches",
      "/api/v1/expenses",
      "/api/v1/profit-reports",
      "/api/v1/menu",
      "/api/v1/areas",
      "/api/v1/tables",
      "/api/v1/rooms",
      "/api/v1/public/rooms",
      "/api/v1/preparation-queue",
    ],
    (req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      if (
        !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
        ((req.headers.origin && req.headers.origin !== staffOrigin) ||
          (!req.headers.origin &&
            req.headers["sec-fetch-site"] === "cross-site"))
      ) {
        return next(
          new ApiError(
            403,
            "ORIGIN_REJECTED",
            "This request came from an untrusted website.",
          ),
        );
      }
      next();
    },
  );
  app.put(programSchedulePath + saveScheduleDraftPath, express.json({ limit: MAX_SCHEDULE_DRAFT_BODY_BYTES }));
  app.use(express.json({ limit: "1mb" }));
  app.use("/api/v1/auth", authRoutes(staffOrigin.startsWith("https://")));
  app.use("/api/v1/employees", employees);
  app.use("/api/v1/artists", artistsRoutes);
  app.use("/api/v1/audit-logs", auditLogRoutes);
  app.use("/api/v1/collection-refund-reports", collectionRefundRoutes);
  app.use("/api/v1/reports", operationalMetricsRoutes);
  app.use(
    "/api/v1/programs/:programId/invitations",
    invitationStaffRoutes,
    invitationStaffErrorHandler,
  );
  app.use(programSchedulePath, scheduleRoutes, scheduleErrorHandler);
  app.use(
    "/api/v1/public/programs",
    publicScheduleRoutes,
    scheduleErrorHandler,
  );
  app.use("/api/v1/programs", programsRoutes);
  app.use("/api/v1/public/programs", publicProgramRoutes);
  app.use("/api/v1/recurring-batches", recurringBatchRoutes);
  app.use("/api/v1/expenses", expensesRoutes);
  app.use("/api/v1/profit-reports", profitReportsRoutes);
  app.use("/api/v1/menu", menuRoutes);
  app.use("/api/v1/public/menu", publicMenuRoutes);
  app.use("/api/v1/areas", serviceAreaRoutes);
  app.use("/api/v1/tables", diningTableRoutes);
  app.use("/api/v1/rooms", roomRoutes);
  app.use("/api/v1/public/rooms", publicRoomRoutes);
  app.use("/api/v1/preparation-queue", preparationRoutes);
  app.use((_request, response) => {
    response
      .status(404)
      .json({ error: { code: "NOT_FOUND", message: "Resource not found." } });
  });
  app.use(errorHandler);
  return app;
}
