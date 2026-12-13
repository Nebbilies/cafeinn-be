import type { InvitationChoice } from "../constants/event-invitations.constants.ts";
import type {
  DeliveryAttempt,
  DeliveryJournalEntry,
} from "../event-invitations.schema.ts";

export function deliveryStatus(
  last: Pick<DeliveryAttempt, "state" | "leaseExpiresAt"> | undefined,
  now: Date,
) {
  if (
    last?.state === "CLAIMED" &&
    (!last.leaseExpiresAt || Date.parse(last.leaseExpiresAt) <= now.getTime())
  ) {
    return "UNKNOWN";
  }
  return last?.state ?? "PENDING";
}

export function invitationDeliveryState<T extends DeliveryAttempt>(
  history: ReadonlyMap<number, T>,
  now: Date,
) {
  let latest: T | undefined;
  let accepted = false;
  let uncertain = false;
  for (const entry of history.values()) {
    if (!latest || entry.attempt > latest.attempt) latest = entry;
    accepted ||= entry.state === "SENT";
    uncertain ||= entry.state === "CLAIMED" || entry.state === "UNKNOWN";
  }
  const current = deliveryStatus(latest, now);
  const status = accepted
    ? "SENT"
    : current !== "CLAIMED" && uncertain
      ? "UNKNOWN"
      : current;
  return { latest, status };
}

export function deliveryMayBeClaimed(
  status: ReturnType<typeof deliveryStatus>,
  confirmed: boolean,
) {
  return (
    status === "PENDING" ||
    status === "FAILED" ||
    (status === "UNKNOWN" && confirmed)
  );
}

export function deliveryOutcomeMatches(
  last: DeliveryJournalEntry | undefined,
  claimId: string,
) {
  return last?.state === "CLAIMED" && last.claimId === claimId;
}

export function firstResponseDecision(
  current: "PENDING" | "ACCEPTED" | "DECLINED",
  choice: InvitationChoice,
) {
  if (current !== "PENDING") return { status: current, write: false } as const;
  return {
    status: choice === "accept" ? "ACCEPTED" : "DECLINED",
    write: true,
  } as const;
}

export function responseIsAvailable(
  input: {
    status: string;
    deadline: Date;
    programStatus: string;
    performanceEndsAt: Date;
    artistStatus: string;
    artistDeletedAt: Date | null;
  },
  now: Date,
) {
  return (
    input.status === "PENDING" &&
    input.deadline > now &&
    input.programStatus !== "CANCELLED" &&
    input.performanceEndsAt > now &&
    input.artistStatus === "ACTIVE" &&
    input.artistDeletedAt === null
  );
}
