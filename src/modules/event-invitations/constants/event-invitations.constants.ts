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
] as const;
export const INVITATION_DELIVERY_LEASE_MS = 90_000;
export const INVITATION_DELIVERY_SCHEMA = "artist-invitation-delivery/v1";
export const INVITATION_ENTITY = "ArtistInvitation";
export const INVITATION_DELIVERY_ENTITY = "ArtistInvitationDelivery";
