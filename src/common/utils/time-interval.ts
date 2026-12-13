import {
  VIETNAM_OFFSET,
  VIETNAM_OFFSET_MS,
} from "../constants/time.constants.ts";
export type TimeWindow = {
  readonly start: Date;
  readonly end: Date;
};

// The business zone has fixed UTC+07:00 throughout the supported operational range.
export function vietnamDate(value: Date) {
  return new Date(value.getTime() + VIETNAM_OFFSET_MS)
    .toISOString()
    .slice(0, 10);
}

export function vietnamMidnight(date: string) {
  return new Date(`${date}T00:00:00${VIETNAM_OFFSET}`);
}

// Include both business dates using an exclusive end at the next local midnight.
export function vietnamDateRange(fromDate: string, toDate: string) {
  const start = vietnamMidnight(fromDate);
  const end = vietnamMidnight(toDate);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
}

export function validInterval(start: Date, end: Date) {
  return start < end && vietnamDate(start) === vietnamDate(end);
}

export function overlaps(
  a: { startsAt: Date; endsAt: Date },
  b: { startsAt: Date; endsAt: Date },
) {
  return a.startsAt < b.endsAt && b.startsAt < a.endsAt;
}
