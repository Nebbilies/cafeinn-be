import { z } from "zod";
import { MAX_UNSIGNED_INT, MAX_UNSIGNED_SMALLINT } from "../../common/constants/database-limits.constants.ts";
import { paginationQuery } from "../../common/pagination.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import { bookingCodeInput, bookingPhone } from "../event-reservations/utils/booking-validation.ts";

const count = z.int().min(0).max(MAX_UNSIGNED_SMALLINT);
const money = z.int().min(0).max(MAX_UNSIGNED_INT);
const fields = {
  operationId: z.uuid().transform((value) => value.toLowerCase()),
  guestCount: count.min(1),
  guestConfirmed: z.boolean(),
  expectedSurchargePerPerson: money,
  diningTableId: resourceIdValue.optional(),
};

export const bookedAdmission = z.strictObject({
  ...fields,
  bookingCode: bookingCodeInput,
  expectedArrivedGuestCount: count,
});
export const directSource = z.enum(["WALK_IN", "ALREADY_SEATED"]);
export const directAdmission = z.strictObject({
  ...fields,
  source: directSource,
  contactName: z.string().trim().min(1).max(100),
  phone: bookingPhone,
  newGuestsConfirmed: z.boolean().default(false),
});
export const admissionQuery = paginationQuery.safeExtend({
  search: z.string().trim().min(1).max(100).optional(),
}).strict();

export const batchMetadata = z.object({
  source: z.enum(["BOOKING", ...directSource.options]),
  diningTableId: resourceIdValue.nullable(),
});
export const admissionReceipt = z.object({
  attendanceId: resourceIdValue,
  checkInId: resourceIdValue,
  surchargeId: resourceIdValue,
  guestCount: count,
  unitPrice: money,
  amount: money,
  bookingCode: bookingCodeInput.nullable(),
  bookingStatus: z.enum(["PARTIALLY_ARRIVED", "ARRIVED"]).nullable(),
  bookingArrivedGuestCount: count.nullable(),
  bookingHeldGuestCount: count.nullable(),
  arrived: z.int().nonnegative(),
  held: z.int().nonnegative(),
  remaining: count,
  createdAt: z.iso.datetime(),
});
export const replayDetails = z.object({
  fingerprint: z.string(),
  receipt: admissionReceipt,
});

export type BookedAdmission = z.output<typeof bookedAdmission>;
export type DirectAdmission = z.output<typeof directAdmission>;
export type Admission = (BookedAdmission & { source: "BOOKING" }) | DirectAdmission;
export type AdmissionQuery = z.output<typeof admissionQuery>;
export type AdmissionReceipt = z.output<typeof admissionReceipt>;
