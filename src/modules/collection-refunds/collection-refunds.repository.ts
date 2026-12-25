import { MAX_SIGNED_INT } from '../../common/constants/database-limits.constants.ts';
import { pageOffset } from '../../common/pagination.ts';
import type { Transaction } from '../../database/transaction.ts';
import { Prisma } from '../../generated/prisma/client.ts';
import type { PaymentMethod } from '../../generated/prisma/enums.ts';
import type { CollectionFilters, CollectionQuery } from './collection-refunds.schema.ts';
import { MAX_REPORT_ROWS, type REPORT_SOURCES } from './constants/collection-refunds.constants.ts';

export type Movement = {
  kind: 'COLLECTION' | 'REFUND';
  id: number;
  transactionId: number;
  orderId: number;
  occurredAt: Date;
  source: typeof REPORT_SOURCES[number];
  method: PaymentMethod;
  shiftId: number;
  amount: string;
  settledAt: Date | null;
  unknownSince: Date | null;
};

const settledOrderIdsSchema = JSON.stringify({
  type: 'array',
  items: {
    type: 'number',
    multipleOf: 1,
    minimum: 1,
    maximum: MAX_SIGNED_INT,
  },
});
// MariaDB rejects a parameterized schema argument for JSON_SCHEMA_VALID, so
// inline this trusted constant as a literal for both MySQL and MariaDB.
const settledOrderIdsSchemaLiteral = `'${settledOrderIdsSchema.replaceAll("'", "''")}'`;

