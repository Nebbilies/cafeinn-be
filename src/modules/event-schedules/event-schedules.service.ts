import { z } from "zod";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { MAX_UNSIGNED_INT, MAX_UNSIGNED_SMALLINT } from "../../common/constants/database-limits.constants.ts";
import { EVENTS_MANAGE_PERMISSION } from "../../common/constants/permissions.constants.ts";
import type { TimeWindow } from "../../common/utils/time-interval.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { lockArtist } from "../artists/artists.public.ts";
import { authorize } from "../auth/auth.service.ts";
import type { ImageInput } from "../images/image-input.ts";
import { resolveCover, retireImage } from "../images/images.public.ts";
import { saveWithProgramCover } from "../programs/program-cover.ts";
import {
  activeProgramProposals, hasConfirmedConflict, invalidateOpenProposals,
  proposalsForSchedule, releaseCommitment,
} from "../event-invitations/event-invitations.public.ts";
import { assertProgramAvailability, bookingAllowedFor, lockProgramContext, requireProgramArea, requireProgramExists } from "../programs/programs.public.ts";
import {
  createDraft, reasonInput, releaseInput, saveDraft,
  type ChecklistItem, type DraftSlot, type Snapshot,
} from "./event-schedules.schema.ts";
import * as repo from "./event-schedules.repository.ts";
import {
  INVALID_SLOT_CHECKS, NON_BLOCKING_DRAFT_CHECKS, PREPARATION_TIMING_CHECKS,
  PROGRAM_AVAILABILITY_MESSAGES, PROGRAM_REVISION_LIMIT_MESSAGE,
} from "./constants/event-schedules.constants.ts";
import { check, scheduleChecks } from "./utils/schedule-checklist.ts";
import {
  currentSnapshot, readSnapshot, scheduleTimeChanged, scheduleWindow, slotsForReplacement, slotsFromVersion,
} from "./utils/schedule-snapshot.ts";
import { publicationStateFor, publishedProgramContent, publicScheduleSlots } from "./event-schedules.public.ts";
import { confirmation } from "./utils/assignment-confirmation.ts";
import { scheduleEmail } from "./utils/schedule-email.ts";
import { queueNotices } from "./schedule-notifications.ts";
import { cancelUnadmitted, affectedGuestEmails, assertPublicationCapacity } from "./schedule-booking-impact.ts";

type Program = Awaited<ReturnType<typeof lockProgramContext>>;

async function requireVersion(tx: Transaction, programId: number, id: number) {
  const version = await repo.findVersion(tx, programId, id);
  if (!version) throw new ApiError(404, "SCHEDULE_VERSION_NOT_FOUND", "This schedule version was not found for the program.");
  return version;
}

function missingProposals(version: repo.StoredVersion) {
  return version.scheduleSlots.flatMap((slot) => slot.artistAssignments.flatMap(({ invitationId, artistId }) =>
    invitationId === null ? [check("INVITATION_MISMATCH", "FAIL",
      "Each artist assignment must have a proposal before this version can proceed.", [slot.id], artistId)] : [],
  ));
}

async function detailDto(tx: Transaction, version: repo.StoredVersion, revision: number) {
  const events = await repo.lifecycleAudit(tx, version.id);
  const isDraft = version.status === "DRAFT";
  function event(action: string) {
    const item = events.find(({ action: name }) => name === action);
    return item ? { employeeId: item.employeeId, at: item.createdAt.toISOString() } : null;
  }
  return {
    ...repo.versionSummary(version), programRevision: revision, snapshot: readSnapshot(version.snapshot),
    slots: version.scheduleSlots.map((slot) => ({
      id: slot.id, kind: slot.kind, stage: slot.stage, content: slot.content,
      startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
      assignments: slot.artistAssignments.map((assignment) => {
        const effectiveStatus = isDraft || assignment.invitation
          ? confirmation(assignment.invitation)
          : assignment.status;
        return {
          artistId: assignment.artistId, invitationId: assignment.invitationId,
          artistName: assignment.artist.stageName, artistEmail: assignment.artist.email,
          status: isDraft ? effectiveStatus : assignment.status,
          effectiveStatus,
        };
      }),
    })),
    finalized: event("SCHEDULE_FINALIZED"), published: event("PROGRAM_PUBLISHED"),
  };
}

