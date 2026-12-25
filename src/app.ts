import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { authRoutes } from "./modules/auth/auth.routes.ts";
import { employees } from "./modules/employees/employees.routes.ts";
import { artistsRoutes } from "./modules/artists/artists.routes.ts";
import { auditLogRoutes } from "./modules/audit-logs/audit-logs.routes.ts";
import { collectionRefundRoutes } from "./modules/collection-refunds/collection-refunds.routes.ts";
import { chargeAdjustmentRoutes } from "./modules/charge-adjustments/charge-adjustments.routes.ts";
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
  resolvePaymentConfig,
  type PaymentConfig,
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
import { bookingRoutes } from "./modules/bookings/bookings.routes.ts";
import {
  roomBookingOnlineErrorHandler,
  roomBookingOnlineRoutes,
} from "./modules/bookings/bookings.online.routes.ts";
import { ROOM_BOOKING_BODY_LIMIT_BYTES } from "./modules/bookings/bookings.online.constants.ts";
import { preparationRoutes } from "./modules/preparation-queue/preparation-queue.routes.ts";
import { orderRoutes } from "./modules/orders/orders.routes.ts";
import {
  orderCancellationRoutes,
  refundRoutes,
} from "./modules/refunds/refunds.routes.ts";
import {
  paymentOrderRoutes,
  paymentRoutes,
  paymentWebhookRoutes,
  publicDisplayRoutes,
} from "./modules/payments/payments.routes.ts";
import type { DisplaySessionServiceDeps } from "./modules/payments/payments.display.types.ts";
import type { ReceiptServiceDeps } from "./modules/payments/payments.receipt.types.ts";
import { rentalRoutes } from "./modules/rentals/rentals.routes.ts";
import { shiftRoutes } from "./modules/shifts/shifts.routes.ts";
import {
  admissionErrorHandler,
  eventAdmissionRoutes,
} from "./modules/event-admissions/event-admissions.routes.ts";
import { ADMISSION_BODY_LIMIT_BYTES } from "./modules/event-admissions/constants/event-admissions.constants.ts";
import {
  eventBookingErrorHandler,
  publicEventBookingRoutes,
  staffEventBookingRoutes,
} from "./modules/event-reservations/event-reservations.routes.ts";
import type { BookingMailer } from "./modules/event-reservations/event-booking-verification.service.ts";
import { BOOKING_BODY_LIMIT_BYTES } from "./modules/event-reservations/constants/event-reservations.constants.ts";

const programSchedulePath = "/api/v1/programs/:programId";
const publicProgramsPath = "/api/v1/public/programs";
const publicProgramReadPaths = [
  publicProgramsPath,
  publicProgramsPath + "/:programId",
  publicProgramsPath + "/:programId/schedule",
];
const publicBookingPaths = [
  "/api/v1/public/event-bookings",
  "/api/v1/public/programs/:programId/bookings",
  "/api/v1/public/programs/:programId/booking-terms",
];
const publicRoomBookingPaths = ["/api/v1/public/room-bookings"];
const publicRoomAvailabilityPath = "/api/v1/public/rooms/availability";
const defaultRoomAvailabilityRateLimits: RoomAvailabilityRateLimits = {
  publicPerMinute: DEFAULT_ROOM_AVAILABILITY_PUBLIC_RATE_LIMIT,
  staffPerMinute: DEFAULT_ROOM_AVAILABILITY_STAFF_RATE_LIMIT,
};

function trustedWrites(origins: ReadonlySet<string>): RequestHandler {
  return (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const origin = req.headers.origin;
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      (origin
        ? !origins.has(origin)
        : req.headers["sec-fetch-site"] === "cross-site")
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
  };
}

/**
 * Gate shared by the anonymous booking surfaces: only the configured customer origins may write,
 * bodies stay small, and nothing is cached. Errors from the origin check and the body parser are
 * translated by the module's own handler, so they surface before any route runs.
 */
function publicBookingGate(
  origins: ReadonlySet<string>,
  bodyLimitBytes: number,
  errors: ErrorRequestHandler,
): (RequestHandler | ErrorRequestHandler)[] {
  return [
    cors({ origin: (origin, callback) => callback(null, origin && origins.has(origin) ? origin : false) }),
    trustedWrites(origins),
    express.json({ limit: bodyLimitBytes }),
    errors,
  ];
}

