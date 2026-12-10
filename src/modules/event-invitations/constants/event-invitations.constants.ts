export const INVITATION_RESPONSE_LIMIT = 30;
export const INVITATION_TOKEN_BYTES = 32;
export const INVITATION_TOKEN_PATTERN = /^[a-f0-9]{64}$/;
export const DEMO_INVITATION_SEED_PATTERN = /^0{16,}/;
export const INVITATION_SECRET_PLACEHOLDER_PATTERN =
  /^(?:placeholder|change.?me|replace-with|example|0{32,})/i;
export const MAX_INVITATION_CONTENT_LENGTH = 10_000;
export const MAX_WITHDRAW_REASON_LENGTH = 255;

export const INVITATION_CHOICES = ["accept", "decline"] as const;
export type InvitationChoice = (typeof INVITATION_CHOICES)[number];
export const INVITATION_DELIVERY_STATES = [
  "PENDING",
  "CLAIMED",
  "SENT",
  "FAILED",
  "UNKNOWN",
] as const;
export const INVITATION_DELIVERY_LEASE_MS = 90_000;
export const INVITATION_DELIVERY_SCHEMA = "artist-invitation-delivery/v1";
export const INVITATION_ENTITY = "ArtistInvitation";
export const INVITATION_DELIVERY_ENTITY = "ArtistInvitationDelivery";

export const INVITATION_DELIVERY_WARNINGS = {
  recipient: {
    code: "DELIVERY_RECIPIENT_CHANGED",
    message: "The artist's email address has changed. Withdraw this invitation only if it is still unanswered. Check for SUPERSEDED before issuing a new invitation to the current address.",
  },
  claim: {
    code: "DELIVERY_ATTEMPT_UNAVAILABLE",
    message: "The invitation was saved. This request could not start an email attempt. Check the delivery state before retrying.",
  },
  outcome: {
    code: "DELIVERY_OUTCOME_UNRECORDED",
    message: "The email attempt ended, but its outcome could not be saved. Check the mail relay before resending.",
  },
  state: {
    code: "DELIVERY_STATE_UNAVAILABLE",
    message: "The latest invitation details could not be loaded. Reload the invitation before resending.",
  },
} as const;

export type InvitationDeliveryWarning =
  (typeof INVITATION_DELIVERY_WARNINGS)[keyof typeof INVITATION_DELIVERY_WARNINGS];
