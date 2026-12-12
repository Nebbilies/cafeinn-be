import { randomUUID } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { EVENTS_MANAGE_PERMISSION } from "../../common/constants/permissions.constants.ts";
import { pageResult } from "../../common/pagination.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import { sendMail } from "../notifications/mail.service.ts";
import { confirmedMailFailure } from "../notifications/utils/mail-outcome.ts";
import {
  lockProgramContext,
  requireProgramArea,
  requireLatestDraftInterval,
} from "../programs/programs.public.ts";
import type {
  CreateInvitationInput,
  DeliveryAttempt,
  DeliveryJournalEntry,
  DeliveryOutcome,
  InvitationDto,
  InvitationListQuery,
  ResponseOutcome,
} from "./event-invitations.schema.ts";
import * as repository from "./event-invitations.repository.ts";
import {
  INVITATION_DELIVERY_LEASE_MS,
  INVITATION_DELIVERY_SCHEMA,
  INVITATION_DELIVERY_WARNINGS,
  INVITATION_ENTITY,
  type InvitationChoice,
  type InvitationDeliveryWarning,
} from "./constants/event-invitations.constants.ts";
import {
  assertInvitationConfiguration,
  createTokenSeed,
  invitationLinks,
  validResponseToken,
} from "./utils/invitation-links.ts";
import {
  invitationEmail,
  invitationTitle,
} from "./utils/invitation-messages.ts";
import {
  deliveryMayBeClaimed,
  deliveryOutcomeMatches,
  firstResponseDecision,
  invitationDeliveryState,
  responseIsAvailable,
} from "./utils/invitation-state.ts";
import { validInterval } from "../../common/utils/time-interval.ts";
import type { InvitationStatus } from "../../generated/prisma/enums.ts";

const api = (status: number, code: string, message: string) =>
  new ApiError(status, code, message);

function invalidInvitationInterval() {
  return api(
    422,
    "INVALID_INVITATION_INTERVAL",
    "The performance must fit within one Vietnam calendar day of the program, and the response deadline must be future and no later than its start.",
  );
}

export type DeliveryClaim = {
  id: number;
  artistId: number;
  claimId: string;
  attempt: number;
  recipient: string;
  subject: string;
  context: DeliveryJournalEntry["context"];
  links: ReturnType<typeof invitationLinks>;
};
function responseTime(details: unknown, createdAt?: Date) {
  if (
    details &&
    typeof details === "object" &&
    !Array.isArray(details) &&
    "respondedAt" in details &&
    typeof details.respondedAt === "string"
  )
    return details.respondedAt;
  return createdAt?.toISOString() ?? null;
}
type InvitationApiRow = {
  id: number;
  programId: number;
  programName: string;
  artistId: number;
  artist?: { stageName: string };
  artistName?: string | null;
  commitmentReleasedAt?: Date | null;
  startsAt: Date;
  endsAt: Date;
  content: string;
  fee: number;
  responseDeadline: Date;
  status: InvitationStatus;
  createdAt: Date;
  updatedAt: Date;
};

function invitationContext(
  row: Pick<
    InvitationApiRow,
    "startsAt" | "endsAt" | "content" | "fee" | "responseDeadline"
  >,
  artist: string,
  program: string,
): DeliveryJournalEntry["context"] {
  return {
    artist,
    program,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    content: row.content,
    fee: row.fee,
    deadline: row.responseDeadline.toISOString(),
  };
}

function deliveryDto(
  history: ReadonlyMap<number, DeliveryAttempt>,
  now = new Date(),
) {
  const { latest, status } = invitationDeliveryState(history, now);
  return {
    status,
    attempts: latest?.attempt ?? 0,
    lastAttemptAt: latest?.attempt ? latest.changedAt : null,
  };
}

function effectiveInvitationStatus(
  status: InvitationStatus,
  deadline: Date,
  now: Date,
) {
  return status === "PENDING" && deadline <= now ? "EXPIRED" : status;
}

