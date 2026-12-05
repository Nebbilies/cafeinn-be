import { z } from "zod";

export const calendarDate = z.iso
  .date()
  .refine((date) => date >= "1000-01-01", "Date must fit a MySQL DATE.");

export function orderedDates({
  fromDate,
  toDate,
}: {
  fromDate?: string;
  toDate?: string;
}) {
  return fromDate === undefined || toDate === undefined || fromDate <= toDate;
}
