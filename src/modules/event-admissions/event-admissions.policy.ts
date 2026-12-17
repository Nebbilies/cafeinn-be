import { EARLY_ADMISSION_MS } from "./constants/event-admissions.constants.ts";

export function admissionWindow(program: { startsAt: Date; endsAt: Date }) {
  return {
    opensAt: new Date(program.startsAt.getTime() - EARLY_ADMISSION_MS),
    closesAt: program.endsAt,
  };
}

export function admissionBlock(
  program: {
    status: string;
    scheduleDisruptedAt: Date | null;
    startsAt: Date;
    endsAt: Date;
  },
  now: Date,
) {
  if (program.status !== "PUBLISHED") return "EVENT_ADMISSION_CLOSED";
  if (program.scheduleDisruptedAt) return "EVENT_ADMISSION_UPDATING";
  const { opensAt, closesAt } = admissionWindow(program);
  return now < opensAt || now >= closesAt ? "EVENT_ADMISSION_CLOSED" : null;
}

export function seatAvailability(
  capacity: number,
  { arrived, held }: { arrived: number; held: number },
) {
  return { arrived, held, remaining: Math.max(0, capacity - arrived - held) };
}

export function applyArrival(
  usage: ReturnType<typeof seatAvailability>,
  guestCount: number,
  fromHold: boolean,
) {
  return {
    arrived: usage.arrived + guestCount,
    held: usage.held - (fromHold ? guestCount : 0),
    remaining: usage.remaining - (fromHold ? 0 : guestCount),
  };
}