function dto(
  row: InvitationApiRow,
  history: ReadonlyMap<number, DeliveryAttempt>,
  response?: { createdAt: Date; details: unknown } | null,
  now = new Date(),
) {
  return {
    id: row.id,
    programId: row.programId,
    title: invitationTitle(row.programName),
    artistId: row.artistId,
    artistName: row.artist?.stageName ?? row.artistName ?? "",
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    content: row.content,
    fee: Number(row.fee),
    responseDeadline: row.responseDeadline.toISOString(),
    status: effectiveInvitationStatus(row.status, row.responseDeadline, now),
    ...(row.commitmentReleasedAt
      ? { commitmentReleasedAt: row.commitmentReleasedAt.toISOString() }
      : {}),
    respondedAt: response
      ? responseTime(response.details, response.createdAt)
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    delivery: deliveryDto(history, now),
  };
}

type DeliveryAttemptResult = {
  delivery?: ReturnType<typeof deliveryDto>;
  warning?: InvitationDeliveryWarning;
  startFailure?: { error: unknown };
};

async function readAfterDelivery(
  token: string,
  program: number,
  previous: ReturnType<typeof dto>,
  attempt: DeliveryAttemptResult,
): Promise<InvitationDto> {
  try {
    const current = await detail(token, program, previous.id);
    return {
      ...current,
      ...(attempt.warning && { deliveryWarning: attempt.warning }),
    };
  } catch {
    return {
      ...previous,
      snapshotStale: true,
      delivery: attempt.delivery ?? previous.delivery,
      deliveryWarning: attempt.warning ?? INVITATION_DELIVERY_WARNINGS.state,
    };
  }
}
export async function list(
  token: string,
  program: number,
  query: InvitationListQuery,
) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const programSummary = await repository.findProgramSummary(tx, program);
    if (!programSummary)
      throw api(404, "PROGRAM_NOT_FOUND", "The program was not found.");
    const now = new Date();
    const { rows, totalItems } = await repository.invitationPage(
      tx,
      program,
      query,
      now,
    );
    const items = rows.flatMap((row) =>
      row.id === null
        ? []
        : [
            dto(
              {
                id: row.id,
                programId: row.programId!,
                programName: programSummary.name,
                artistId: row.artistId!,
                startsAt: row.startsAt!,
                endsAt: row.endsAt!,
                content: row.content!,
                fee: Number(row.fee!),
                responseDeadline: row.responseDeadline!,
                status: row.status as InvitationStatus,
                createdAt: row.createdAt!,
                updatedAt: row.updatedAt!,
                artistName: row.artistName,
                commitmentReleasedAt: row.commitmentReleasedAt,
              },
              repository.parseDeliveryAttempts(row.delivery),
              row.response
                ? {
                    details: row.response,
                    createdAt: row.respondedAt ?? row.createdAt!,
                  }
                : null,
              now,
            ),
          ],
    );
    return pageResult(items, query, totalItems);
  }, "RepeatableRead");
}
async function readInvitation(tx: Transaction, program: number, id: number) {
  const found = await repository.invitationDetail(tx, program, id);
  if (!found)
    throw api(
      404,
      "INVITATION_NOT_FOUND",
      "The invitation was not found in this program.",
    );
  return dto(
    { ...found.row, programName: found.row.program.name },
    found.delivery,
    found.response,
  );
}