function liveProgramIssue(program: Program) {
  if (program.status === "CANCELLED" || program.endsAt.getTime() <= Date.now()) {
    return check("PROGRAM_NOT_ELIGIBLE", "FAIL", "Choose a current program that has not been cancelled.");
  }
}

function requireRevision(program: Program, revision: number) {
  if (program.revision !== revision) throw new ApiError(409, "STALE_PROGRAM");
  if (program.revision >= MAX_UNSIGNED_INT)
    throw new ApiError(409, "PROGRAM_REVISION_LIMIT", PROGRAM_REVISION_LIMIT_MESSAGE);
  const issue = liveProgramIssue(program);
  if (issue) throw new ApiError(409, issue.code, issue.message);
}

async function isLatestInWorkflow(tx: Transaction, version: repo.StoredVersion, status: "DRAFT" | "FINALIZED") {
  return version.status === status &&
    (await repo.latestVersion(tx, version.programId, status === "FINALIZED" ? status : undefined))?.id === version.id;
}

async function requireLatest(tx: Transaction, version: repo.StoredVersion, status: "DRAFT" | "FINALIZED") {
  if (!await isLatestInWorkflow(tx, version, status)) {
    throw new ApiError(409, "SCHEDULE_VERSION_LOCKED", "Choose the latest schedule version in the required state.");
  }
}

async function lockArtists(tx: Transaction, artistIds: number[]) {
  for (const id of [...new Set(artistIds)].sort((a, b) => a - b)) await lockArtist(tx, id);
}

function assertChecks(checks: ChecklistItem[], draft: boolean) {
  const failure = checks.find(({ code, status }) =>
    status === "FAIL" && (!draft || !NON_BLOCKING_DRAFT_CHECKS.has(code)));
  if (failure) {
    const status = INVALID_SLOT_CHECKS.has(failure.code) ? 422 : 409;
    throw new ApiError(status, failure.code, failure.message);
  }
}

async function inspect(tx: Transaction, programId: number, snapshot: Snapshot, slots: DraftSlot[]) {
  const venueCutoff = await repo.musicCutoff(tx);
  const items = scheduleChecks(snapshot, slots, venueCutoff);
  const assignments = slots.flatMap((slot) => slot.assignments.map((assignment) => ({ slot, ...assignment })));
  const proposals = await proposalsForSchedule(tx, programId, [...new Set(assignments.map(({ invitationId }) => invitationId))]);
  const byId = new Map(proposals.map((proposal) => [proposal.id, proposal]));
  const states = new Map<number, ReturnType<typeof confirmation>>();
  if (!assignments.length) items.push(check("ARTIST_CONFIRMATION", "NOT_APPLICABLE", "There are no artist assignments."));
  if (!assignments.length) items.push(check("ARTIST_AVAILABILITY", "NOT_APPLICABLE", "There are no artist commitments to check."));
  for (const { artistId, invitationId, slot } of assignments) {
    const proposal = byId.get(invitationId);
    const refs = slot.id === undefined ? [] : [slot.id];
    const startsAt = new Date(slot.startsAt);
    const endsAt = new Date(slot.endsAt);
    const valid = proposal && proposal.artistId === artistId && proposal.startsAt <= startsAt &&
      proposal.endsAt >= endsAt;
    if (!valid) {
      items.push(check("INVITATION_MISMATCH", "FAIL", "Use a same-program proposal matching the artist and slot interval.", refs, artistId));
      continue;
    }
    const state = confirmation(proposal);
    states.set(invitationId, state);
    if (state !== "PARTICIPATING") {
      items.push(check("ARTIST_CONFIRMATION", "FAIL", "The assigned artist must confirm participation.", refs, artistId));
      continue;
    }
    if (proposal.artist.deletedAt || proposal.artist.status !== "ACTIVE") {
      items.push(check("ARTIST_UNAVAILABLE", "FAIL", "The confirmed artist contact is no longer active.", refs, artistId));
      continue;
    }
    if (await hasConfirmedConflict(tx, { artistId, invitationId, startsAt, endsAt, now: new Date() })) {
      items.push(check("ARTIST_TIME_CONFLICT", "FAIL", "The artist has another confirmed commitment during this slot.", refs, artistId));
    }
  }
  if (assignments.length && !items.some(({ status, artistId }) => status === "FAIL" && artistId !== undefined)) {
    items.push(check("ARTIST_CONFIRMATION", "PASS", "All assigned artists have confirmed."));
    items.push(check("ARTIST_AVAILABILITY", "PASS", "Artist commitments fit the schedule without overlap."));
  }
  if (!slots.some(({ kind }) => kind === "SOUNDCHECK" || kind === "PREPARATION")) {
    items.push(check("PREPARATION_TIMING", "NOT_APPLICABLE", "No soundcheck or preparation slots are scheduled."));
  } else if (!items.some(({ code, status }) => status === "FAIL" && PREPARATION_TIMING_CHECKS.has(code))) {
    items.push(check("PREPARATION_TIMING", "PASS", "Scheduled soundcheck and preparation fit the permitted times."));
  }
  items.push(snapshot.program.kind === "RECURRING"
    ? check("SPECIAL_BOOKING_TERMS", "NOT_APPLICABLE", "Recurring programs are free and do not take event reservations.")
    : check("SPECIAL_BOOKING_TERMS", "PASS", "The capacity, surcharge, and booking deadlines are included in the reviewed program."));
  return { items, states, proposals, venueCutoff };
}

