import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ApiError } from "../../../common/api-error.ts";
import { readEnvironment } from "../../../config/env.ts";
import {
  DEMO_INVITATION_SEED_PATTERN,
  INVITATION_SECRET_PLACEHOLDER_PATTERN,
  INVITATION_TOKEN_BYTES,
  INVITATION_TOKEN_PATTERN,
  type InvitationChoice,
} from "../constants/event-invitations.constants.ts";

function credentials() {
  const { EVENT_INVITATION_SECRET: secret, PUBLIC_APP_ORIGIN: origin } =
    readEnvironment();
  if (!secret || INVITATION_SECRET_PLACEHOLDER_PATTERN.test(secret)) {
    throw new ApiError(
      503,
      "INVITATION_LINKS_UNAVAILABLE",
      "Artist response links are not configured. Set a unique EVENT_INVITATION_SECRET of at least 32 characters.",
    );
  }
  if (!origin) {
    throw new ApiError(
      503,
      "PUBLIC_ORIGIN_UNAVAILABLE",
      "Set PUBLIC_APP_ORIGIN to the trusted public backend origin before sending invitations.",
    );
  }
  return { secret, origin };
}

export function assertInvitationConfiguration() {
  credentials();
}

export function createTokenSeed() {
  return randomBytes(INVITATION_TOKEN_BYTES).toString("hex");
}

export function responseToken(
  id: number,
  action: InvitationChoice,
  seed: string,
  secret = credentials().secret,
) {
  return createHmac("sha256", secret)
    .update(`${id}:${action}:${seed}`)
    .digest("hex");
}

export function validResponseToken(
  id: number,
  action: InvitationChoice,
  seed: string,
  supplied: string,
  secret = credentials().secret,
) {
  if (
    !INVITATION_TOKEN_PATTERN.test(supplied) ||
    !INVITATION_TOKEN_PATTERN.test(seed) ||
    DEMO_INVITATION_SEED_PATTERN.test(seed)
  )
    return false;

  return timingSafeEqual(
    Buffer.from(responseToken(id, action, seed, secret), "hex"),
    Buffer.from(supplied, "hex"),
  );
}

export function invitationLinks(
  id: number,
  acceptSeed: string,
  declineSeed: string,
) {
  const { secret, origin } = credentials();
  const root = `${origin}/invitation-response/${id}`;
  return {
    accept: `${root}/accept?token=${responseToken(id, "accept", acceptSeed, secret)}`,
    decline: `${root}/decline?token=${responseToken(id, "decline", declineSeed, secret)}`,
  };
}