export async function detail(token: string, program: number, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    return readInvitation(tx, program, id);
  }, "RepeatableRead");
}
export async function create(
  token: string,
  programId: number,
  input: CreateInvitationInput,
  mailer: typeof sendMail = sendMail,
) {
  const created = await transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    assertInvitationConfiguration();
    const draftArea =
      input.scheduleVersionId === undefined
        ? undefined
        : (
            await requireLatestDraftInterval(
              tx,
              programId,
              input.scheduleVersionId,
            )
          ).areaId;
    const program = await lockProgramContext(tx, programId, draftArea);
    if (program.status === "CANCELLED" || program.endsAt <= new Date())
      throw api(
        409,
        "PROGRAM_NOT_ELIGIBLE",
        "Choose a future program that has not been cancelled.",
      );
    const interval =
      input.scheduleVersionId === undefined
        ? program
        : await requireLatestDraftInterval(
            tx,
            programId,
            input.scheduleVersionId,
          );
    if (draftArea !== undefined && interval.areaId !== draftArea)
      throw api(
        409,
        "STALE_PROGRAM",
        "The draft venue changed. Reload it and try again.",
      );
    await requireProgramArea(tx, interval.areaId);
    await repository.lockArtist(tx, input.artistId);
    const artist = await repository.findArtist(tx, input.artistId);
    if (!artist || artist.deletedAt || artist.status !== "ACTIVE")
      throw api(422, "ARTIST_UNAVAILABLE", "Choose an active artist contact.");
    const startsAt = new Date(input.startsAt),
      endsAt = new Date(input.endsAt),
      deadline = new Date(input.responseDeadline);
    const now = new Date();
    if (
      !validInterval(startsAt, endsAt) ||
      startsAt < interval.startsAt ||
      endsAt > interval.endsAt ||
      deadline <= now ||
      deadline > startsAt
    )
      throw invalidInvitationInterval();
    if (
      await repository.duplicateProposal(tx, {
        programId,
        artistId: artist.id,
        startsAt,
        endsAt,
        now,
      })
    )
      throw api(
        409,
        "INVITATION_CONFLICT",
        "An active invitation already exists for this artist and performance interval.",
      );
    const acceptSeed = createTokenSeed(),
      declineSeed = createTokenSeed();
    const createdAt = new Date();
    if (deadline <= createdAt) throw invalidInvitationInterval();
    const invitation = await repository.createInvitation(tx, {
      programId,
      artistId: artist.id,
      startsAt,
      endsAt,
      content: input.content,
      fee: input.fee,
      responseDeadline: deadline,
      acceptToken: acceptSeed,
      declineToken: declineSeed,
    });
    const journal: DeliveryJournalEntry = {
      schema: INVITATION_DELIVERY_SCHEMA,
      state: "PENDING",
      attempt: 0,
      recipient: artist.email,
      subject: invitationTitle(program.name),
      context: invitationContext(invitation, artist.stageName, program.name),
      changedAt: createdAt.toISOString(),
    };
    await repository.appendDeliveryJournal(
      tx,
      invitation.id,
      journal,
      actor.id,
    );
    await audit(tx, {
      employeeId: actor.id,
      action: "RECORD_CREATED",
      entityType: INVITATION_ENTITY,
      entityKey: { id: invitation.id },
      details: { status: "PENDING", programId, artistId: artist.id },
    });
    return {
      invitation: dto(
        {
          ...invitation,
          artistName: artist.stageName,
          programName: program.name,
        },
        new Map([[0, journal]]),
      ),
      actorId: actor.id,
    };
  });

  let attempt: DeliveryAttemptResult;
  try {
    attempt = await attemptDelivery(
      created.invitation.id,
      created.actorId,
      mailer,
    );
  } catch (error) {
    attempt = { warning: deliveryStartWarning(error) };
  }
  return readAfterDelivery(token, programId, created.invitation, attempt);
}

function requireCurrentRecipient(recipient: string, currentEmail: string) {
  if (recipient !== currentEmail) {
    const warning = INVITATION_DELIVERY_WARNINGS.recipient;
    throw api(409, warning.code, warning.message);
  }
}

function deliveryStartWarning(error: unknown) {
  const warnings = INVITATION_DELIVERY_WARNINGS;
  return error instanceof ApiError && error.code === warnings.recipient.code
    ? warnings.recipient
    : warnings.claim;
}