async function programChecks(tx: Transaction, program: Program, snapshot: Snapshot) {
  const candidate = snapshot.program;
  if (!candidate.description) {
    return check("PROGRAM_DESCRIPTION_REQUIRED", "FAIL", "Enter a program description before finalizing or publishing the schedule.");
  }
  if (candidate.kind !== program.kind) {
    return check("PROGRAM_KIND_CHANGED", "FAIL", "The program type cannot be changed through a schedule.");
  }
  if (new Date(candidate.endsAt).getTime() <= Date.now()) {
    return check("PROGRAM_NOT_ELIGIBLE", "FAIL", "Choose a schedule whose program has not ended.");
  }
  try {
    await assertProgramAvailability(tx, {
      areaId: candidate.areaId, startsAt: new Date(candidate.startsAt), endsAt: new Date(candidate.endsAt),
    }, program.id);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (!Object.hasOwn(PROGRAM_AVAILABILITY_MESSAGES, error.code)) throw error;
    return check(error.code, "FAIL", PROGRAM_AVAILABILITY_MESSAGES[error.code]);
  }
  return check("PROGRAM_DETAILS", "PASS", "Program details and acoustic area are eligible.");
}

export function list(token: string, programId: number, page: { page: number; pageSize: number }) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    await requireProgramExists(tx, programId);
    return repo.listVersions(tx, programId, page);
  }, "RepeatableRead");
}

export function detail(token: string, programId: number, versionId: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const program = await requireProgramExists(tx, programId);
    return detailDto(tx, await requireVersion(tx, programId, versionId), program.revision);
  }, "RepeatableRead");
}

