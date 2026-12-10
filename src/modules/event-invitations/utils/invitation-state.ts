import type { InvitationChoice } from "../constants/event-invitations.constants.ts";
import type { DeliveryJournalEntry } from "../event-invitations.schema.ts";

export function deliveryMayBeClaimed(last: DeliveryJournalEntry | undefined, now: Date) {
  if (!last || last.state === "PENDING" || last.state === "FAILED") return true;
  return last.state === "CLAIMED" && Date.parse(last.leaseExpiresAt ?? "") <= now.getTime();
}

export function deliveryOutcomeMatches(last: DeliveryJournalEntry | undefined, claimId: string) {
  return last?.state === "CLAIMED" && last.claimId === claimId;
}

export function firstResponseDecision(current: "PENDING" | "ACCEPTED" | "DECLINED", choice: InvitationChoice) {
  if (current !== "PENDING") return { status: current, write: false } as const;
  return { status: choice === "accept" ? "ACCEPTED" : "DECLINED", write: true } as const;
}

export function responseIsAvailable(
  input: {
    status: string;
    deadline: Date;
    programStatus: string;
    programEndsAt: Date;
    artistStatus: string;
    artistDeletedAt: Date | null;
  },
  now: Date,
) {
  return input.status === "PENDING" && input.deadline > now &&
    input.programStatus !== "CANCELLED" && input.programEndsAt > now &&
    input.artistStatus === "ACTIVE" && input.artistDeletedAt === null;
}