async function claimDelivery(
  id: number,
  employeeId: number,
  confirmUncertainAttempt?: number,
) {
  return transaction(async (tx) => {
    const initial = await repository.findInvitation(tx, id);
    if (!initial)
      throw api(404, "INVITATION_NOT_FOUND", "The invitation was not found.");
    await lockProgramContext(tx, initial.programId);
    await repository.lockArtist(tx, initial.artistId);
    await repository.lockInvitation(tx, id);
    const invitation = await repository.findInvitation(tx, id);
    if (!invitation)
      throw api(404, "INVITATION_NOT_FOUND", "The invitation was not found.");
    const history = await repository.deliveryHistory(tx, id);
    const now = new Date();
    const { latest: last, status } = invitationDeliveryState(history, now);
    if (!last) return null;
    if (status === "SENT") {
      throw api(
        409,
        "DELIVERY_ALREADY_SUCCEEDED",
        "The mail server has already accepted this invitation email.",
      );
    }
    if (!canUseInvitation(invitation, now)) return null;
    requireCurrentRecipient(last.recipient, invitation.artist.email);
    if (
      confirmUncertainAttempt !== undefined &&
      confirmUncertainAttempt !== last.attempt
    ) {
      throw api(
        409,
        "DELIVERY_ATTEMPT_CHANGED",
        "The delivery attempt has changed. Reload the invitation before resending.",
      );
    }
    if (status === "UNKNOWN" && confirmUncertainAttempt === undefined) {
      throw api(
        409,
        "DELIVERY_CONFIRMATION_REQUIRED",
        "The previous email may have been accepted. Reload the invitation and explicitly confirm a resend of the current attempt.",
      );
    }
    if (!deliveryMayBeClaimed(status, confirmUncertainAttempt !== undefined))
      return null;
    const links = invitationLinks(
      id,
      invitation.acceptToken,
      invitation.declineToken,
    );
    const claimId = randomUUID(),
      attempt = last.attempt + 1;
    const journal: DeliveryJournalEntry = {
      ...last,
      state: "CLAIMED",
      attempt,
      claimId,
      leaseExpiresAt: new Date(
        now.getTime() + INVITATION_DELIVERY_LEASE_MS,
      ).toISOString(),
      changedAt: now.toISOString(),
    };
    await repository.appendDeliveryJournal(tx, id, journal, employeeId);
    return {
      journal,
      claim: {
        id,
        artistId: initial.artistId,
        claimId,
        attempt,
        recipient: last.recipient,
        subject: last.subject,
        context: last.context,
        links,
      },
    };
  });
}
async function completeDelivery(
  claim: DeliveryClaim,
  state: DeliveryOutcome,
  employeeId: number,
) {
  return transaction(async (tx) => {
    const initial = await repository.findInvitation(tx, claim.id);
    if (!initial) return;
    await lockProgramContext(tx, initial.programId);
    await repository.lockArtist(tx, initial.artistId);
    await repository.lockInvitation(tx, claim.id);
    const history = await repository.deliveryHistory(tx, claim.id);
    if (!deliveryOutcomeMatches(history.get(claim.attempt), claim.claimId))
      return deliveryDto(history);
    const entry: DeliveryJournalEntry = {
      schema: INVITATION_DELIVERY_SCHEMA,
      state,
      attempt: claim.attempt,
      claimId: claim.claimId,
      recipient: claim.recipient,
      subject: claim.subject,
      context: claim.context,
      changedAt: new Date().toISOString(),
    };
    await repository.appendDeliveryJournal(tx, claim.id, entry, employeeId);
    if (state === "SENT")
      await audit(tx, {
        employeeId,
        action: "INVITATION_SENT",
        entityType: INVITATION_ENTITY,
        entityKey: { id: claim.id },
        details: {
          programId: initial.programId,
          deliveryStatus: "SENT",
          attempt: claim.attempt,
        },
      });
    history.set(entry.attempt, entry);
    return deliveryDto(history);
  });
}

export async function submitInvitationEmail(
  claim: DeliveryClaim,
  mailer: typeof sendMail,
): Promise<DeliveryOutcome> {
  let message: ReturnType<typeof invitationEmail>;
  try {
    message = invitationEmail(claim.context, claim.links);
  } catch {
    return "FAILED";
  }
  try {
    await mailer({
      to: claim.recipient,
      subject: claim.subject,
      text: message.text,
      html: message.html,
    });
  } catch (error) {
    return confirmedMailFailure(error) ? "FAILED" : "UNKNOWN";
  }
  return "SENT";
}

