import { staffPaths } from "./staff-openapi.ts";
import { artistPaths } from "./artists-openapi.ts";
import { programPaths } from "./programs-openapi.ts";
import { publicProgramPaths } from "./public-programs-openapi.ts";
import { expensePaths } from "./expenses-openapi.ts";
import { profitReportPaths } from "./profit-reports-openapi.ts";
import { auditLogPaths } from "./audit-logs-openapi.ts";
import { collectionRefundPaths } from "./collection-refunds-openapi.ts";
import { chargeAdjustmentPaths } from "./charge-adjustments-openapi.ts";
import { operationalMetricPaths } from "./operational-metrics-openapi.ts";
import { menuPaths } from "./menu-openapi.ts";
import { eventInvitationPaths } from "./event-invitations-openapi.ts";
import { eventSchedulePaths } from "./event-schedules-openapi.ts";
import { eventBookingSecuritySchemes, eventReservationPaths } from "./event-reservations-openapi.ts";
import { eventAdmissionPaths } from "./event-admissions-openapi.ts";
import { tablePaths } from "./tables-openapi.ts";
import { roomPaths } from "./rooms-openapi.ts";
import { bookingPaths, roomBookingSecuritySchemes } from "./bookings-openapi.ts";
import { preparationPaths } from "./preparation-queue-openapi.ts";
import { orderPaths } from "./orders-openapi.ts";
import { paymentPaths, paymentSecuritySchemes } from "./payments-openapi.ts";
import { rentalPaths } from "./rentals-openapi.ts";
import { shiftPaths } from "./shifts-openapi.ts";
import { refundPaths } from "./refunds-openapi.ts";

export const openApiDocument = {
  openapi: "3.0.3",
  info: {
    title: "CafeInn API",
    version: "0.1.0",
    description: "HTTP API for CafeInn.",
  },
  servers: [{ url: "/" }],
  tags: [
    { name: "Health", description: "Service liveness." },
    { name: "Artists", description: "Event artist contacts." },
    { name: "Expenses", description: "Period expense records for BM28." },
    {
      name: "Profit reports",
      description: "Period snapshots, review and export for BM28.",
    },
    { name: "Audit logs", description: "Operational audit history." },
    {
      name: "Collection and refund reports",
      description: "BM27 cash movements and reconciliation.",
    },
    {
      name: "Operational metrics",
      description: "Recorded operational activity and evidence status.",
    },
    {
      name: "Menu",
      description: "Staff menu categories, prices, and availability.",
    },
    { name: "Tables", description: "Service areas and dining tables." },
    { name: "Rooms", description: "Study-room directory, pricing policy, and maintenance." },
    {
      name: "Bookings",
      description:
        "Study-room bookings created by staff on a guest's behalf or online by a verified customer, and the internal booking calendar.",
    },
    {
      name: "Rentals",
      description: "Study-room rental detail and lifecycle operations.",
    },
    { name: "Shifts", description: "Cashier shift custody, handover, and drawer reconciliation." },
    {
      name: "Orders",
      description:
        "Counter orders across dine-in, study-room, and takeaway service contexts.",
    },
    {
      name: "Payments",
      description:
        "Order payable sources, collections, payment intents, reconciliation, customer display sessions, and receipt issuance.",
    },
    {
      name: "Refunds",
      description:
        "Item and order cancellations and refund request workflows.",
    },
    {
      name: "Charge adjustments",
      description:
        "Approval-gated pre-collection waivers and reductions on event surcharges and finalized room rental charges.",
    },
  ],
  components: {
    securitySchemes: {
      staffCookie: { type: "apiKey", in: "cookie", name: "cafeinn_session" },
      ...eventBookingSecuritySchemes,
      ...roomBookingSecuritySchemes,
      ...paymentSecuritySchemes,
    },
  },
  paths: {
    ...staffPaths,
    ...artistPaths,
    ...programPaths,
    ...publicProgramPaths,
    ...expensePaths,
    ...profitReportPaths,
    ...auditLogPaths,
    ...collectionRefundPaths,
    ...chargeAdjustmentPaths,
    ...operationalMetricPaths,
    ...menuPaths,
    ...eventInvitationPaths,
    ...eventSchedulePaths,
    ...eventReservationPaths,
    ...eventAdmissionPaths,
    ...tablePaths,
    ...roomPaths,
    ...bookingPaths,
    ...rentalPaths,
    ...preparationPaths,
    ...orderPaths,
    ...paymentPaths,
    ...shiftPaths,
    ...refundPaths,
    "/api/v1/health": {
      get: {
        tags: ["Health"],
        operationId: "getHealth",
        summary: "Check service liveness",
        description: "Returns service status without accessing the database.",
        responses: {
          "200": {
            description: "The service is running.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status", "service"],
                  properties: {
                    status: { type: "string", enum: ["ok"] },
                    service: { type: "string", enum: ["cafeinn-be"] },
                  },
                },
                example: { status: "ok", service: "cafeinn-be" },
              },
            },
          },
        },
      },
    },
  },
};
