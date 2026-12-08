import { z } from "zod";
import { calendarDate } from "../../src/common/schemas/calendar-date.schema.ts";
import { DEMO_ORDER_COUNT, DEMO_VERSION } from "./demo-seed.constants.ts";

export const seedMarker = z.object({
  version: z.literal(DEMO_VERSION),
  referenceDate: calendarDate,
  orders: z.literal(DEMO_ORDER_COUNT),
});
