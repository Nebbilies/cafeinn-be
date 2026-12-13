import { z } from "zod";
import { paginationQuery } from "../../common/pagination.ts";
import { orderedDates } from "../../common/utils/calendar-date.ts";
import { MAX_PROGRAM_SEARCH_LENGTH } from "./constants/program-limits.constants.ts";
import { calendarDate } from "./programs.schema.ts";

export const publicProgramFilters = {
  fromDate: calendarDate.optional(),
  toDate: calendarDate.optional(),
  search: z.string().trim().max(MAX_PROGRAM_SEARCH_LENGTH).optional(),
};

export const publicProgramQuery = paginationQuery
  .safeExtend(publicProgramFilters)
  .strict()
  .refine(orderedDates);

export type PublicProgramQuery = z.output<typeof publicProgramQuery>;