export function create(token: string, programId: number, input: z.output<typeof createDraft>) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const program = await lockProgramContext(tx, programId);
    requireRevision(program, input.programRevision);
    if (!input.baseVersionId) await requireProgramArea(tx, program.areaId);
    const latest = await repo.latestVersion(tx, programId);
    if (latest?.status === "DRAFT")
      throw new ApiError(409, "SCHEDULE_DRAFT_EXISTS", "Continue editing the latest schedule draft.");
    if ((!latest && input.baseVersionId) || (latest && !input.baseVersionId))
      throw new ApiError(409, "SCHEDULE_BASE_REQUIRED", "Choose a finalized or published base and provide a reason for a replacement.");
    if (latest && latest.version >= MAX_UNSIGNED_SMALLINT)
      throw new ApiError(409, "SCHEDULE_VERSION_LIMIT", "This program has reached its schedule version limit.");
    const base = input.baseVersionId ? await requireVersion(tx, programId, input.baseVersionId) : null;
    if (base && base.status !== "FINALIZED" && base.status !== "PUBLISHED")
      throw new ApiError(409, "SCHEDULE_BASE_INVALID", "Use a finalized or currently published base version.");
    const baseSnapshot = readSnapshot(base?.snapshot);
    const snapshot = baseSnapshot ?? currentSnapshot(program);
    const coverImageId = baseSnapshot ? base?.coverImageId ?? null : program.coverImageId;
    const draft = await repo.insertDraft(tx, programId, (latest?.version ?? 0) + 1, snapshot, coverImageId, input.reason);
    if (base) {
      const target = await requireVersion(tx, programId, draft.id);
      const states = new Map(base.scheduleSlots.flatMap((slot) => slot.artistAssignments.flatMap(({ invitation }) =>
        invitation ? [[invitation.id, confirmation(invitation)] as const] : [])));
      await repo.replaceSlots(tx, target, slotsForReplacement(base), states);
    }
    const next = await repo.bumpProgram(tx, programId);
    await audit(tx, {
      employeeId: actor.id, action: "RECORD_CREATED", entityType: "ScheduleVersion", entityKey: { id: draft.id },
      details: { programId, version: draft.version, baseVersionId: base?.id ?? null, reason: input.reason ?? null },
    });
    return detailDto(tx, await requireVersion(tx, programId, draft.id), next.revision);
  });
}

function validateSlotIdentity(version: repo.StoredVersion, slots: DraftSlot[]) {
  const remaining = new Set(version.scheduleSlots.map(({ id }) => id));
  for (const { id } of slots) {
    if (id !== undefined && !remaining.delete(id))
      throw new ApiError(422, "INVALID_SCHEDULE_SLOT", "Use each existing slot ID at most once and only in its own version.");
  }
}

function validateNewAssignments(version: repo.StoredVersion, slots: DraftSlot[], proposals: Awaited<ReturnType<typeof proposalsForSchedule>>) {
  const proposalsById = new Map(proposals.map((proposal) => [proposal.id, proposal]));
  const original = new Map(version.scheduleSlots.map((slot) => [slot.id, slot]));
  for (const slot of slots) {
    const previous = slot.id === undefined ? undefined : original.get(slot.id);
    for (const { invitationId, artistId } of slot.assignments) {
      const proposal = proposalsById.get(invitationId);
      const unchanged = previous?.startsAt.getTime() === Date.parse(slot.startsAt) &&
        previous?.endsAt.getTime() === Date.parse(slot.endsAt) &&
        previous?.kind === slot.kind && previous?.stage === slot.stage &&
        previous.artistAssignments.some((row) => row.invitationId === invitationId && row.artistId === artistId);
      if (!unchanged && (proposal?.startsAt.getTime() !== Date.parse(slot.startsAt) ||
          proposal?.endsAt.getTime() !== Date.parse(slot.endsAt))) {
        throw new ApiError(422, "INVITATION_MISMATCH", "Request a new response for the changed performance interval.");
      }
    }
  }
}

async function invalidateProposalsAfterDraftMove(tx: Transaction, program: Program, before: Snapshot | null, after: Snapshot) {
  const currentWindow = scheduleWindow(program);
  const previousWindow = before ? scheduleWindow(before.program) : currentWindow;
  const draftWindow = scheduleWindow(after.program);
  if (!scheduleTimeChanged(previousWindow, draftWindow)) return;

  const windows: [TimeWindow, ...TimeWindow[]] = [currentWindow, draftWindow];
  const finalized = await repo.latestVersion(tx, program.id, "FINALIZED");
  const finalizedSnapshot = readSnapshot(finalized?.snapshot);
  if (finalizedSnapshot) windows.push(scheduleWindow(finalizedSnapshot.program));
  await invalidateOpenProposals(tx, program.id, { windows, now: new Date() });
}

async function authorizeDraftOwner(tx: Transaction, token: string, ownerAccountId: number) {
  const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
  if (actor.id !== ownerAccountId) throw new ApiError(409, "DRAFT_OWNER_CHANGED", "Sign in as the account that owns this draft.");
  return actor;
}

