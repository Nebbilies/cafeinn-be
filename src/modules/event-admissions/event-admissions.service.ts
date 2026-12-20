import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { EVENTS_MANAGE_PERMISSION } from "../../common/constants/permissions.constants.ts";
import { pageResult } from "../../common/pagination.ts";
import { normalizePhone } from "../../common/utils/phone.ts";
import { isMysqlLockConflict } from "../../database/mysql-lock-conflict.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  bookingAdmissionState,
  bookingCode,
  bookingPhoneMatches,
} from "../event-reservations/event-reservations.public.ts";
import {
  findEventSeatUsage,
  hasPublishedProgramVersion,
  lockProgramContext,
  requireProgramArea,
  requireProgramExists,
} from "../programs/programs.public.ts";
import {
  assertTableServiceable,
  listActiveTableOptions,
  lockTableContext,
} from "../tables/tables.public.ts";
import { ADMISSION_WRITE_ATTEMPTS } from "./constants/event-admissions.constants.ts";
import {
  admissionBlock,
  admissionWindow,
  applyArrival,
  seatAvailability,
} from "./event-admissions.policy.ts";
import {
  attendanceDetail,
  attendancePage,
  bookedAttendance,
  checkInAudit,
  collectedSurcharges,
  createCheckIn,
  createSurcharge,
  directAttendance,
  findAttendanceForBatch,
  existingAdmission,
  hasDirectPhone,
  setArrivalStatus,
} from "./event-admissions.repository.ts";
import {
  admissionOperationId,
  batchMetadata,
  recordedOperation,
  replayDetails,
  type Admission,
  type AdmissionQuery,
  type AdmissionReceipt,
  type BookedAdmission,
  type DirectAdmission,
  type DirectAdmissionBatch,
} from "./event-admissions.schema.ts";
import { operationFingerprint } from "./utils/admission-fingerprint.ts";
import { surchargeAmount } from "./utils/surcharge-amount.ts";

type Program = Awaited<ReturnType<typeof requireProgramExists>>;
type Actor = { token: string; programId: number };

export class AdmissionCapacityError extends ApiError {
  readonly maxGuestCount: number;
  constructor(
    code: "BOOKING_HOLD_EXCEEDED" | "EVENT_CAPACITY_EXCEEDED",
    maxGuestCount: number,
  ) {
    super(409, code);
    this.maxGuestCount = maxGuestCount;
  }
}

function requireSpecial(program: Program) {
  if (program.kind !== "SPECIAL" || !program.specialEvent)
    throw new ApiError(404, "EVENT_ADMISSION_EVENT_NOT_FOUND");
  return program.specialEvent;
}

async function closedReason(tx: Transaction, program: Program, now: Date) {
  const blocked = admissionBlock(program, now);
  if (blocked) return blocked;
  if (
    !(await hasPublishedProgramVersion(
      tx,
      program.id,
      program.publishedScheduleVersionId,
    ))
  )
    return "EVENT_ADMISSION_CLOSED";
  await requireProgramArea(tx, program.areaId);
  return null;
}

async function availability(
  tx: Transaction,
  id: number,
  capacity: number,
  now: Date,
) {
  return seatAvailability(
    capacity,
    (await findEventSeatUsage(tx, [id], now)).get(id) ?? {
      arrived: 0,
      held: 0,
    },
  );
}

export function getAdmissionContext({ token, programId }: Actor) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const program = await requireProgramExists(tx, programId);
    const special = requireSpecial(program);
    const now = new Date();
    const reason = await closedReason(tx, program, now);
    return {
      programId,
      ...admissionWindow(program),
      canAdmit: reason === null,
      reason,
      capacity: special.capacityLimit,
      surchargePerPerson: special.surchargePerPerson,
      ...(await availability(tx, programId, special.capacityLimit, now)),
    };
  }, "RepeatableRead");
}

export function listAdmissionTables({ token, programId }: Actor, query: AdmissionQuery) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    const program = await requireProgramExists(tx, programId);
    requireSpecial(program);
    await requireProgramArea(tx, program.areaId);
    return listActiveTableOptions(tx, program.areaId, query);
  }, "RepeatableRead");
}

