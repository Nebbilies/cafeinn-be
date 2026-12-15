import type { DemoData } from "./data-types.ts";
import type { DemoCalendar } from "./demo-calendar.ts";

export function addDemoPrograms(data: DemoData, calendar: DemoCalendar) {
  const { date, meta } = calendar;
  for (let id = 1; id <= 8; id++)
    data.artist.push({
      id,
      stageName: `CafeInn ${id % 2 ? "Solo" : "Band"} ${id}`,
      kind: id % 2 ? "SOLO" : "BAND",
      email: `artist${id}@example.com`,
      phone: `091000000${id}`,
      genre: id % 2 ? "Acoustic" : "Jazz",
      notes: null,
      status: id === 8 ? "INACTIVE" : "ACTIVE",
      deletedAt: null,
      ...meta(),
    });
  data.recurringBatch.push({
    id: 1,
    fromDate: date(-28),
    toDate: date(-3),
    weekdays: ["MON", "THU"],
    startTime: new Date("1970-01-01T16:00:00Z"),
    endTime: new Date("1970-01-01T18:00:00Z"),
    createdCount: 0,
    ...meta(),
  });
  const programDays = [-25, -18, -11, -4, 3, 10];
  for (let day = -28; day <= -3; day++)
    if ([1, 4].includes(date(day).getUTCDay())) programDays.push(day);
  programDays.forEach((day, index) =>
    addDemoProgram(data, calendar, day, index),
  );
  return programDays;
}

export function addPublicLookupPrograms(data: DemoData, { at, meta }: DemoCalendar) {
  const fixtures = [
    { name: "Weekly acoustic showcase", day: 5, status: "PUBLISHED", kind: "RECURRING" },
    { name: "Cancelled acoustic special", day: 6, status: "CANCELLED", kind: "SPECIAL" },
    { name: "Acoustic rehearsal draft", day: 7, status: "DRAFT", kind: "SPECIAL" },
  ] as const;

  for (const { name, day, status, kind } of fixtures) {
    const id = data.program.length + 1;
    const startsAt = at(day, 16);
    const endsAt = at(day, 18);
    data.program.push({
      id, areaId: 2, name, description: "Demo acoustic program", coverImageUrl: null, coverImageId: null,
      revision: 1, kind, startsAt, endsAt, status, recurringBatchId: null,
      publishedScheduleVersionId: status === "DRAFT" ? null : id, ...meta(at(-2)),
    });
    if (kind === "SPECIAL") {
      data.specialEvent.push({
        programId: id, capacityLimit: 50, surchargePerPerson: 50000,
        registrationDeadline: at(day, 15), cancellationDeadline: at(day - 1, 16),
        holdMinutes: 30, ...meta(at(-2)),
      });
    }
    if (status !== "DRAFT") {
      data.scheduleVersion.push({ id, programId: id, version: 1, reason: "Demo publication", status: "PUBLISHED", coverImageId: null, ...meta(at(-2)) });
      data.scheduleSlot.push({
        id: data.scheduleSlot.length + 1, scheduleVersionId: id, startsAt, endsAt,
        kind: "PERFORMANCE", stage: "Main stage", ...meta(at(-2)),
      });
    }
  }
}

function addDemoProgram(
  data: DemoData,
  calendar: DemoCalendar,
  day: number,
  i: number,
) {
  const { at, meta } = calendar;
  const id = i + 1;
  const startHour = i < 6 ? 19 : 16;
  data.program.push({
    id,
    areaId: 2,
    name: `${i < 6 ? "Special acoustic" : "Weekly acoustic"} ${id}`,
    description: "Demo live music program",
    coverImageUrl: null,
    coverImageId: null,
    revision: 1,
    kind: i < 6 ? "SPECIAL" : "RECURRING",
    startsAt: at(day, startHour),
    endsAt: at(day, startHour + 2),
    status: "PUBLISHED",
    recurringBatchId: i < 6 ? null : 1,
    publishedScheduleVersionId: id,
    ...meta(at(Math.min(day - 7, -10))),
  });
  if (i < 6)
    data.specialEvent.push({
      programId: id,
      capacityLimit: 50,
      surchargePerPerson: 50000,
      registrationDeadline: at(day, 17),
      cancellationDeadline: at(day - 1, 19),
      holdMinutes: 30,
      ...meta(at(Math.min(day - 7, -10))),
    });
  else data.recurringBatch[0].createdCount++;
  data.scheduleVersion.push({
    id,
    programId: id,
    version: 1,
    reason: "Initial published schedule",
    status: "PUBLISHED",
    coverImageId: null,
    ...meta(at(Math.min(day - 3, -2))),
  });
  addDemoScheduleSlots(data, calendar, day, i, startHour);
  data.artistInvitation.push({
    id,
    programId: id,
    artistId: (i % 7) + 1,
    startsAt: at(day, startHour),
    endsAt: at(day, startHour + 2),
    content: "Demo performance invitation",
    fee: 1000000,
    responseDeadline: at(day - 4),
    acceptToken: id.toString(16).padStart(64, "0"),
    declineToken: (id + 1000).toString(16).padStart(64, "0"),
    status: "ACCEPTED",
    ...meta(at(Math.min(day - 5, -4))),
  });
}

