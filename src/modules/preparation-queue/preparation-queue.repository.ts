import { Prisma } from "../../generated/prisma/client.ts";
import type { Transaction } from "../../database/transaction.ts";
import { pageOffset } from "../../common/pagination.ts";
import type { TimeWindow } from "../../common/utils/time-interval.ts";
import {
  ORDER_CODE_MIN_DIGITS,
  ORDER_CODE_PREFIX,
  PREPARATION_WAIT_THRESHOLD_SETTING_KEY,
} from "./constants/preparation-queue.constants.ts";
import type { PreparationQuery } from "./preparation-queue.schema.ts";

export type PreparationQueueRow = {
  orderId: number;
  code: string;
  serviceType: "DINE_IN" | "STUDY_ROOM" | "TAKEAWAY";
  status: "OPEN" | "PAID";
  location: string | null;
  pendingUnits: bigint;
  preparedUnits: bigint;
  oldestPendingAt: Date | null;
};

function locations(orders: Prisma.Sql) {
  return Prisma.sql`
    WITH RECURSIVE selected_orders AS (${orders}),
    moves AS (
      SELECT COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(details, '$.from_rental_id')), 'null'),
                      JSON_UNQUOTE(JSON_EXTRACT(details, '$.oldRentalId'))) AS from_id,
             COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(details, '$.to_rental_id')), 'null'),
                      JSON_UNQUOTE(JSON_EXTRACT(details, '$.newRentalId'))) AS to_id
      FROM audit_logs
      WHERE action = 'ROOM_MOVED' AND entity_type = 'RoomRental'
    ),
    rental_edges AS (
      SELECT source.id AS source_id, MIN(destination.id) AS destination_id
      FROM moves
      JOIN room_rentals source ON CAST(source.id AS CHAR) = moves.from_id
      JOIN room_rentals destination ON CAST(destination.id AS CHAR) = moves.to_id
      WHERE destination.id > source.id AND source.checked_out_at = destination.checked_in_at
      GROUP BY source.id
      HAVING COUNT(DISTINCT destination.id) = 1
    ),
    rental_chain AS (
      SELECT id AS order_id, room_rental_id AS rental_id
      FROM selected_orders WHERE room_rental_id IS NOT NULL
      UNION ALL
      SELECT c.order_id, e.destination_id
      FROM rental_chain c JOIN rental_edges e ON e.source_id = c.rental_id
    ),
    current_rentals AS (
      SELECT order_id, MAX(rental_id) AS rental_id FROM rental_chain GROUP BY order_id
    ),
    located_orders AS (
      SELECT o.*,
             CONCAT(${ORDER_CODE_PREFIX},
                    LPAD(CAST(o.id AS CHAR), GREATEST(${ORDER_CODE_MIN_DIGITS}, CHAR_LENGTH(CAST(o.id AS CHAR))), '0')) AS code,
             COALESCE(t.code, CONCAT(r.code, ' · ', r.name)) AS location
      FROM selected_orders o
      LEFT JOIN dining_tables t ON t.id = o.dining_table_id
      LEFT JOIN current_rentals c ON c.order_id = o.id
      LEFT JOIN room_rentals rental ON rental.id = c.rental_id
      LEFT JOIN study_rooms r ON r.id = rental.room_id
    )`;
}