async function resolveBooking(
  tx: Transaction,
  program: Program,
  input: BookedAdmission,
  now: Date,
) {
  const { id, status, arrived, held } = await bookingAdmissionState(
    tx,
    program,
    input,
    now,
  );
  if (status === "ARRIVED") throw new ApiError(409, "BOOKING_ALREADY_ARRIVED");
  if (held === 0) throw new ApiError(409, "BOOKING_HOLD_UNAVAILABLE");
  if (arrived !== input.expectedArrivedGuestCount)
    throw new ApiError(409, "BOOKING_ARRIVALS_CHANGED");
  if (input.guestCount > held)
    throw new AdmissionCapacityError("BOOKING_HOLD_EXCEEDED", held);
  return {
    id,
    arrived: arrived + input.guestCount,
    held: held - input.guestCount,
  };
}

async function verifyDirectContact(
  tx: Transaction,
  program: Program,
  input: DirectAdmission,
  now: Date,
) {
  const phone = normalizePhone(input.phone);
  if (!phone) throw new ApiError(400, "INVALID_INPUT");
  const { matched, hasActiveHold } = await bookingPhoneMatches(
    tx,
    program,
    phone,
    now,
  );
  if (hasActiveHold) throw new ApiError(409, "DIRECT_ADMISSION_ACTIVE_BOOKING");
  if (
    !input.newGuestsConfirmed &&
    (matched || (await hasDirectPhone(tx, program.id, phone)))
  )
    throw new ApiError(409, "DIRECT_ADMISSION_CONFIRM_NEW_GUESTS");
  return phone;
}

async function verifiedReplay(
  tx: Transaction,
  actorId: number,
  programId: number,
  input: Admission,
  fingerprint: string,
) {
  const prior = await existingAdmission(tx, programId, input.operationId);
  if (!prior) return null;
  const parsed = replayDetails.safeParse(prior.details);
  if (
    prior.employeeId !== actorId ||
    !parsed.success ||
    parsed.data.fingerprint !== fingerprint
  )
    throw new ApiError(409, "ADMISSION_OPERATION_CONFLICT");
  return { ...parsed.data.receipt, replayed: true };
}

async function recordAdmission(
  tx: Transaction,
  { token, programId }: Actor,
  input: Admission,
  fingerprint: string,
) {
  const actor = await authorize(tx, token, EVENTS_MANAGE_PERMISSION, input.expectedSessionId);
  const program = await lockProgramContext(tx, programId);
  const prior = await verifiedReplay(
    tx,
    actor.id,
    programId,
    input,
    fingerprint,
  );
  if (prior) return prior;
  const special = requireSpecial(program);
  if (input.diningTableId !== undefined) {
    const table = await lockTableContext(tx, input.diningTableId);
    assertTableServiceable(table);
    if (table.areaId !== program.areaId)
      throw new ApiError(422, "EVENT_ADMISSION_TABLE_OUTSIDE_AREA");
  }
  const now = new Date();
  const reason = await closedReason(tx, program, now);
  if (reason) throw new ApiError(409, reason);
  if (!input.guestConfirmed) throw new ApiError(422, "SURCHARGE_NOT_ACCEPTED");
  const unitPrice = special.surchargePerPerson;
  if (input.expectedSurchargePerPerson !== unitPrice)
    throw new ApiError(409, "EVENT_SURCHARGE_CHANGED");
  const amount = surchargeAmount(unitPrice, input.guestCount);
  const usage = await availability(tx, programId, special.capacityLimit, now);
  const { booking, attendance } = await startAttendance(
    tx,
    program,
    input,
    now,
    usage.remaining,
  );
  const checkIn = await createCheckIn(tx, attendance.id, input.guestCount, now);
  const surcharge = await createSurcharge(
    tx,
    checkIn.id,
    unitPrice,
    amount,
    now,
  );
  const bookingStatus =
    booking && (booking.held > 0 ? "PARTIALLY_ARRIVED" : "ARRIVED");
  if (booking && bookingStatus)
    await setArrivalStatus(tx, booking.id, bookingStatus);
  const receipt: AdmissionReceipt = {
    attendanceId: attendance.id,
    checkInId: checkIn.id,
    surchargeId: surcharge.id,
    guestCount: input.guestCount,
    unitPrice,
    amount,
    bookingCode: booking ? bookingCode(booking.id) : null,
    bookingStatus,
    bookingArrivedGuestCount: booking?.arrived ?? null,
    bookingHeldGuestCount: booking?.held ?? null,
    ...applyArrival(usage, input.guestCount, booking !== null),
    createdAt: checkIn.createdAt.toISOString(),
  };
  const auditContext = { employeeId: actor.id, createdAt: now };
  await audit(tx, {
    ...auditContext,
    action: "CHECKIN_RECORDED",
    entityType: "EventCheckIn",
    entityKey: { id: checkIn.id },
    details: {
      programId,
      attendanceId: attendance.id,
      guestCount: input.guestCount,
      source: input.source,
      diningTableId: input.diningTableId ?? null,
      guestConfirmed: input.guestConfirmed,
      newGuestsConfirmed: "newGuestsConfirmed" in input && input.newGuestsConfirmed,
      representativeName: input.source === "BOOKING" ? input.representativeName ?? null : null,
      operationId: input.operationId,
      fingerprint,
      receipt,
    },
  });
  await audit(tx, {
    ...auditContext,
    action: "SURCHARGE_ASSIGNED",
    entityType: "EventSurcharge",
    entityKey: { id: surcharge.id },
    details: {
      programId,
      checkInId: checkIn.id,
      amount,
      quantity: input.guestCount,
      unitPrice,
    },
  });
  return { ...receipt, replayed: false };
}

