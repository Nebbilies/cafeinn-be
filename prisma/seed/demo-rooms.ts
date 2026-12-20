import type { DemoData } from "./data-types.ts";
import type { DemoCalendar } from "./demo-calendar.ts";

type RoomUsage = {
  id: number;
  day: number;
  hour: number;
  time: Date;
  open: boolean;
};

export function addDemoRoomUsage(
  data: DemoData,
  calendar: DemoCalendar,
  { id, day, hour, time, open }: RoomUsage,
) {
  const { at, meta } = calendar;
  const roomId = ((id - 101) % 5) + 1;
  const bookingId = id - 100;
  data.roomBooking.push({
    id: bookingId,
    roomId,
    contactName: `Room guest ${bookingId}`,
    phone: `094000${String(id).padStart(4, "0")}`,
    email: null,
    channel: id % 2 ? "ONLINE" : "STAFF_ASSISTED",
    guestCount: 2,
    expectedCheckinAt: time,
    expectedCheckoutAt: at(day, hour + 2),
    status: "CHECKED_IN",
    ...meta(at(day - 1)),
  });
  const segments = id <= 102 ? 2 : 1;
  let rentalId: number | null = null;
  for (let segment = 0; segment < segments; segment++) {
    const rental = demoRental(data, calendar, {
      id,
      day,
      hour,
      open,
      roomId,
      bookingId,
      segments,
      segment,
    });
    data.roomRental.push(rental);
    rentalId = rental.id;
  }
  return rentalId;
}

type RentalSegment = Omit<RoomUsage, "time"> & {
  roomId: number;
  bookingId: number;
  segments: number;
  segment: number;
};

function demoRental(
  data: DemoData,
  { at, meta }: DemoCalendar,
  { id, day, hour, open, roomId, bookingId, segments, segment }: RentalSegment,
): DemoData["roomRental"][number] {
  const rentalId = data.roomRental.length + 1;
  const actualRoomId = segment ? (roomId % 5) + 1 : roomId;
  const rate = data.studyRoom[actualRoomId - 1].hourlyRate;
  const walkIn = id >= 123 && id <= 125;
  const fullDuration = id === 111 ? 3 : 2;
  const checkoutHour = segments === 2 ? segment + 1 : fullDuration;
  const billedHours = segments === 2 ? 1 : fullDuration;
  return {
    id: rentalId,
    roomBookingId: walkIn ? null : bookingId,
    roomId: actualRoomId,
    roomChargeOrderId: id,
    contactName: walkIn ? `Walk-in ${id}` : null,
    phone: walkIn ? `0950000${id}` : null,
    guestCount: 2,
    checkedInAt: at(day, hour + segment),
    checkedOutAt: open ? null : at(day, hour + checkoutHour),
    readyConfirmedAt: open ? null : at(day, hour + checkoutHour),
    expectedCheckoutAt: at(day, hour + fullDuration),
    hourlyRate: rate,
    minimumDurationMinutes: 60,
    roundingMinutes: 15,
    amount: open ? null : rate * billedHours,
    ...meta(at(day, hour + segment)),
  };
}

export function addDemoRoomReservations(
  data: DemoData,
  { at, meta }: DemoCalendar,
) {
  data.roomBooking = data.roomBooking.filter(
    (row) => ![23, 24, 25].includes(row.id),
  );
  (
    [
      "HELD",
      "HELD",
      "HELD",
      "CANCELLED",
      "NO_SHOW",
      "CANCELLED",
      "NO_SHOW",
      "HELD",
    ] as const
  ).forEach((status, index) => {
    const day = status === "HELD" ? index + 1 : -index - 2;
    data.roomBooking.push({
      id: 31 + index,
      roomId: (index % 5) + 1,
      contactName: `Room reservation ${index}`,
      phone: `096000000${index}`,
      email: null,
      channel: "ONLINE",
      guestCount: 3,
      expectedCheckinAt: at(day, 13),
      expectedCheckoutAt: at(day, 15),
      status,
      ...meta(at(Math.min(day - 2, -1))),
    });
  });
}

export function finalizeDemoRentalTimestamps(data: DemoData) {
  data.roomRental.forEach((row) => {
    row.updatedAt = row.checkedOutAt ?? row.checkedInAt;
  });
}