export async function readPreparationQueue(
  tx: Transaction,
  query: PreparationQuery,
  day: TimeWindow,
) {
  const cte = Prisma.sql`
    ${locations(Prisma.sql`SELECT * FROM orders WHERE status IN ('OPEN', 'PAID')
      ${query.serviceType ? Prisma.sql`AND service_type = ${query.serviceType}` : Prisma.empty}`)},
    progress AS (
      SELECT o.id AS orderId, o.code, o.service_type AS serviceType, o.status, o.location,
             o.created_at AS createdAt,
             CAST(SUM(i.quantity - i.prepared_quantity - i.cancelled_quantity) AS SIGNED) AS pendingUnits,
             CAST(SUM(i.prepared_quantity) AS SIGNED) AS preparedUnits,
             MIN(CASE WHEN i.quantity > i.prepared_quantity + i.cancelled_quantity THEN i.created_at END) AS oldestPendingAt
      FROM located_orders o JOIN order_items i ON i.order_id = o.id
      WHERE ${
        query.search
          ? Prisma.sql`LOCATE(${query.search}, CONCAT_WS(' ', o.code, o.location,
          CASE o.service_type
            WHEN 'DINE_IN' THEN CONCAT('Bàn ', o.location, ' Table ', o.location)
            WHEN 'TAKEAWAY' THEN 'Mang đi Takeaway'
          END)) > 0`
          : Prisma.sql`1 = 1`
      }
      GROUP BY o.id, o.code, o.service_type, o.status, o.location, o.created_at
    )`;
  const prepared = Prisma.sql`pendingUnits = 0 AND preparedUnits > 0 AND createdAt >= ${day.start} AND createdAt < ${day.end}`;
  const [{ pending, completed }] = await tx.$queryRaw<
    [{ pending: bigint; completed: bigint }]
  >`
    ${cte}
    SELECT COUNT(CASE WHEN pendingUnits > 0 THEN 1 END) AS pending,
           COUNT(CASE WHEN ${prepared} THEN 1 END) AS completed FROM progress`;
  const filter =
    query.tab === "pending" ? Prisma.sql`pendingUnits > 0` : prepared;
  const sort =
    query.tab === "pending"
      ? Prisma.sql`oldestPendingAt, orderId`
      : Prisma.sql`createdAt DESC, orderId DESC`;
  const items = await tx.$queryRaw<PreparationQueueRow[]>`
    ${cte}
    SELECT orderId, code, serviceType, status, location, pendingUnits, preparedUnits, oldestPendingAt
    FROM progress WHERE ${filter} ORDER BY ${sort} LIMIT ${query.pageSize} OFFSET ${pageOffset(query)}`;
  return {
    items,
    counts: { pending: Number(pending), prepared: Number(completed) },
  };
}

export async function findPreparationLocation(
  tx: Transaction,
  orderId: number,
) {
  const [row] = await tx.$queryRaw<{ location: string | null }[]>`
    ${locations(Prisma.sql`SELECT * FROM orders WHERE id = ${orderId}`)}
    SELECT location FROM located_orders`;
  return row?.location ?? null;
}

export function findPreparationOrder(tx: Transaction, id: number) {
  return tx.order.findUnique({
    where: { id },
    select: {
      id: true,
      serviceType: true,
      status: true,
      createdAt: true,
      orderItems: {
        orderBy: { id: "asc" },
        include: { menuItem: { select: { id: true, name: true } } },
      },
    },
  });
}

export type PreparationOrderRecord = NonNullable<
  Awaited<ReturnType<typeof findPreparationOrder>>
>;

export function lockPreparationOrder(tx: Transaction, id: number) {
  return tx.$queryRaw<
    { id: number }[]
  >`SELECT id FROM orders WHERE id = ${id} FOR UPDATE`;
}

export function lockPreparationLines(tx: Transaction, orderId: number) {
  return tx.$queryRaw`SELECT id FROM order_items WHERE order_id = ${orderId} ORDER BY id FOR UPDATE`;
}

export function findPreparationOperation(
  tx: Transaction,
  orderId: number,
  operationId: string,
) {
  return tx.auditLog.findFirst({
    where: {
      action: "ITEM_PREPARED",
      entityType: "OrderItem",
      AND: [
        { details: { path: "$.orderId", equals: orderId } },
        { details: { path: "$.operationId", equals: operationId } },
      ],
    },
    select: { employeeId: true, details: true },
    orderBy: { id: "asc" },
  });
}

export function incrementPreparedQuantity(
  tx: Transaction,
  id: number,
  quantity: number,
) {
  return tx.orderItem.update({
    where: { id },
    data: { preparedQuantity: { increment: quantity } },
    select: { id: true },
  });
}

export function findWaitThreshold(tx: Transaction) {
  return tx.systemSetting.findUnique({
    where: { key: PREPARATION_WAIT_THRESHOLD_SETTING_KEY },
    select: { value: true },
  });
}