async function startAttendance(
  tx: Transaction,
  program: Program,
  input: Admission,
  now: Date,
  remaining: number,
) {
  if (input.source === "BOOKING") {
    const booking = await resolveBooking(tx, program, input, now);
    return {
      booking,
      attendance: await bookedAttendance(tx, program.id, booking.id),
    };
  }
  if ("attendanceId" in input) {
    const attendance = await findAttendanceForBatch(tx, program.id, input.attendanceId);
    if (!attendance) throw new ApiError(404, "EVENT_ATTENDANCE_NOT_FOUND");
    if (attendance.eventBookingId !== null)
      throw new ApiError(409, "EVENT_ATTENDANCE_BOOKING_LINKED");
    if (arrivalCount(attendance) !== input.expectedArrivedGuestCount)
      throw new ApiError(409, "EVENT_ATTENDANCE_ARRIVALS_CHANGED");
    assertGeneralCapacity(input.guestCount, remaining);
    return { booking: null, attendance };
  }
  const phone = await verifyDirectContact(tx, program, input, now);
  assertGeneralCapacity(input.guestCount, remaining);
  return {
    booking: null,
    attendance: await directAttendance(tx, program.id, input.contactName, phone),
  };
}

function assertGeneralCapacity(requested: number, remaining: number) {
  if (requested > remaining)
    throw new AdmissionCapacityError("EVENT_CAPACITY_EXCEEDED", remaining);
}

async function admit(actor: Actor, input: Admission) {
  const fingerprint = operationFingerprint(input);
  for (let attempt = 0; attempt < ADMISSION_WRITE_ATTEMPTS; attempt++) {
    try {
      return await transaction((tx) =>
        recordAdmission(tx, actor, input, fingerprint),
      ); // NOSONAR -- finish rollback before retry.
    } catch (error) {
      if (error instanceof ApiError && error.code === "STALE_PROGRAM") break;
      if (!isMysqlLockConflict(error)) throw error;
    }
  }
  throw new ApiError(409, "EVENT_ADMISSION_CONFLICT");
}

export function admitBooking(actor: Actor, input: BookedAdmission) {
  return admit(actor, { ...input, source: "BOOKING" });
}

export function admitDirect(actor: Actor, input: DirectAdmission) {
  return admit(actor, input);
}

