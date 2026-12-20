import { Router, type ErrorRequestHandler, type Request } from "express";
import { createErrorHandler } from "../../common/middleware/error-handler.ts";
import { rateLimit } from "../../common/middleware/rate-limit.ts";
import { resourceId } from "../../common/schemas/resource-id.schema.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import { sendMail } from "../notifications/mail.service.ts";
import { BOOKING_REQUESTS_PER_MINUTE } from "./constants/event-reservations.constants.ts";
import {
  requestBookingCode, verifiedBookingEmail, verifyManagementCode, type BookingMailer,
} from "./event-booking-verification.service.ts";
import { BookingTermsChanged } from "./event-reservations.policy.ts";
import {
  bookingReference, guestLookup, managementConfirmation, onlineCreation, staffCancellation,
  staffBookingReference, staffCreation, staffLookup, verificationRequest,
} from "./event-reservations.schema.ts";
import {
  cancelEventBooking, createOnlineBooking, createStaffBooking, getBookingTerms,
  lookupOwnBookings, lookupStaffBookings, resendEventConfirmation,
} from "./event-reservations.service.ts";

function programId(request: Request) {
  return resourceId.parse(request.params.programId);
}

function guest(request: Request) {
  return { email: verifiedBookingEmail(request.headers.authorization) };
}

function staff(request: Request) {
  const token = requireToken(request);
  return { token, programId: programId(request) };
}

const bookingErrors = createErrorHandler({
  INVALID_INPUT: "Check the event, booking reference, and submitted fields.",
  SESSION_REQUIRED: "Sign in as staff to manage event bookings.",
  STAFF_SESSION_CHANGED: "Your staff session changed. Review the booking again.",
  FORBIDDEN: "Your staff account does not have permission to manage event bookings.",
  PROGRAM_NOT_FOUND: "The program was not found.",
  AREA_NOT_FOUND: "The event venue was not found.",
  AREA_UNAVAILABLE: "The event venue is unavailable for reservations.",
  INVALID_BOOKING_CODE: "The verification code is invalid, expired, or already used.",
  BOOKING_ACCESS_REQUIRED: "Verify your booking email to continue.",
  EVENT_BOOKING_VERIFICATION_UNAVAILABLE: "Email verification is currently unavailable.",
  EVENT_BOOKING_EVENT_NOT_FOUND: "The published special event was not found.",
  EVENT_BOOKING_NOT_FOUND: "The booking was not found.",
  EVENT_REGISTRATION_CLOSED: "Registration for this event is closed.",
  EVENT_BOOKING_DUPLICATE: "This phone number already has an active reservation for this event.",
  EVENT_CAPACITY_EXCEEDED: "There are fewer places available than requested.",
  EVENT_BOOKING_CONFLICT: "The booking changed while processing the request. Reload and retry.",
  BOOKING_ALREADY_CHECKED_IN: "This group has already started checking in.",
  BOOKING_HOLD_UNAVAILABLE: "This reservation has no active hold.",
  BOOKING_CANCELLATION_CLOSED: "The self-cancellation deadline has passed.",
  BOOKING_CONFIRMATION_UNAVAILABLE: "This booking is no longer eligible for a confirmation resend.",
  RATE_LIMITED: "Wait before trying again.",
});

export const eventBookingErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (error instanceof BookingTermsChanged && !res.headersSent) {
    res.status(error.status).json({
      error: { code: error.code, message: error.message },
      currentTerms: error.currentTerms,
    });
    return;
  }
  bookingErrors(error, req, res, next);
};

export function publicEventBookingRoutes(mailer: BookingMailer = sendMail) {
  const router = Router();
  router.get("/programs/:programId/booking-terms", async (req, res) => {
    res.json(await getBookingTerms(programId(req)));
  });
  router.post("/programs/:programId/bookings", rateLimit(BOOKING_REQUESTS_PER_MINUTE.create), async (req, res) => {
    res.status(201).json(await createOnlineBooking(programId(req), onlineCreation.parse(req.body), mailer));
  });
  router.post("/event-bookings/verification/request", rateLimit(BOOKING_REQUESTS_PER_MINUTE.requestCode), async (req, res) => {
    res.status(202).json(await requestBookingCode(verificationRequest.parse(req.body), mailer));
  });
  router.post("/event-bookings/verification/confirm", rateLimit(BOOKING_REQUESTS_PER_MINUTE.verifyCode), async (req, res) => {
    res.json(await verifyManagementCode(managementConfirmation.parse(req.body)));
  });
  router.post("/event-bookings/lookup", rateLimit(BOOKING_REQUESTS_PER_MINUTE.lookup), async (req, res) => {
    const { email } = guest(req);
    res.json(await lookupOwnBookings(email, guestLookup.parse(req.body ?? {})));
  });
  router.post("/event-bookings/cancel", rateLimit(BOOKING_REQUESTS_PER_MINUTE.cancel), async (req, res) => {
    res.json(await cancelEventBooking(guest(req), bookingReference.parse(req.body).bookingCode));
  });
  router.post("/event-bookings/resend", rateLimit(BOOKING_REQUESTS_PER_MINUTE.guestResend), async (req, res) => {
    res.json(await resendEventConfirmation(guest(req), bookingReference.parse(req.body).bookingCode, mailer));
  });
  router.use(eventBookingErrorHandler);
  return router;
}

export function staffEventBookingRoutes(mailer: BookingMailer = sendMail) {
  const router = Router({ mergeParams: true });
  router.post("/", async (req, res) => {
    const { token, programId: id } = staff(req);
    res.status(201).json(await createStaffBooking(token, id, staffCreation.parse(req.body), mailer));
  });
  router.post("/lookup", async (req, res) => {
    const { token, programId: id } = staff(req);
    res.json(await lookupStaffBookings(token, id, staffLookup.parse(req.body)));
  });
  router.post("/cancel", async (req, res) => {
    const actor = staff(req);
    const { bookingCode, reason, expectedSessionId } = staffCancellation.parse(req.body);
    res.json(await cancelEventBooking({ ...actor, expectedSessionId }, bookingCode, reason));
  });
  router.post("/resend", rateLimit(BOOKING_REQUESTS_PER_MINUTE.staffResend), async (req, res) => {
    const actor = staff(req);
    const { bookingCode, expectedSessionId } = staffBookingReference.parse(req.body);
    res.json(await resendEventConfirmation({ ...actor, expectedSessionId }, bookingCode, mailer));
  });
  router.use(eventBookingErrorHandler);
  return router;
}