export async function save(token: string, programId: number, versionId: number, input: z.output<typeof saveDraft>, image?: ImageInput) {
  if (image) await transaction((tx) => authorizeDraftOwner(tx, token, input.ownerAccountId));
  const { detail, retired } = await saveWithProgramCover(token, image, input.snapshot.program.coverImageUrl,
    (upload) => transaction(async (tx) => {
    const actor = await authorizeDraftOwner(tx, token, input.ownerAccountId);
    const program = await lockProgramContext(tx, programId, input.snapshot.program.areaId);
    requireRevision(program, input.programRevision);
    const version = await requireVersion(tx, programId, versionId);
    await requireLatest(tx, version, "DRAFT");
    validateSlotIdentity(version, input.slots);
    await lockArtists(tx, input.slots.flatMap((slot) => slot.assignments.map(({ artistId }) => artistId)));
    const result = await inspect(tx, programId, input.snapshot, input.slots);
    assertChecks([await programChecks(tx, program, input.snapshot), ...result.items], true);
    validateNewAssignments(version, input.slots, result.proposals);
    await repo.replaceSlots(tx, version, input.slots, result.states);
    const prior = readSnapshot(version.snapshot)?.program.coverImageUrl;
    const nextUrl = input.snapshot.program.coverImageUrl === undefined ? prior : input.snapshot.program.coverImageUrl;
    const cover = !upload && nextUrl === prior
      ? { coverImageId: version.coverImageId, coverImageUrl: nextUrl ?? null }
      : await resolveCover(tx, nextUrl, upload);
    const snapshot = { ...input.snapshot, program: { ...input.snapshot.program, coverImageUrl: cover.coverImageUrl } };
    await repo.saveVersionSnapshot(tx, versionId, snapshot, cover.coverImageId);
    await invalidateProposalsAfterDraftMove(tx, program, readSnapshot(version.snapshot), input.snapshot);
    const next = await repo.bumpProgram(tx, programId);
    await audit(tx, {
      employeeId: actor.id, action: "RECORD_UPDATED", entityType: "ScheduleVersion", entityKey: { id: versionId },
      details: { programId, programRevision: next.revision, coverImageId: cover.coverImageId },
    });
    const detail = await detailDto(tx, await requireVersion(tx, programId, versionId), next.revision);
    return { detail, retired: cover.coverImageId === version.coverImageId ? null : version.coverImageId };
  }));
  await retireImage(retired);
  return detail;
}

export function checklist(token: string, programId: number, versionId: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const program = await requireProgramExists(tx, programId);
    const version = await requireVersion(tx, programId, versionId);
    const snapshot = readSnapshot(version.snapshot);
    const items = snapshot
      ? [await programChecks(tx, program, snapshot), ...missingProposals(version),
        ...(await inspect(tx, programId, snapshot, slotsFromVersion(version))).items]
      : [check("SCHEDULE_SNAPSHOT_MISSING", "FAIL", "Save the program details in a new draft before continuing.")];
    if (program.revision >= MAX_UNSIGNED_INT) {
      items.push(check("PROGRAM_REVISION_LIMIT", "FAIL", PROGRAM_REVISION_LIMIT_MESSAGE));
    }
    const issue = liveProgramIssue(program);
    if (issue) items.push(issue);
    const { status } = version;
    const eligible = !items.some(({ status }) => status === "FAIL") &&
      (status === "DRAFT" || status === "FINALIZED") && await isLatestInWorkflow(tx, version, status);
    return {
      versionId, items,
      canFinalize: eligible && version.status === "DRAFT",
      canPublish: eligible && version.status === "FINALIZED",
    };
  }, "RepeatableRead");
}

