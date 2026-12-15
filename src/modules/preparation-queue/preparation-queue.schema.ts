import { z } from "zod";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_SMALLINT,
} from "../../common/constants/database-limits.constants.ts";
import {
  paginatedResponse,
  paginationQuery,
  validPageOffset,
} from "../../common/pagination.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import {
  MAX_PREPARATION_LINES_PER_REQUEST,
  MAX_PREPARATION_SEARCH_LENGTH,
} from "./constants/preparation-queue.constants.ts";

const id = z.int().positive().max(MAX_SIGNED_INT);
const count = z.int().nonnegative();
const instant = z.iso.datetime();
const serviceType = z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]);
export const preparationOrderId = positiveIntId.transform(Number);
export const preparationFilters = z.object({
  tab: z.enum(["pending", "prepared"]).default("pending"),
  search: z.string().trim().max(MAX_PREPARATION_SEARCH_LENGTH).optional(),
  serviceType: serviceType.optional(),
});
export const preparationQuery = z
  .strictObject({ ...preparationFilters.shape, ...paginationQuery.shape })
  .refine(validPageOffset);

const operationId = z
  .string()
  .regex(
    /^[1-9]\d{0,9}:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
export const prepareRequest = z.union([
  z.strictObject({ operationId, all: z.literal(true) }),
  z.strictObject({
    operationId,
    lines: z
      .array(
        z.strictObject({
          orderItemId: id,
          quantity: z.int().min(1).max(MAX_UNSIGNED_SMALLINT),
        }),
      )
      .min(1)
      .max(MAX_PREPARATION_LINES_PER_REQUEST),
  }),
]);
const summary = z.object({
  orderId: id,
  code: z.string(),
  serviceType,
  location: z.string().nullable(),
  status: z.enum(["OPEN", "PAID"]),
  pendingUnits: count,
  preparedUnits: count,
  oldestPendingAt: instant.nullable(),
  deadlineAt: instant.nullable(),
});
const orderItem = z.object({
  id,
  menuItem: z.object({ id, name: z.string() }),
  quantity: count.min(1),
  preparedQuantity: count,
  cancelledQuantity: count,
  remainingQuantity: count,
  minQuantity: count,
  unitPrice: count,
  amount: count,
  notes: z.string().nullable(),
  createdAt: instant,
  status: z.enum(["PENDING", "PREPARED", "CANCELLED"]),
});
export const preparationDetailOutput = summary.extend({
  createdAt: instant,
  serverTime: instant,
  items: z.array(orderItem),
  waitThresholdMinutes: z.int().positive(),
});
export const preparationListOutput = paginatedResponse(summary).extend({
  counts: z.object({ pending: count, prepared: count }),
  serverTime: instant,
});
export const prepareOutput = z.object({
  order: preparationDetailOutput,
  alreadyProcessed: z.literal(false),
});
export type PreparationQuery = z.infer<typeof preparationQuery>;
export type PrepareRequest = z.infer<typeof prepareRequest>;