function addDemoScheduleSlots(
  data: DemoData,
  { at, meta }: DemoCalendar,
  day: number,
  i: number,
  startHour: number,
) {
  const id = i + 1;
  (["SOUNDCHECK", "PERFORMANCE", "BREAK", "PERFORMANCE"] as const).forEach(
    (kind, index) => {
      const slotId = data.scheduleSlot.length + 1;
      const startMinutes = [0, 15, 60, 75][index];
      const endMinutes = [15, 60, 75, 120][index];
      data.scheduleSlot.push({
        id: slotId,
        scheduleVersionId: id,
        startsAt: at(day, startHour, startMinutes),
        endsAt: at(day, startHour, endMinutes),
        kind,
        stage: "Main stage",
        ...meta(at(Math.min(day - 3, -2))),
      });
      if (kind === "PERFORMANCE")
        data.artistAssignment.push({
          scheduleSlotId: slotId,
          artistId: (i % 7) + 1,
          invitationId: id,
          status: "PARTICIPATING",
          ...meta(at(Math.min(day - 3, -2))),
        });
    },
  );
}

export function addHistoricalEventBookings(
  data: DemoData,
  { at, meta }: DemoCalendar,
  programDays: number[],
) {
  // Historical surcharges correspond to the four completed special events.
  for (let id = 1; id <= 20; id++) {
    const eventId = Math.floor((id - 1) / 5) + 1;
    const day = programDays[eventId - 1];
    data.eventBooking.push({
      id,
      specialEventId: eventId,
      contactName: `Guest ${id}`,
      email: `guest${id}@example.com`,
      phone: `092000${String(id).padStart(4, "0")}`,
      channel: id % 2 ? "ONLINE" : "STAFF_ASSISTED",
      guestCount: 2,
      notes: null,
      holdUntil: at(day, 19, 30),
      status: "ARRIVED",
      ...meta(at(day - 2)),
    });
    data.eventAttendance.push({
      id,
      specialEventId: eventId,
      eventBookingId: id,
      contactName: null,
      phone: null,
      ...meta(at(day, 19)),
    });
    data.eventCheckIn.push({
      id,
      attendanceId: id,
      guestCount: 2,
      createdAt: at(day, 19),
    });
    data.eventSurcharge.push({
      id,
      checkInId: id,
      orderId: id,
      unitPrice: 50000,
      amount: 100000,
      ...meta(at(day, 19)),
    });
  }
  (
    [
      "HELD",
      "CANCELLED",
      "NO_SHOW",
      "HOLD_EXPIRED",
      "PARTIALLY_ARRIVED",
    ] as const
  ).forEach((status, i) => {
    const future = status === "HELD" || status === "CANCELLED";
    const day = future ? 3 : -4;
    const id = 21 + i;
    data.eventBooking.push({
      id,
      specialEventId: future ? 5 : 4,
      contactName: `Reservation ${id}`,
      email: null,
      phone: `09300000${id}`,
      channel: "ONLINE",
      guestCount: 4,
      notes: "Demo reservation lifecycle",
      holdUntil: at(day, 19, 30),
      status,
      ...meta(at(day - 2)),
    });
    if (status === "PARTIALLY_ARRIVED") {
      data.eventAttendance.push({
        id: 21,
        specialEventId: 4,
        eventBookingId: id,
        contactName: null,
        phone: null,
        ...meta(at(day, 19)),
      });
      data.eventCheckIn.push({
        id: 21,
        attendanceId: 21,
        guestCount: 1,
        createdAt: at(day, 19),
      });
      data.eventSurcharge.push({
        id: 21,
        checkInId: 21,
        orderId: 20,
        unitPrice: 50000,
        amount: 50000,
        ...meta(at(day, 19)),
      });
    }
  });
}

export function addFutureEventBookings(
  data: DemoData,
  { at, meta }: DemoCalendar,
) {
  for (let index = 0; index < 10; index++)
    data.eventBooking.push({
      id: 26 + index,
      specialEventId: index < 5 ? 5 : 6,
      contactName: `Future guest ${index}`,
      phone: `097000000${index}`,
      email: null,
      channel: "ONLINE",
      guestCount: 2,
      notes: null,
      holdUntil: at(index < 5 ? 3 : 10, 19, 30),
      status: index % 4 === 0 ? "CANCELLED" : "HELD",
      ...meta(at(-1)),
    });
}

export function adjustDemoEventArrivals(
  data: DemoData,
  { at, meta }: DemoCalendar,
) {
  // Split one reservation into two arrivals while preserving its total charge.
  data.eventCheckIn[0].guestCount = 1;
  data.eventSurcharge[0].amount = 50000;
  data.eventCheckIn.push({
    id: 22,
    attendanceId: 1,
    guestCount: 1,
    createdAt: new Date(data.eventCheckIn[0].createdAt.getTime() + 10 * 60000),
  });
  data.eventSurcharge.push({
    ...data.eventSurcharge[0],
    id: 22,
    checkInId: 22,
    ...meta(data.eventCheckIn[22 - 1].createdAt),
  });
  const firstCollection = data.paymentAllocation.find(
    (row) => row.eventSurchargeId === 1,
  )!;
  firstCollection.amount = 50000;
  data.paymentAllocation.push({
    ...firstCollection,
    id: data.paymentAllocation.length + 1,
    eventSurchargeId: 22,
  });
  // A direct arrival has its own contact, without inventing a reservation.
  data.eventAttendance[19].eventBookingId = null;
  data.eventAttendance[19].contactName = "Walk-in event guest";
  data.eventAttendance[19].phone = "0980000000";
  data.eventBooking = data.eventBooking.filter((row) => row.id !== 20);
  data.eventBooking.push({
    ...data.eventBooking[0],
    id: 36,
    specialEventId: 5,
    status: "HELD",
    holdUntil: at(3, 19, 30),
    ...meta(at(-1)),
  });
}