async function attemptDelivery(
  id: number,
  employeeId: number,
  mailer: typeof sendMail,
  confirmUncertainAttempt?: number,
): Promise<DeliveryAttemptResult> {
  const claimed = await claimDelivery(id, employeeId, confirmUncertainAttempt);
  if (!claimed) return {};
  const { claim, journal } = claimed;
  const attempt: DeliveryAttemptResult = {};

  let submission: Promise<DeliveryOutcome> | undefined;
  try {
    await transaction(async (tx) => {
      await repository.lockArtist(tx, claim.artistId);
      await repository.lockInvitation(tx, claim.id);
      const history = await repository.deliveryHistory(tx, claim.id);
      const invitation = await repository.findInvitation(tx, claim.id);
      const now = new Date();
      const { latest, status } = invitationDeliveryState(history, now);
      if (
        !deliveryOutcomeMatches(latest, claim.claimId) ||
        status !== "CLAIMED" ||
        !invitation ||
        !canUseInvitation(invitation, now)
      )
        return;
      requireCurrentRecipient(claim.recipient, invitation.artist.email);

      // Start the mailer under the same row lock used to replace claims.
      // The transaction releases the lock without waiting for SMTP's reply.
      submission = submitInvitationEmail(claim, mailer);
    });
  } catch (error) {
    if (!submission) {
      attempt.startFailure = { error };
      attempt.warning = deliveryStartWarning(error);
    }
  }
  // A claim that never started SMTP is a confirmed failure. Completion checks ownership again.
  try {
    const outcome = submission ? await submission : "FAILED";
    const delivery = await completeDelivery(claim, outcome, employeeId);
    if (delivery) attempt.delivery = delivery;
  } catch {
    attempt.warning = submission
      ? INVITATION_DELIVERY_WARNINGS.outcome
      : (attempt.warning ?? INVITATION_DELIVERY_WARNINGS.claim);
  }
  attempt.delivery ??= deliveryDto(new Map([[journal.attempt, journal]]));
  return attempt;
}
export async function retry(
  token: string,
  program: number,
  id: number,
  {
    mailer = sendMail,
    confirmUncertainAttempt,
  }: {
    mailer?: typeof sendMail;
    confirmUncertainAttempt?: number;
  } = {},
) {
  const previous = await transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    return {
      actorId: actor.id,
      invitation: await readInvitation(tx, program, id),
    };
  }, "RepeatableRead");
  const attempt = await attemptDelivery(
    id,
    previous.actorId,
    mailer,
    confirmUncertainAttempt,
  );
  if (attempt.startFailure) throw attempt.startFailure.error;
  return readAfterDelivery(token, program, previous.invitation, attempt);
}
export async function withdraw(
  token: string,
  program: number,
  id: number,
  reason: string,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const current = await repository.findProgramSummary(tx, program);
    if (!current)
      throw api(404, "PROGRAM_NOT_FOUND", "The program was not found.");
    await lockProgramContext(tx, program);
    let found = await repository.findProgramInvitation(tx, program, id);
    if (!found)
      throw api(
        404,
        "INVITATION_NOT_FOUND",
        "The invitation was not found in this program.",
      );
    await repository.lockArtist(tx, found.artistId);
    await repository.lockInvitation(tx, id);
    found = await repository.findProgramInvitation(tx, program, id);
    if (!found)
      throw api(
        404,
        "INVITATION_NOT_FOUND",
        "The invitation was not found in this program.",
      );
    if (found.status === "SUPERSEDED") return readInvitation(tx, program, id);
    const updated =
      found.status === "PENDING"
        ? await repository.updateUnexpiredPendingInvitation(
            tx,
            id,
            "SUPERSEDED",
          )
        : 0;
    if (updated !== 1)
      throw api(
        409,
        "INVITATION_NOT_PENDING",
        "Only an unanswered invitation before its deadline can be withdrawn.",
      );
    await audit(tx, {
      employeeId: actor.id,
      action: "RECORD_UPDATED",
      entityType: INVITATION_ENTITY,
      entityKey: { id },
      details: {
        action: "withdrawn",
        reason,
        withdrawnAt: new Date().toISOString(),
      },
    });
    return readInvitation(tx, program, id);
  });
}

type FoundInvitation = NonNullable<
  Awaited<ReturnType<typeof repository.findInvitation>>
>;

function canUseInvitation(invitation: FoundInvitation, now: Date) {
  return responseIsAvailable(
    {
      status: invitation.status,
      deadline: invitation.responseDeadline,
      programStatus: invitation.program.status,
      programEndsAt: invitation.program.endsAt,
      artistStatus: invitation.artist.status,
      artistDeletedAt: invitation.artist.deletedAt,
    },
    now,
  );
}