export function createApp({
  corsOrigin = localPortalOrigin,
  trustedProxyIp,
  eventBookingOrigin,
  bookingMailer,
  roomAvailabilityRateLimits = defaultRoomAvailabilityRateLimits,
  roomBookingHorizonDays = DEFAULT_ROOM_BOOKING_HORIZON_DAYS,
  paymentConfig,
  displayDeps,
  receiptDeps,
}: {
  corsOrigin?: string;
  trustedProxyIp?: string;
  eventBookingOrigin?: string;
  bookingMailer?: BookingMailer;
  roomAvailabilityRateLimits?: RoomAvailabilityRateLimits;
  roomBookingHorizonDays?: number;
  paymentConfig?: Partial<PaymentConfig>;
  displayDeps?: DisplaySessionServiceDeps;
  receiptDeps?: ReceiptServiceDeps;
} = {}) {
  const resolvedPaymentConfig = resolvePaymentConfig(paymentConfig);
  const { roomRoutes, publicRoomRoutes } = createRoomRoutes({
    ...roomAvailabilityRateLimits,
    bookingHorizonDays: roomBookingHorizonDays,
  });
  const app = express();
  const staffOrigin = corsOrigin === "*" ? localPortalOrigin : corsOrigin;
  const bookingOrigins = new Set([
    staffOrigin,
    eventBookingOrigin ?? staffOrigin,
  ]);
  app.disable("x-powered-by");
  if (trustedProxyIp) app.set("trust proxy", trustedProxyIp);
  app.use(helmet());
  app.use(
    publicBookingPaths,
    ...publicBookingGate(bookingOrigins, BOOKING_BODY_LIMIT_BYTES, eventBookingErrorHandler),
  );
  app.use(
    publicRoomBookingPaths,
    ...publicBookingGate(
      bookingOrigins,
      ROOM_BOOKING_BODY_LIMIT_BYTES,
      roomBookingOnlineErrorHandler,
    ),
  );
  app.use("/api/v1/public", publicEventBookingRoutes(bookingMailer));
  app.use(
    "/api/v1/public/room-bookings",
    roomBookingOnlineRoutes({
      mailer: bookingMailer,
      bookingHorizonDays: roomBookingHorizonDays,
    }),
  );
  const customerReadCors = cors((request, callback) => {
    const origin = request.headers.origin;
    const method =
      request.method === "OPTIONS"
        ? request.headers["access-control-request-method"]
        : request.method;
    const allowed =
      origin &&
      origin !== staffOrigin &&
      origin === eventBookingOrigin &&
      (method === "GET" || method === "HEAD");
    callback(null, {
      origin: allowed ? origin : false,
      methods: ["GET", "HEAD"],
    });
  });
  app.get(publicProgramReadPaths, customerReadCors);
  app.options(publicProgramReadPaths, customerReadCors);
  app.get(publicRoomAvailabilityPath, customerReadCors);
  app.options(publicRoomAvailabilityPath, customerReadCors);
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
    "/api/v1/webhooks/payments",
    paymentWebhookRoutes(resolvedPaymentConfig),
  );
  app.use("/api/v1/public/display", publicDisplayRoutes(displayDeps));
  app.use(
    [
      "/api/v1/auth",
      "/api/v1/employees",
      "/api/v1/artists",
      "/api/v1/audit-logs",
      "/api/v1/collection-refund-reports",
      "/api/v1/charge-adjustments",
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
      "/api/v1/bookings",
      "/api/v1/room-rentals",
      "/api/v1/preparation-queue",
      "/api/v1/orders",
      "/api/v1/payments",
      "/api/v1/refunds",
      "/api/v1/shifts",
    ],
    trustedWrites(new Set([staffOrigin])),
  );
  app.put(
    programSchedulePath + saveScheduleDraftPath,
    express.json({ limit: MAX_SCHEDULE_DRAFT_BODY_BYTES }),
  );
  app.use(
    programSchedulePath + "/bookings",
    express.json({ limit: BOOKING_BODY_LIMIT_BYTES }),
    eventBookingErrorHandler,
  );
  app.use(
    programSchedulePath + "/admissions",
    express.json({ limit: ADMISSION_BODY_LIMIT_BYTES }),
    eventAdmissionRoutes(),
    admissionErrorHandler,
  );
  app.use(express.json({ limit: "1mb" }));
  app.use("/api/v1/auth", authRoutes(staffOrigin.startsWith("https://")));
  app.use("/api/v1/employees", employees);
  app.use("/api/v1/artists", artistsRoutes);
  app.use("/api/v1/audit-logs", auditLogRoutes);
  app.use("/api/v1/collection-refund-reports", collectionRefundRoutes);
  app.use("/api/v1/charge-adjustments", chargeAdjustmentRoutes);
  app.use("/api/v1/reports", operationalMetricsRoutes);
  app.use(
    "/api/v1/programs/:programId/invitations",
    invitationStaffRoutes,
    invitationStaffErrorHandler,
  );
  app.use(programSchedulePath, scheduleRoutes, scheduleErrorHandler);
  app.use(
    programSchedulePath + "/bookings",
    staffEventBookingRoutes(bookingMailer),
  );
  app.use(publicProgramsPath, publicScheduleRoutes, scheduleErrorHandler);
  app.use("/api/v1/programs", programsRoutes);
  app.use(publicProgramsPath, publicProgramRoutes);
  app.use("/api/v1/recurring-batches", recurringBatchRoutes);
  app.use("/api/v1/expenses", expensesRoutes);
  app.use("/api/v1/profit-reports", profitReportsRoutes);
  app.use("/api/v1/menu", menuRoutes);
  app.use("/api/v1/public/menu", publicMenuRoutes);
  app.use("/api/v1/areas", serviceAreaRoutes);
  app.use("/api/v1/tables", diningTableRoutes);
  app.use("/api/v1/rooms", roomRoutes);
  app.use("/api/v1/public/rooms", publicRoomRoutes);
  app.use("/api/v1/bookings", bookingRoutes());
  app.use("/api/v1/room-rentals", rentalRoutes);
  app.use("/api/v1/preparation-queue", preparationRoutes);
  app.use("/api/v1/orders", paymentOrderRoutes(resolvedPaymentConfig));
  app.use("/api/v1/orders", orderCancellationRoutes);
  app.use("/api/v1/orders", orderRoutes);
  app.use(
    "/api/v1/payments",
    paymentRoutes({ display: displayDeps, receipt: receiptDeps }),
  );
  app.use("/api/v1/refunds", refundRoutes);
  app.use("/api/v1/shifts", shiftRoutes);
  app.use((_request, response) => {
    response
      .status(404)
      .json({ error: { code: "NOT_FOUND", message: "Resource not found." } });
  });
  app.use(errorHandler);
  return app;
}
