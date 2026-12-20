import { Router, type ErrorRequestHandler, type Request } from "express";
import { createErrorHandler } from "../../common/middleware/error-handler.ts";
import { rateLimit } from "../../common/middleware/rate-limit.ts";
import { resourceId } from "../../common/schemas/resource-id.schema.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  ADMISSION_ERROR_MESSAGES,
  ADMISSION_WRITES_PER_MINUTE,
} from "./constants/event-admissions.constants.ts";
import {
  admissionQuery,
  bookedAdmission,
  directAdmission,
  directAdmissionBatch,
} from "./event-admissions.schema.ts";
import {
  AdmissionCapacityError,
  admitBooking,
  admitDirect,
  appendDirectBatch,
  getAdmission,
  getAdmissionContext,
  listAdmissionTables,
  listAdmissions,
} from "./event-admissions.service.ts";

const defaultAdmissionErrorHandler = createErrorHandler(ADMISSION_ERROR_MESSAGES);
export const admissionErrorHandler: ErrorRequestHandler = (
  error,
  req,
  res,
  next,
) => {
  if (error instanceof AdmissionCapacityError && !res.headersSent) {
    const code =
      error.code === "BOOKING_HOLD_EXCEEDED"
        ? "BOOKING_HOLD_EXCEEDED"
        : "EVENT_CAPACITY_EXCEEDED";
    res.status(error.status).json({
      error: {
        code,
        message: ADMISSION_ERROR_MESSAGES[code],
        maxGuestCount: error.maxGuestCount,
      },
    });
    return;
  }
  defaultAdmissionErrorHandler(error, req, res, next);
};

function actor(req: Request) {
  return {
    token: requireToken(req),
    programId: resourceId.parse(req.params.programId),
  };
}

export function eventAdmissionRoutes() {
  const router = Router({ mergeParams: true });
  const limit = rateLimit(ADMISSION_WRITES_PER_MINUTE);
  router.get("/context", async (req, res) => {
    res.json(await getAdmissionContext(actor(req)));
  });
  router.get("/tables", async (req, res) => {
    res.json(await listAdmissionTables(actor(req), admissionQuery.parse(req.query)));
  });
  router.post("/bookings", limit, async (req, res) => {
    const receipt = await admitBooking(
      actor(req),
      bookedAdmission.parse(req.body),
    );
    res.status(receipt.replayed ? 200 : 201).json(receipt);
  });
  router.post("/walk-ins", limit, async (req, res) => {
    const receipt = await admitDirect(
      actor(req),
      directAdmission.parse(req.body),
    );
    res.status(receipt.replayed ? 200 : 201).json(receipt);
  });
  router.post("/:attendanceId/batches", limit, async (req, res) => {
    const receipt = await appendDirectBatch(
      actor(req),
      resourceId.parse(req.params.attendanceId),
      directAdmissionBatch.parse(req.body),
    );
    res.status(receipt.replayed ? 200 : 201).json(receipt);
  });
  router.get("/", async (req, res) => {
    res.json(await listAdmissions(actor(req), admissionQuery.parse(req.query)));
  });
  router.get("/:attendanceId", async (req, res) => {
    res.json(
      await getAdmission(actor(req), resourceId.parse(req.params.attendanceId)),
    );
  });
  return router;
}