function requireValidResponseLink(
  invitation: FoundInvitation | null,
  id: number,
  action: InvitationChoice,
  suppliedToken: string,
) {
  if (invitation) {
    const seed =
      action === "accept" ? invitation.acceptToken : invitation.declineToken;
    if (validResponseToken(id, action, seed, suppliedToken)) return invitation;
  }
  throw api(404, "INVITATION_NOT_FOUND", "This invitation link is invalid.");
}

function requireAvailableResponse(invitation: FoundInvitation, now: Date) {
  if (!canUseInvitation(invitation, now)) throw invitationUnavailable();
}

function invitationUnavailable() {
  return api(
    410,
    "INVITATION_UNAVAILABLE",
    "This invitation has expired, been withdrawn, or is no longer available.",
  );
}

function recordedResponseMessage(status: "ACCEPTED" | "DECLINED") {
  return `Your response was already recorded as ${status.toLowerCase()}.`;
}

export async function previewResponse(
  id: number,
  action: InvitationChoice,
  token: string,
) {
  return transaction(async (tx) => {
    const invitation = requireValidResponseLink(
      await repository.findInvitation(tx, id),
      id,
      action,
      token,
    );
    if (invitation.status === "ACCEPTED" || invitation.status === "DECLINED") {
      return {
        kind: "recorded" as const,
        message: recordedResponseMessage(invitation.status),
      };
    }
    requireAvailableResponse(invitation, new Date());
    return {
      kind: "confirmation" as const,
      context: invitationContext(
        invitation,
        invitation.artist.stageName,
        invitation.program.name,
      ),
    };
  });
}

export async function respond(
  id: number,
  action: InvitationChoice,
  suppliedToken: string,
): Promise<ResponseOutcome> {
  return transaction(async (tx) => {
    const before = requireValidResponseLink(
      await repository.findInvitation(tx, id),
      id,
      action,
      suppliedToken,
    );
    await lockProgramContext(tx, before.programId);
    await repository.lockArtist(tx, before.artistId);
    await repository.lockInvitation(tx, id);
    const invitation = requireValidResponseLink(
      await repository.findInvitation(tx, id),
      id,
      action,
      suppliedToken,
    );
    if (invitation.status === "ACCEPTED" || invitation.status === "DECLINED") {
      const recorded = await repository.responseAudit(tx, id);
      return {
        status: invitation.status,
        message: recordedResponseMessage(invitation.status),
        respondedAt: responseTime(recorded?.details, recorded?.createdAt),
      };
    }
    const prior = firstResponseDecision("PENDING", action);
    let now = new Date();
    requireAvailableResponse(invitation, now);
    if (action === "accept") {
      const conflict = await repository.hasConfirmedConflict(tx, {
        artistId: invitation.artistId,
        invitationId: id,
        startsAt: invitation.startsAt,
        endsAt: invitation.endsAt,
        now,
      });
      now = new Date();
      requireAvailableResponse(invitation, now);
      if (conflict)
        throw api(
          409,
          "ARTIST_TIME_CONFLICT",
          "The artist already has a confirmed commitment during this time.",
        );
    }
    const decision = prior.status;
    const changed = await repository.updateUnexpiredPendingInvitation(
      tx,
      id,
      decision,
    );
    if (changed !== 1) {
      const winner = await repository.findInvitation(tx, id);
      if (
        winner &&
        (winner.status === "ACCEPTED" || winner.status === "DECLINED")
      ) {
        const auditRow = await repository.responseAudit(tx, id);
        return {
          status: winner.status,
          message: recordedResponseMessage(winner.status),
          respondedAt: responseTime(auditRow?.details, auditRow?.createdAt),
        };
      }
      // A still-pending row failed the deadline predicate in the locked update.
      if (winner?.status === "PENDING") throw invitationUnavailable();
      throw api(
        409,
        "INVITATION_RESPONSE_CONFLICT",
        "The invitation changed before your response could be recorded.",
      );
    }
    await repository.appendResponseAudit(tx, {
      id,
      decision,
      respondedAt: now,
    });
    return {
      status: decision,
      message: `Your ${decision.toLowerCase()} response has been recorded.`,
      respondedAt: now.toISOString(),
    };
  }, "ReadCommitted");
}