export async function transition(
  token: string, programId: number, versionId: number, revision: number, action: "FINALIZE" | "PUBLISH",
) {
  const result = await transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const initial = await requireVersion(tx, programId, versionId);
    const desired = readSnapshot(initial.snapshot);
    const program = await lockProgramContext(tx, programId, desired?.program.areaId);
    requireRevision(program, revision);
    const version = await requireVersion(tx, programId, versionId);
    const snapshot = readSnapshot(version.snapshot);
    if (!snapshot || snapshot.program.areaId !== desired?.program.areaId)
      throw new ApiError(409, "SCHEDULE_SNAPSHOT_MISSING", "Reload the version or save valid program details in the draft.");
    const publish = action === "PUBLISH";
    await requireLatest(tx, version, publish ? "FINALIZED" : "DRAFT");
    const slots = slotsFromVersion(version);
    assertChecks(missingProposals(version), false);
    const selectedIds = [...new Set(slots.flatMap((slot) => slot.assignments.map(({ invitationId }) => invitationId)))];
    const priorIds = publish ? await repo.supersededProposalIds(tx, programId, versionId, selectedIds) : [];
    const retired = (priorIds.length ? await proposalsForSchedule(tx, programId, priorIds) : [])
      .filter((proposal) => confirmation(proposal) === "PARTICIPATING");
    await lockArtists(tx, [
      ...slots.flatMap((slot) => slot.assignments.map(({ artistId }) => artistId)),
      ...retired.map(({ artistId }) => artistId),
    ]);
    const inspected = await inspect(tx, programId, snapshot, slots);
    assertChecks([await programChecks(tx, program, snapshot), ...inspected.items], false);
    const bookings = publish ? await applyPublication(tx, program, versionId, snapshot, version.coverImageId, actor.id) : null;
    for (const proposal of retired) {
      await releaseCommitment(tx, {
        programId, invitationId: proposal.id, artistId: proposal.artistId, employeeId: actor.id,
        reason: version.reason ?? "Replaced by the newly published schedule.",
      });
    }
    if (!publish) await repo.freezeAssignments(tx, versionId);
    await repo.setVersionStatus(tx, versionId, publish ? "PUBLISHED" : "FINALIZED");
    const next = await repo.bumpProgram(tx, programId);
    await audit(tx, {
      employeeId: actor.id, action: publish ? "PROGRAM_PUBLISHED" : "SCHEDULE_FINALIZED",
      entityType: publish ? "Program" : "ScheduleVersion",
      entityKey: { id: publish ? programId : versionId },
      details: { versionId, version: version.version, programId, venueCutoff: inspected.venueCutoff ?? null, musicCutoff: snapshot.musicCutoff },
    });
    const notices = [];
    for (const proposal of inspected.proposals) {
      const selected = slots.filter((slot) => slot.assignments.some(({ artistId }) => artistId === proposal.artistId));
      // Multiple invitations for one artist share one message below.
      if (inspected.proposals.find((row) => row.artist.email.toLowerCase() === proposal.artist.email.toLowerCase())?.id !== proposal.id) continue;
      notices.push(...await queueNotices(tx, {
        programId, revision: next.revision, versionId, event: publish ? "PUBLISHED" : "FINALIZED",
        subject: publish ? "CafeInn schedule published" : "CafeInn schedule finalized",
        body: scheduleEmail(snapshot, selected),
      }, [proposal.artist.email]));
    }
    if (bookings) {
      for (const group of [
        { emails: bookings.cancelled, event: "BOOKINGS_AFFECTED", message: " has changed. Your unadmitted places have been cancelled. You can make a new reservation if eligible." },
        { emails: bookings.updated, event: "SCHEDULE_UPDATED", message: " has published an updated schedule." },
      ]) {
        notices.push(...await queueNotices(tx, {
          programId, revision: next.revision, versionId, event: group.event,
          subject: "CafeInn event updated", body: snapshot.program.name + group.message,
        }, group.emails));
      }
    }
    if (retired.length) notices.push(...await queueNotices(tx, {
      programId, revision: next.revision, versionId, event: "COMMITMENT_RELEASED",
      subject: "CafeInn schedule changed",
      body: snapshot.program.name + " has a replacement schedule. The previous commitment has been released.",
    }, retired.map(({ artist }) => artist.email)));
    const versionDetail = await detailDto(tx, await requireVersion(tx, programId, versionId), next.revision);
    return { version: versionDetail, notices, retiredImage: publish && program.coverImageId !== version.coverImageId ? program.coverImageId : null };
  });
  await retireImage(result.retiredImage);
  return { version: result.version, delivery: { queued: result.notices.length } };
}

