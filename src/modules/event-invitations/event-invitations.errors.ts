import { createErrorHandler } from "../../common/middleware/error-handler.ts";

const staffMessages = {
  INVALID_INPUT: "Check the request fields and try again.",
  SESSION_REQUIRED: "Sign in with an active staff account to continue.",
  FORBIDDEN: "Your account does not have permission to manage event invitations.",
  ORIGIN_REJECTED: "This request came from an untrusted website.",
  PROGRAM_NOT_FOUND: "The program was not found.",
  AREA_NOT_FOUND: "The program area was not found.",
  AREA_UNAVAILABLE: "The program area is not active for events.",
  DUPLICATE_IDENTIFIER: "An invitation with these details already exists.",
  STALE_PROGRAM: "The program changed. Reload it and try again.",
};

export const invitationStaffErrorHandler = createErrorHandler(staffMessages);