function movementScope(filters: CollectionFilters, shiftIds?: readonly number[]) {
  const end = new Date(filters.to);
  // The allocation view's source codes retain its creation collation. Match the ASCII codes exactly.
  const scope = [
    filters.method && Prisma.sql`m.method = ${filters.method}`,
    filters.shiftId && Prisma.sql`m.shift_id = ${Number(filters.shiftId)}`,
    shiftIds?.length && Prisma.sql`m.shift_id IN (${Prisma.join(shiftIds)})`,
    filters.orderId && Prisma.sql`(m.order_id = ${Number(filters.orderId)} OR m.order_id IS NULL)`,
    filters.source && Prisma.sql`(CAST(m.source AS BINARY) = CAST(${filters.source} AS BINARY) OR m.source IS NULL)`,
    filters.eventId && Prisma.sql`(m.event_id = ${Number(filters.eventId)} OR m.source IS NULL)`,
  ].filter((predicate): predicate is Prisma.Sql => Boolean(predicate));
  const filtered = scope.length ? Prisma.sql`AND ${Prisma.join(scope, ' AND ')}` : Prisma.empty;

  return Prisma.sql`
    WITH event_keys AS (
      SELECT action, JSON_UNQUOTE(JSON_EXTRACT(entity_key, '$.id')) AS ref,
             COUNT(*) AS event_count, MIN(id) AS event_id, MIN(created_at) AS first_effective_at
      FROM audit_logs
      WHERE (action = 'PAYMENT_CONFIRMED' AND entity_type = 'PaymentTransaction')
         OR (action = 'REFUND_COMPLETED' AND entity_type = 'RefundRequest')
      GROUP BY action, ref
    ), allocation_totals AS (
      SELECT transaction_id, SUM(amount) AS amount FROM payment_allocations GROUP BY transaction_id
    ), allocation_sources AS (
      SELECT v.allocation_id, v.transaction_id, v.source_kind, v.original_order_id, v.amount,
             attendance.special_event_id AS event_id
      FROM v_payment_allocation_orders v
      JOIN payment_allocations p ON p.id = v.allocation_id
      LEFT JOIN event_surcharges surcharge ON surcharge.id = p.event_surcharge_id
      LEFT JOIN event_check_ins check_in ON check_in.id = surcharge.check_in_id
      LEFT JOIN event_attendances attendance ON attendance.id = check_in.attendance_id
    ), collections AS (
      SELECT 'COLLECTION' AS kind, s.allocation_id AS movement_id, t.id AS transaction_id,
             s.original_order_id AS order_id, e.created_at AS occurred_at, s.source_kind AS source,
             t.method, t.received_in_shift_id AS shift_id, s.amount, s.event_id,
             t.created_at AS recorded_at, k.first_effective_at,
             IF(s.original_order_id IS NULL OR totals.amount IS NULL OR totals.amount <> t.amount, 0, 1) AS valid_source,
             JSON_EXTRACT(e.details, '$.fullyPaidOrderIds') AS settled_orders
      FROM payment_transactions t
      LEFT JOIN event_keys k ON k.action = 'PAYMENT_CONFIRMED' AND k.ref = CAST(t.id AS CHAR)
      LEFT JOIN audit_logs e ON e.id = k.event_id AND k.event_count = 1
      LEFT JOIN allocation_sources s ON s.transaction_id = t.id
      LEFT JOIN allocation_totals totals ON totals.transaction_id = t.id
      WHERE t.kind = 'COLLECTION' AND t.status = 'SUCCEEDED'
        AND (t.created_at < ${end} OR k.first_effective_at < ${end})
    ), refunds AS (
      SELECT 'REFUND' AS kind, r.id AS movement_id, t.id AS transaction_id,
             s.original_order_id AS order_id, e.created_at AS occurred_at, s.source_kind AS source,
             t.method, t.received_in_shift_id AS shift_id, r.amount, s.event_id,
             r.created_at AS recorded_at, k.first_effective_at,
             IF(s.original_order_id IS NOT NULL AND t.kind = 'REFUND' AND t.status = 'SUCCEEDED'
                AND t.amount = r.amount AND collected.kind = 'COLLECTION' AND collected.status = 'SUCCEEDED', 1, 0) AS valid_source,
             NULL AS settled_orders
      FROM refund_requests r
      LEFT JOIN payment_transactions t ON t.id = r.refund_transaction_id
      LEFT JOIN allocation_sources s ON s.allocation_id = r.allocation_id
      LEFT JOIN payment_transactions collected ON collected.id = s.transaction_id
      LEFT JOIN event_keys k ON k.action = 'REFUND_COMPLETED' AND k.ref = CAST(r.id AS CHAR)
      LEFT JOIN audit_logs e ON e.id = k.event_id AND k.event_count = 1
        AND JSON_UNQUOTE(JSON_EXTRACT(e.details, '$.transactionId')) = CAST(t.id AS CHAR)
      WHERE r.status = 'COMPLETED' AND (r.created_at < ${end} OR k.first_effective_at < ${end})
    ), order_settlement_events AS (
      SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(e.details, '$.orderId')) AS SIGNED) AS order_id,
             e.created_at AS occurred_at,
             e.created_at AS first_effective_at,
             e.created_at AS recorded_at,
             1 AS valid_source,
             JSON_EXTRACT(e.details, '$.fullyPaidOrderIds') AS settled_orders
      FROM audit_logs e
      WHERE ((e.action = 'ITEM_CANCELLED' AND e.entity_type = 'ItemCancellationRequest')
          OR (e.action = 'RECORD_UPDATED' AND e.entity_type = 'ChargeAdjustmentRequest'))
        AND JSON_EXTRACT(e.details, '$.fullyPaidOrderIds') IS NOT NULL
        AND e.created_at < ${end}
    ), settlement_evidence AS (
      SELECT order_id, occurred_at, first_effective_at, recorded_at, valid_source, settled_orders,
             COALESCE(JSON_SCHEMA_VALID(${Prisma.raw(settledOrderIdsSchemaLiteral)}, settled_orders), 0) AS valid_settled_orders
      FROM (
        SELECT order_id, occurred_at, first_effective_at, recorded_at, valid_source, settled_orders
        FROM collections WHERE order_id IS NOT NULL
        UNION ALL
        SELECT order_id, occurred_at, first_effective_at, recorded_at, valid_source, settled_orders
        FROM order_settlement_events WHERE order_id IS NOT NULL
      ) raw_settlement
    ), settlement AS (
      SELECT order_id,
        MIN(CASE WHEN valid_source = 1 AND valid_settled_orders = 1
                   AND JSON_CONTAINS(settled_orders, CAST(order_id AS CHAR)) = 1
                 THEN occurred_at END) AS settled_at,
        MIN(CASE WHEN occurred_at IS NULL OR valid_source = 0 OR valid_settled_orders = 0
                 THEN COALESCE(occurred_at, first_effective_at, recorded_at) END) AS unknown_since
      FROM settlement_evidence GROUP BY order_id
    ), scoped AS (
      SELECT m.* FROM (SELECT * FROM collections UNION ALL SELECT * FROM refunds) m
      WHERE (m.occurred_at IS NULL OR (m.occurred_at >= ${new Date(filters.from)} AND m.occurred_at < ${end}))
        ${filtered}
    )`;
}

function movementsSql(filters: CollectionFilters, shiftIds?: readonly number[]) {
  return Prisma.sql`${movementScope(filters, shiftIds)}
    SELECT m.kind, m.movement_id AS id, m.transaction_id AS transactionId,
           m.order_id AS orderId, m.occurred_at AS occurredAt, m.source, m.event_id AS eventId,
           m.method, m.shift_id AS shiftId, CAST(m.amount AS CHAR) AS amount,
           s.settled_at AS settledAt, s.unknown_since AS unknownSince
    FROM scoped m LEFT JOIN settlement s ON m.kind = 'COLLECTION' AND s.order_id = m.order_id
    WHERE m.valid_source = 1 AND m.occurred_at IS NOT NULL
    ORDER BY m.occurred_at DESC, m.kind ASC, m.movement_id DESC`;
}

