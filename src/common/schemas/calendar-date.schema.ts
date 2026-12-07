import { z } from "zod";
import { MIN_MYSQL_DATE } from "../constants/date-time-limits.constants.ts";

export const calendarDate = z.iso
  .date()
  .refine((date) => date >= MIN_MYSQL_DATE, "Date must fit a MySQL DATE.");
