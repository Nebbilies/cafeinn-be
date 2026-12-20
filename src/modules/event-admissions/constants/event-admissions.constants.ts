import { MILLISECONDS_PER_MINUTE } from "../../../common/constants/time.constants.ts";

export const EARLY_ADMISSION_MS = 15 * MILLISECONDS_PER_MINUTE;
export const ADMISSION_BODY_LIMIT_BYTES = 8 * 1024;
export const ADMISSION_WRITES_PER_MINUTE = 60;
export const ADMISSION_WRITE_ATTEMPTS = 3;

export const ADMISSION_ERROR_MESSAGES = {
  STAFF_SESSION_CHANGED: "The staff session changed. Review the arrival again.",
  INVALID_INPUT: "Check the event, confirmation, and submitted fields.",
  SESSION_REQUIRED: "Sign in as staff to record event arrivals.",
  FORBIDDEN:
    "Your staff account does not have permission to record event arrivals.",
  EVENT_ADMISSION_EVENT_NOT_FOUND: "Only special events support admission.",
  EVENT_ATTENDANCE_NOT_FOUND: "This attendance was not found in the event.",
  EVENT_BOOKING_NOT_FOUND:
    "This booking was not found in the event. Try its contact details.",
  EVENT_ATTENDANCE_BOOKING_LINKED: "Use booking check-in or direct admission for additional guests.",
  EVENT_ATTENDANCE_ARRIVALS_CHANGED: "The number already admitted changed. Review the attendance and count the new arrivals.",
  BOOKING_CONTACT_MISMATCH: "The contact does not match the booking.",
  EVENT_ADMISSION_CLOSED: "This event is closed for admission.",
  EVENT_ADMISSION_UPDATING:
    "Admission is paused while the event schedule is being updated.",
  BOOKING_ALREADY_ARRIVED:
    "The booking has already arrived in full. Admit additional guests as direct arrivals.",
  BOOKING_HOLD_UNAVAILABLE:
    "This booking has no active hold. Use direct admission if places are available.",
  BOOKING_ARRIVALS_CHANGED:
    "The number already admitted changed. Review the booking and count the new arrivals.",
  BOOKING_HOLD_EXCEEDED:
    "This batch exceeds the booking's remaining hold. Admit additional guests separately.",
  EVENT_CAPACITY_EXCEEDED:
    "This event has fewer places available than requested.",
  DIRECT_ADMISSION_ACTIVE_BOOKING:
    "This phone has an active hold. Check in the reservation first.",
  DIRECT_ADMISSION_CONFIRM_NEW_GUESTS:
    "This phone matches a previous record. Verify that these guests are new.",
  SURCHARGE_NOT_ACCEPTED:
    "The guests must accept the surcharge before admission.",
  EVENT_SURCHARGE_CHANGED:
    "The surcharge changed. Review the current price and confirm again.",
  EVENT_SURCHARGE_OUT_OF_RANGE:
    "The surcharge for this batch exceeds the supported amount.",
  EVENT_ADMISSION_TABLE_OUTSIDE_AREA:
    "The selected table is outside the event area.",
  ADMISSION_OPERATION_CONFLICT:
    "This operation ID has already been used for another submission.",
  EVENT_ADMISSION_CONFLICT:
    "The event changed while processing the request. Reload and retry.",
} satisfies Record<string, string>;