export function appendDirectBatch(actor: Actor, attendanceId: number, input: DirectAdmissionBatch) {
  return admit(actor, { ...input, attendanceId });
}

type AttendanceRow = Awaited<ReturnType<typeof attendancePage>>["rows"][number];

function arrivalCount({ eventCheckIns }: Pick<AttendanceRow, "eventCheckIns">) {
  return eventCheckIns.reduce((sum, checkIn) => sum + checkIn.guestCount, 0);
}
function summary(row: AttendanceRow) {
  return {
    attendanceId: row.id,
    bookingCode: row.eventBooking ? bookingCode(row.eventBooking.id) : null,
    contactName: row.contactName ?? row.eventBooking?.contactName ?? null,
    phone: row.phone ?? row.eventBooking?.phone ?? null,
    arrivedGuestCount: arrivalCount(row),
    createdAt: row.createdAt,
  };
}

export function listAdmissions(
  { token, programId }: Actor,
  query: AdmissionQuery,
) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    requireSpecial(await requireProgramExists(tx, programId));
    const reference = admissionOperationId.safeParse(query.search);
    if (reference.success) {
      const audit = await existingAdmission(tx, programId, reference.data);
      const operation = recordedOperation.safeParse(audit?.details);
      if (!operation.success) return pageResult([], query, 0);
      const { receipt } = operation.data;
      const attendance = await attendanceDetail(tx, programId, receipt.attendanceId);
      if (!attendance?.eventCheckIns.some(batch => batch.id === receipt.checkInId))
        return pageResult([], query, 0);
      return pageResult(query.page === 1 ? [summary(attendance)] : [], query, 1);
    }
    const { total, rows } = await attendancePage(tx, programId, query);
    return pageResult(rows.map(summary), query, total);
  }, "RepeatableRead");
}

export function getAdmission({ token, programId }: Actor, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION);
    requireSpecial(await requireProgramExists(tx, programId));
    const row = await attendanceDetail(tx, programId, id);
    if (!row) throw new ApiError(404, "EVENT_ATTENDANCE_NOT_FOUND");
    const metadata = new Map<
      number,
      ReturnType<typeof batchMetadata.parse> & { employeeId: number | null }
    >();
    const operations = new Map<number, ReturnType<typeof recordedOperation.parse>>();
    for (const entry of await checkInAudit(tx, id)) {
      const key = entry.entityKey;
      if (!key || typeof key !== "object" || !("id" in key) || typeof key.id !== "number") continue;
      const operation = recordedOperation.safeParse(entry.details);
      if (operation.success && operation.data.receipt.checkInId === key.id && operation.data.receipt.attendanceId === id)
        operations.set(key.id, operation.data);
      const parsed = batchMetadata.safeParse(entry.details);
      if (parsed.success)
        metadata.set(key.id, { ...parsed.data, employeeId: entry.employeeId });
    }
    const surchargeIds = row.eventCheckIns.flatMap(({ eventSurcharge }) => eventSurcharge ? [eventSurcharge.id] : []);
    const collectionTotals = new Map(
      (await collectedSurcharges(tx, surchargeIds)).map(({ eventSurchargeId, _sum }) => [eventSurchargeId, _sum.amount ?? 0]),
    );
    return {
      ...summary(row),
      checkIns: row.eventCheckIns.map(
        ({ id, guestCount, createdAt, eventSurcharge }) => {
          const collectedAmount = eventSurcharge ? collectionTotals.get(eventSurcharge.id) ?? 0 : 0;
          return {
            id,
            guestCount,
            createdAt,
            metadata: metadata.get(id) ?? null,
            operation: operations.get(id) ?? null,
            surcharge: eventSurcharge && {
              id: eventSurcharge.id,
              unitPrice: eventSurcharge.unitPrice,
              amount: eventSurcharge.amount,
              orderId: eventSurcharge.orderId,
              collectedAmount,
              remainingAmount: Math.max(0, eventSurcharge.amount - collectedAmount),
            },
          };
        },
      ),
    };
  }, "RepeatableRead");
}
