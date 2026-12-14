import { z } from "zod";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { pageResult } from "../../common/pagination.ts";
import {
  vietnamDate,
  vietnamDateRange,
} from "../../common/utils/time-interval.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  MAX_PREPARATION_WRITE_ATTEMPTS,
  PREPARATION_PERMISSION,
} from "./constants/preparation-queue.constants.ts";
import {
  presentPreparationDetail,
  presentPreparationSummary,
} from "./preparation-queue.presenter.ts";
import {
  findPreparationLocation,
  findPreparationOperation,
  findPreparationOrder,
  findWaitThreshold,
  incrementPreparedQuantity,
  lockPreparationLines,
  lockPreparationOrder,
  readPreparationQueue,
  type PreparationOrderRecord,
} from "./preparation-queue.repository.ts";
import type {
  PreparationQuery,
  PrepareRequest,
} from "./preparation-queue.schema.ts";
import {
  describePreparationOperation,
  remainingQuantity,
  type RequestedQuantities,
} from "./utils/preparation-operation.ts";
import { parseWaitThreshold } from "./utils/preparation-wait.ts";

const MYSQL_LOCK_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "1205",
  "1213",
]);
const rawMySqlErrorMeta = z.object({
  driverAdapterError: z.object({
    cause: z.object({ originalCode: z.string() }),
  }),
});

export class PreparationQuantityError extends ApiError {
  readonly orderItemId: number;
  readonly remainingQuantity: number;

  constructor(orderItemId: number, remainingQuantity: number) {
    super(409, "PREPARE_QUANTITY_INVALID");
    this.orderItemId = orderItemId;
    this.remainingQuantity = remainingQuantity;
  }
}

async function waitThreshold(tx: Transaction) {
  return parseWaitThreshold((await findWaitThreshold(tx))?.value);
}

async function requireOrder(tx: Transaction, orderId: number) {
  const order = await findPreparationOrder(tx, orderId);
  if (!order || order.status === "CANCELLED")
    throw new ApiError(404, "PREPARATION_ORDER_NOT_FOUND");
  return { ...order, status: order.status };
}

export function listPreparation(token: string, query: PreparationQuery) {
  return transaction(async (tx) => {
    await authorize(tx, token, PREPARATION_PERMISSION);
    const now = new Date();
    const today = vietnamDate(now);
    const threshold = await waitThreshold(tx);
    const { items, counts } = await readPreparationQueue(
      tx,
      query,
      vietnamDateRange(today, today),
    );
    const summaries = items.map((item) =>
      presentPreparationSummary(item, threshold),
    );
    return {
      ...pageResult(summaries, query, counts[query.tab]),
      counts,
      serverTime: now.toISOString(),
    };
  }, "RepeatableRead");
}

export function getPreparation(token: string, orderId: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, PREPARATION_PERMISSION);
    const order = await requireOrder(tx, orderId);
    const now = new Date();
    const threshold = await waitThreshold(tx);
    const location = await findPreparationLocation(tx, orderId);
    return presentPreparationDetail(order, location, now, threshold);
  }, "RepeatableRead");
}

function changes(
  order: PreparationOrderRecord,
  requested: RequestedQuantities,
) {
  if (!requested) {
    const pending = order.orderItems
      .map((item) => ({ item, quantity: remainingQuantity(item) }))
      .filter(({ quantity }) => quantity > 0);
    if (pending.length === 0)
      throw new ApiError(
        409,
        "PREPARE_QUANTITY_INVALID",
        "No units remain to prepare.",
      );
    return pending;
  }
  const items = new Map(order.orderItems.map((item) => [item.id, item]));
  return requested.map(([id, quantity]) => {
    const item = items.get(id);
    if (!item) throw new ApiError(404, "ORDER_ITEM_NOT_FOUND");
    const remaining = remainingQuantity(item);
    if (quantity > remaining) throw new PreparationQuantityError(id, remaining);
    return { item, quantity };
  });
}

function retryableWriteConflict(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
  if (error.code !== "P2010") return false;
  const meta = rawMySqlErrorMeta.safeParse(error.meta);
  return meta.success &&
    MYSQL_LOCK_CONFLICT_CODES.has(meta.data.driverAdapterError.cause.originalCode);
}

export async function prepareOrder(
  token: string,
  orderId: number,
  request: PrepareRequest,
) {
  const { requested, fingerprint } = describePreparationOperation(request);
  const write = () =>
    transaction(async (tx) => {
      const actor = await authorize(tx, token, PREPARATION_PERMISSION);
      if (!request.operationId.startsWith(`${orderId}:`))
        throw new ApiError(409, "PREPARATION_OPERATION_CONFLICT");
      if ((await lockPreparationOrder(tx, orderId)).length === 0)
        throw new ApiError(404, "PREPARATION_ORDER_NOT_FOUND");
      const previous = await findPreparationOperation(
        tx,
        orderId,
        request.operationId,
      );
      if (previous) {
        const same =
          previous.employeeId === actor.id &&
          typeof previous.details === "object" &&
          previous.details !== null &&
          "fingerprint" in previous.details &&
          previous.details.fingerprint === fingerprint;
        throw new ApiError(
          409,
          same
            ? "PREPARATION_ALREADY_PROCESSED"
            : "PREPARATION_OPERATION_CONFLICT",
        );
      }
      await lockPreparationLines(tx, orderId);
      const order = await requireOrder(tx, orderId);
      const plan = changes(order, requested);
      const threshold = await waitThreshold(tx);
      const now = new Date();
      for (const { item, quantity } of plan) {
        await incrementPreparedQuantity(tx, item.id, quantity);
        await audit(tx, {
          action: "ITEM_PREPARED",
          entityType: "OrderItem",
          entityKey: { id: item.id },
          employeeId: actor.id,
          createdAt: now,
          details: {
            quantity,
            unitPrice: item.unitPrice,
            orderId,
            operationId: request.operationId,
            fingerprint,
          },
        });
        item.preparedQuantity += quantity;
      }
      const location = await findPreparationLocation(tx, orderId);
      return {
        order: presentPreparationDetail(order, location, now, threshold),
        alreadyProcessed: false as const,
      };
    });
  for (let attempt = 0; attempt < MAX_PREPARATION_WRITE_ATTEMPTS; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (!retryableWriteConflict(error)) throw error;
    }
  }
  throw new ApiError(409, "PREPARATION_CHANGED");
}