async function applyPublication(tx: Transaction, program: Program, versionId: number, snapshot: Snapshot, coverImageId: number | null, employeeId: number) {
  const candidate = snapshot.program;
  const previous = currentSnapshot(program).program;
  const publishedWindow = scheduleWindow(candidate);
  const replacing = program.status === "PUBLISHED";
  const timeChanged = scheduleTimeChanged(scheduleWindow(program), publishedWindow);
  const bookingTermsChanged = replacing && program.kind === "SPECIAL" && (
    candidate.areaId !== previous.areaId || timeChanged ||
    candidate.specialEvent?.capacityLimit !== previous.specialEvent?.capacityLimit ||
    candidate.specialEvent?.surchargePerPerson !== previous.specialEvent?.surchargePerPerson ||
    candidate.specialEvent?.holdMinutes !== previous.specialEvent?.holdMinutes ||
    Date.parse(candidate.specialEvent?.registrationDeadline ?? "") !== Date.parse(previous.specialEvent?.registrationDeadline ?? "") ||
    Date.parse(candidate.specialEvent?.cancellationDeadline ?? "") !== Date.parse(previous.specialEvent?.cancellationDeadline ?? "")
  );
  const now = new Date();
  if (replacing && candidate.specialEvent)
    await assertPublicationCapacity(tx, program.id, candidate.specialEvent.capacityLimit, now);
  const affected = program.kind === "SPECIAL" && replacing
    ? await affectedGuestEmails(tx, program.id, now) : [];
  const cancelled = bookingTermsChanged
    ? await cancelUnadmitted(tx, program.id, employeeId, "PROGRAM_UPDATED", now) : [];
  const cancelledKeys = new Set(cancelled.map((email) => email.trim().toLowerCase()));
  const updated = affected.filter((email) => !cancelledKeys.has(email.trim().toLowerCase()));
  if (timeChanged) {
    const latest = await repo.latestVersion(tx, program.id);
    const draft = latest?.status === "DRAFT" ? readSnapshot(latest.snapshot) : null;
    const windows: [TimeWindow, ...TimeWindow[]] = [publishedWindow];
    if (draft) windows.push(scheduleWindow(draft.program));
    await invalidateOpenProposals(tx, program.id, { windows, now });
  }
  await repo.supersedePriorVersions(tx, program.id, versionId);
  await repo.applySpecialTerms(tx, program.id, candidate.specialEvent);
  await repo.applyProgramPublication(tx, program.id, versionId, candidate, coverImageId);
  return { cancelled, updated };
}

export async function lifecycle(
  token: string, programId: number, input: z.output<typeof reasonInput>, action: "DISRUPT" | "CANCEL",
) {
  const result = await transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const program = await lockProgramContext(tx, programId);
    requireRevision(program, input.programRevision);
    const cancel = action === "CANCEL";
    if (!cancel && (program.status !== "PUBLISHED" || program.scheduleDisruptedAt))
      throw new ApiError(409, "PROGRAM_DISRUPTION_UNAVAILABLE", "Choose a published program that is not already updating.");
    const artists = await activeProgramProposals(tx, programId);
    await lockArtists(tx, artists.map(({ artistId }) => artistId));
    const now = new Date();
    const guests = program.kind === "SPECIAL" ? await affectedGuestEmails(tx, programId, now) : [];
    if (cancel && program.kind === "SPECIAL") await cancelUnadmitted(tx, programId, actor.id, "EVENT_CANCELLED", now);
    if (cancel) await invalidateOpenProposals(tx, programId);
    const next = await repo.bumpProgram(tx, programId, cancel
      ? { status: "CANCELLED", scheduleDisruptedAt: null } : { scheduleDisruptedAt: new Date() });
    await audit(tx, {
      employeeId: actor.id, action: cancel ? "PROGRAM_CANCELLED" : "RECORD_UPDATED",
      entityType: "Program", entityKey: { id: programId },
      details: { reason: input.reason, publicationState: cancel ? "CANCELLED" : "UPDATING", versionId: program.publishedScheduleVersionId },
    });
    const notices = await queueNotices(tx, {
      programId, revision: next.revision, versionId: program.publishedScheduleVersionId,
      event: cancel ? "CANCELLED" : "UPDATING",
      subject: cancel ? "CafeInn event cancelled" : "CafeInn event schedule is updating",
      body: program.name + "\n" + input.reason,
    }, [...guests, ...artists.map(({ artist }) => artist.email)]);
    return { publicationState: cancel ? "CANCELLED" as const : "UPDATING" as const, programRevision: next.revision, notices };
  });
  return { publicationState: result.publicationState, bookingAllowed: false, programRevision: result.programRevision, delivery: { queued: result.notices.length } };
}