type AttributedMovement = Movement & { eventId: number | null };

export function findCollectionMovements(tx: Transaction, filters: CollectionFilters, shiftIds?: readonly number[]) {
  return tx.$queryRaw<AttributedMovement[]>(Prisma.sql`${movementsSql(filters, shiftIds)} LIMIT ${MAX_REPORT_ROWS + 1}`);
}

export function findMovementPage(tx: Transaction, query: CollectionQuery) {
  return tx.$queryRaw<AttributedMovement[]>(Prisma.sql`
    ${movementsSql(query)} LIMIT ${query.pageSize} OFFSET ${pageOffset(query)}`);
}

export async function hasMissingMovements(tx: Transaction, filters: CollectionFilters) {
  const rows = await tx.$queryRaw<{ missing: number }[]>(Prisma.sql`${movementScope(filters)}
    SELECT 1 AS missing FROM scoped WHERE valid_source = 0 OR occurred_at IS NULL LIMIT 1`);
  return rows.length > 0;
}

export async function findMissingMovementShifts(tx: Transaction, filters: CollectionFilters, shiftIds: readonly number[]) {
  const rows = await tx.$queryRaw<{ shiftId: number }[]>(Prisma.sql`${movementScope(filters, shiftIds)}
    SELECT DISTINCT shift_id AS shiftId FROM scoped WHERE valid_source = 0 OR occurred_at IS NULL`);
  return new Set(rows.map(({ shiftId }) => shiftId));
}

export async function findItemMovementEvidence(tx: Transaction, filters: CollectionFilters) {
  const settlementOrderScope = filters.orderId
    ? Prisma.sql`AND c.order_id = ${Number(filters.orderId)}`
    : Prisma.empty;
  const rows = await tx.$queryRaw<{ action: string; orderId: number | bigint | null; detailsJson: string | null }[]>(Prisma.sql`
    ${movementScope(filters)}
    SELECT action, orderId, detailsJson
    FROM (
      SELECT e.action, r.order_id AS orderId, CAST(e.details AS CHAR) AS detailsJson
      FROM event_keys k
      JOIN audit_logs e ON e.id = k.event_id
      LEFT JOIN refunds r ON e.action = 'REFUND_COMPLETED' AND r.movement_id = CAST(k.ref AS UNSIGNED)
      WHERE k.event_count = 1 AND e.created_at >= ${new Date(filters.from)} AND e.created_at < ${new Date(filters.to)}
        AND EXISTS (
          SELECT 1 FROM scoped m WHERE m.valid_source = 1 AND m.occurred_at = e.created_at
          AND ((e.action = 'PAYMENT_CONFIRMED' AND m.kind = 'COLLECTION' AND CAST(m.transaction_id AS CHAR) = k.ref)
            OR (e.action = 'REFUND_COMPLETED' AND m.kind = 'REFUND'
              AND CAST(m.source AS BINARY) = _binary'ORDER_ITEMS' AND CAST(m.movement_id AS CHAR) = k.ref))
        )
      UNION ALL
      SELECT e.action,
             CAST(JSON_UNQUOTE(JSON_EXTRACT(e.details, '$.orderId')) AS SIGNED) AS orderId,
             CAST(e.details AS CHAR) AS detailsJson
      FROM audit_logs e
      WHERE ((e.action = 'ITEM_CANCELLED' AND e.entity_type = 'ItemCancellationRequest')
          OR (e.action = 'RECORD_UPDATED' AND e.entity_type = 'ChargeAdjustmentRequest'))
        AND JSON_EXTRACT(e.details, '$.fullyPaidOrderIds') IS NOT NULL
        AND e.created_at >= ${new Date(filters.from)} AND e.created_at < ${new Date(filters.to)}
        AND EXISTS (
          SELECT 1 FROM collections c
          WHERE c.valid_source = 1 AND c.occurred_at <= e.created_at
            AND c.order_id = CAST(JSON_UNQUOTE(JSON_EXTRACT(e.details, '$.orderId')) AS SIGNED)
            ${settlementOrderScope}
        )
    ) item_events
    LIMIT ${MAX_REPORT_ROWS + 1}`);
  return rows.map((row) => ({
    action: row.action,
    orderId: row.orderId === null ? null : Number(row.orderId),
    detailsJson: row.detailsJson,
  }));
}

export async function findReportItems(tx: Transaction, itemIds: number[]) {
  if (itemIds.length === 0) return [];
  return tx.orderItem.findMany({
    where: { id: { in: itemIds } },
    select: { id: true, orderId: true, quantity: true, unitPrice: true, menuItem: { select: { id: true, name: true } } },
  });
}
