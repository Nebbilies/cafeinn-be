import { z } from "zod";
import { MAX_UNSIGNED_INT, MAX_UNSIGNED_SMALLINT } from "../../common/constants/database-limits.constants.ts";
import { paginationQuery } from "../../common/pagination.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import { bookingCodeInput, bookingEmail, bookingPhone } from "../event-reservations/event-reservations.public.ts";

const count = z.int().min(0).max(MAX_UNSIGNED_SMALLINT);
const money = z.int().min(0).max(MAX_UNSIGNED_INT);
export const admissionOperationId = z.uuid().transform((value) => value.toLowerCase());
const fields = {
  expectedSessionId: z.uuid(),
  operationId: admissionOperationId,
  guestCount: count.min(1),
  guestConfirmed: z.boolean(),
  expectedSurchargePerPerson: money,
  diningTableId: resourceIdValue.optional(),
};

const representativeName = z.string().trim().min(1).max(100);
const bookingContact = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("PHONE"), value: bookingPhone }),
  z.strictObject({ type: z.literal("EMAIL"), value: bookingEmail }),
]);

export const bookedAdmission = z.strictObject({
  ...fields,
  bookingCode: bookingCodeInput,
  bookingContact,
  representativeName: representativeName.optional(),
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
export const directAdmissionBatch = z.strictObject({
  ...fields,
  source: directSource,
  expectedArrivedGuestCount: count,
});
export const admissionSearch = z.string().trim().min(1).max(100);
export const admissionQuery = paginationQuery.safeExtend({
  search: admissionSearch.optional(),
}).strict();

export const batchMetadata = z.object({
  source: z.enum(["BOOKING", ...directSource.options]),
  diningTableId: resourceIdValue.nullable(),
  representativeName: representativeName.nullable().default(null),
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
export const recordedOperation = z.object({ operationId: z.uuid(), receipt: admissionReceipt });
export const replayDetails = z.object({
  fingerprint: z.string(),
  receipt: admissionReceipt,
});

export type BookedAdmission = z.output<typeof bookedAdmission>;
export type DirectAdmission = z.output<typeof directAdmission>;
export type DirectAdmissionBatch = z.output<typeof directAdmissionBatch>;
export type Admission =
  | (BookedAdmission & { source: "BOOKING" })
  | DirectAdmission
  | (DirectAdmissionBatch & { attendanceId: number });
export type AdmissionQuery = z.output<typeof admissionQuery>;
export type AdmissionReceipt = z.output<typeof admissionReceipt>;
