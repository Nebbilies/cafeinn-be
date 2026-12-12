import { z } from "zod";
import { instant } from "../../common/schemas/instant.schema.ts";
import { paginatedResponse, paginationQuery } from "../../common/pagination.ts";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_INT,
} from "../../common/constants/database-limits.constants.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import { InvitationStatus } from "../../generated/prisma/enums.ts";
import {
  INVITATION_CHOICES,
  INVITATION_DELIVERY_SCHEMA,
  INVITATION_DELIVERY_STATES,
  INVITATION_TOKEN_PATTERN,
  MAX_INVITATION_CONTENT_LENGTH,
  MAX_WITHDRAW_REASON_LENGTH,
} from "./constants/event-invitations.constants.ts";

export const programId = positiveIntId.transform(Number);
export const invitationId = positiveIntId.transform(Number);
export const choice = z.enum(INVITATION_CHOICES);
export const responseBearer = z.string().regex(INVITATION_TOKEN_PATTERN);
export const invitationResponseSubmission = z
  .object({ token: responseBearer })
  .strict();
const invitationStatus = z.enum(InvitationStatus);
const deliveryStatus = z.enum(INVITATION_DELIVERY_STATES);
export const createInvitation = z
  .object({
    artistId: z.number().int().min(1).max(MAX_SIGNED_INT),
    scheduleVersionId: z
      .int()
      .min(1)
      .max(MAX_SIGNED_INT)
      .optional()
      .describe(
        "Use the latest draft's proposed program interval for a replacement invitation.",
      ),
    startsAt: instant,
    endsAt: instant,
    content: z.string().trim().min(1).max(MAX_INVITATION_CONTENT_LENGTH),
    fee: z
      .number()
      .int()
      .min(0)
      .max(MAX_UNSIGNED_INT)
      .describe(
        "Proposed artist performance fee in whole VND. Zero denotes an unpaid performance.",
      ),
    responseDeadline: instant,
  })
  .strict()
  .refine((input) => Date.parse(input.startsAt) < Date.parse(input.endsAt), {
    message: "Performance end must be later than its start.",
    path: ["endsAt"],
  });
export const withdrawInvitation = z
  .object({ reason: z.string().trim().min(1).max(MAX_WITHDRAW_REASON_LENGTH) })
  .strict();
export const retryInvitationEmail = z
  .object({
    confirmUncertainAttempt: z
      .int()
      .positive()
      .optional()
      .describe(
        "Confirmation is required only when delivery.status is UNKNOWN. Send the current delivery.attempts value. Resending is refused when any attempt was accepted and delivery.status is SENT.",
      ),
  })
  .strict();
export const invitationListParameters = {
  artistId: positiveIntId.transform(Number).optional(),
  status: invitationStatus.optional(),
  startsAfter: instant.optional(),
  endsBefore: instant.optional(),
};
export const listInvitations = paginationQuery
  .safeExtend(invitationListParameters)
  .strict();
export const invitationDtoSchema = z
  .object({
    id: z.number().int().positive(),
    programId: z.number().int().positive(),
    title: z
      .string()
      .min(1)
      .describe("Invitation title generated from the program name."),
    artistId: z.number().int().positive(),
    artistName: z.string(),
    startsAt: z.iso.datetime(),
    endsAt: z.iso.datetime(),
    content: z.string(),
    fee: z.number().int().nonnegative(),
    responseDeadline: z.iso.datetime(),
    status: invitationStatus,
    commitmentReleasedAt: z.iso
      .datetime()
      .optional()
      .describe(
        "When the confirmed commitment was released, preserving the artist's recorded response.",
      ),
    respondedAt: z.iso.datetime().nullable(),
    snapshotStale: z
      .literal(true)
      .optional()
      .describe(
        "The latest invitation could not be read after email processing. Status and response time come from the earlier snapshot. Reload the invitation for the current values.",
      ),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso
      .datetime()
      .describe(
        "Last update of the invitation record, independent of mail delivery attempts.",
      ),
    delivery: z.object({
      status: deliveryStatus.describe(
        "SENT means the SMTP relay accepted at least one attempt. UNKNOWN means a previous attempt may have been accepted and resending requires confirmation.",
      ),
      attempts: z.number().int().nonnegative(),
      lastAttemptAt: z.iso.datetime().nullable(),
    }),
    deliveryWarning: z
      .object({
        code: z.string(),
        message: z.string().min(1),
      })
      .optional()
      .describe(
        "A warning from email processing or from reading the latest invitation details after creation or retry. The response retains any committed delivery outcome from the current attempt.",
      ),
  })
  .strict();
export const invitationPageSchema = paginatedResponse(invitationDtoSchema);
export const responseOutputSchema = z
  .object({
    status: z.enum(["ACCEPTED", "DECLINED"]),
    message: z.string().min(1),
    respondedAt: z.iso.datetime().nullable(),
  })
  .strict();
export const deliveryJournalSchema = z
  .object({
    schema: z.literal(INVITATION_DELIVERY_SCHEMA),
    state: deliveryStatus,
    attempt: z.int().nonnegative(),
    claimId: z.uuid().optional(),
    leaseExpiresAt: z.iso.datetime({ offset: true }).optional(),
    recipient: z.email(),
    subject: z.string().min(1).max(255),
    context: z.object({
      artist: z.string(),
      program: z.string(),
      startsAt: z.string(),
      endsAt: z.string(),
      content: z.string(),
      fee: z.int().nonnegative(),
      deadline: z.string(),
    }),
    changedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export const deliveryAttemptSchema = deliveryJournalSchema
  .pick({
    state: true,
    attempt: true,
    changedAt: true,
    leaseExpiresAt: true,
  })
  .extend({
    leaseExpiresAt: deliveryJournalSchema.shape.leaseExpiresAt.nullable(),
  });

export type DeliveryAttempt = z.infer<typeof deliveryAttemptSchema>;
export type DeliveryJournalEntry = z.infer<typeof deliveryJournalSchema>;
export type DeliveryOutcome = Extract<
  DeliveryJournalEntry["state"],
  "SENT" | "FAILED" | "UNKNOWN"
>;
export type ResponseOutcome = z.infer<typeof responseOutputSchema>;
export type CreateInvitationInput = z.infer<typeof createInvitation>;
export type InvitationDto = z.infer<typeof invitationDtoSchema>;
export type InvitationListQuery = z.infer<typeof listInvitations>;