export async function release(token: string, programId: number, input: z.output<typeof releaseInput>) {
  const result = await transaction(async (tx) => {
    const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const program = await lockProgramContext(tx, programId);
    requireRevision(program, input.programRevision);
    const [proposal] = await proposalsForSchedule(tx, programId, [input.invitationId]);
    if (!proposal) throw new ApiError(404, "INVITATION_NOT_FOUND", "This proposal was not found for the program.");
    const disruption = await releaseDisruptsPublication(tx, program, input.invitationId);
    await lockArtists(tx, [proposal.artistId]);
    await releaseCommitment(tx, { programId, invitationId: input.invitationId, artistId: proposal.artistId, employeeId: actor.id, reason: input.reason });
    const next = await repo.bumpProgram(tx, programId, disruption ? { scheduleDisruptedAt: new Date() } : {});
    const notices = await queueNotices(tx, {
      programId, revision: next.revision, versionId: program.publishedScheduleVersionId,
      event: "COMMITMENT_RELEASED", subject: "CafeInn artist commitment released",
      body: program.name + "\n" + input.reason,
    }, [proposal.artist.email]);
    if (disruption) {
      await audit(tx, {
        employeeId: actor.id, action: "RECORD_UPDATED", entityType: "Program", entityKey: { id: programId },
        details: { reason: input.reason, publicationState: "UPDATING", versionId: program.publishedScheduleVersionId },
      });
      notices.push(...await queueNotices(tx, {
        programId, revision: next.revision, versionId: program.publishedScheduleVersionId,
        event: "UPDATING", subject: "CafeInn event schedule is updating",
        body: program.name + " is updating. We will announce the revised schedule when available.",
      }, program.kind === "SPECIAL" ? await affectedGuestEmails(tx, programId) : []));
    }
    return { programRevision: next.revision, notices };
  });
  return { invitationId: input.invitationId, programRevision: result.programRevision, delivery: { queued: result.notices.length } };
}

async function releaseDisruptsPublication(tx: Transaction, program: Program, invitationId: number) {
  if (program.status !== "PUBLISHED" || !program.publishedScheduleVersionId || program.scheduleDisruptedAt) return false;
  const published = await requireVersion(tx, program.id, program.publishedScheduleVersionId);
  return published.scheduleSlots.some((slot) =>
    slot.artistAssignments.some((assignment) => assignment.invitationId === invitationId));
}

export function publicSchedule(programId: number) {
  return transaction(async (tx) => {
    const program = await requireProgramExists(tx, programId);
    if (program.status === "DRAFT" || !program.publishedScheduleVersionId)
      throw new ApiError(404, "PUBLIC_PROGRAM_NOT_FOUND", "This program has not been published.");
    const version = await requireVersion(tx, programId, program.publishedScheduleVersionId);
    const state = publicationStateFor(program);
    return {
      programId, versionId: version.id, publicationState: state,
      program: publishedProgramContent(program, version.snapshot),
      slots: state === "PUBLISHED" ? publicScheduleSlots(version.scheduleSlots) : [],
      bookingAllowed: state === "PUBLISHED" && bookingAllowedFor(program),
    };
  }, "RepeatableRead");
}
