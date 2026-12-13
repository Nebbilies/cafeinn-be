export const REGISTRATION_CLOSED_REASONS = [
  "CANCELLED",
  "UPDATING",
  "ENDED",
  "REGISTRATION_CLOSED",
  "FULL",
] as const;

export type RegistrationClosedReason = (typeof REGISTRATION_CLOSED_REASONS)[number];
