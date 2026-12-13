import type { ArtistInvitation, AssignmentStatus } from "../../../generated/prisma/client.ts";

type ProposalResponse = Pick<ArtistInvitation, "status" | "responseDeadline" | "commitmentReleasedAt">;

export function confirmation(invitation: ProposalResponse | null): AssignmentStatus {
  if (invitation?.status === "ACCEPTED" && !invitation.commitmentReleasedAt) return "PARTICIPATING";
  if (invitation?.status === "PENDING" && invitation.responseDeadline.getTime() > Date.now()) return "PENDING";
  return "NOT_PARTICIPATING";
}
