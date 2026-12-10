import { Prisma } from '../../generated/prisma/client.ts';
import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import { authorize, authorizeAnyOf } from '../auth/auth.service.ts';
import type {
  CreateDiningTableInput,
  DiningTableListQuery,
  PatchDiningTableInput,
} from './dining-tables.schema.ts';
import {
  DINING_TABLE_ENTITY_TYPE,
  TABLE_OCCUPANCY_PERMISSIONS,
  TABLE_READ_PERMISSIONS,
  type DiningTableStatus,
  type TableOccupancyValue,
} from './dining-tables.constants.ts';
import { TABLES_MANAGE_PERMISSION } from './service-areas.constants.ts';
import {
  countOpenTableOrders,
  createDiningTableRecord,
  diningTableDto,
  findDiningTable,
  findDiningTableAreaSnapshot,
  findDiningTableByCode,
  findDiningTablePage,
  hasUnservedTableOrderItems,
  lockDiningTable,
  markDiningTableVacant,
  softDeleteDiningTableRecord,
  updateDiningTableRecord,
  type SelectedDiningTable,
} from './dining-tables.repository.ts';
import { findArea, lockServiceAreas } from './tables.repository.ts';
import {
  assertTableServiceable,
  lockTableContext,
  occupyTable,
} from './tables.public.ts';

class StaleTableAreaSnapshotError extends Error {}

function diningTableAuditState(table: {
  areaId: number;
  code: string;
  seats: number;
  status: DiningTableStatus;
  occupancy: TableOccupancyValue;
}) {
  return {
    areaId: table.areaId,
    code: table.code,
    seats: table.seats,
    status: table.status,
    occupancy: table.occupancy,
  };
}

async function assertTargetAreaAvailable(tx: Transaction, areaId: number) {
  const area = await findArea(tx, areaId);
  if (area?.deletedAt !== null || area?.status !== 'ACTIVE') {
    throw new ApiError(422, 'AREA_UNAVAILABLE');
  }
}

async function assertNoDuplicateTableCode(
  tx: Transaction,
  code: string,
  excludeId?: number,
) {
  const existing = await findDiningTableByCode(tx, code);
  if (existing && existing.id !== excludeId) {
    throw new ApiError(409, 'TABLE_CODE_EXISTS');
  }
}

function mapDiningTableUniqueViolation(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    throw new ApiError(409, 'TABLE_CODE_EXISTS');
  }
  throw error;
}

async function assertTableConfigurable(
  tx: Transaction,
  before: SelectedDiningTable | null,
): Promise<SelectedDiningTable> {
  if (!before) throw new ApiError(404, 'TABLE_NOT_FOUND');
  if (before.occupancy !== 'VACANT') {
    throw new ApiError(409, 'TABLE_OCCUPIED');
  }
  if ((await countOpenTableOrders(tx, before.id)) > 0) {
    throw new ApiError(409, 'TABLE_HAS_OPEN_ORDER');
  }
  return before;
}

/**
 * Table reads accept `tables.manage` or `sales.manage`. The any-of authorization
 * refreshes the session idle timestamp only after a successful permission check.
 */
export function listDiningTables(token: string, query: DiningTableListQuery) {
  return transaction(async (tx) => {
    await authorizeAnyOf(tx, token, TABLE_READ_PERMISSIONS);
    return findDiningTablePage(tx, query);
  }, 'RepeatableRead');
}

export function diningTableDetail(token: string, id: number) {
  return transaction(async (tx) => {
    await authorizeAnyOf(tx, token, TABLE_READ_PERMISSIONS);
    const row = await findDiningTable(tx, id);
    if (!row) throw new ApiError(404, 'TABLE_NOT_FOUND');
    return diningTableDto(row);
  });
}

export function createDiningTable(
  token: string,
  input: CreateDiningTableInput,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, TABLES_MANAGE_PERMISSION);
    await lockServiceAreas(tx, [input.areaId]);
    await assertTargetAreaAvailable(tx, input.areaId);
    await assertNoDuplicateTableCode(tx, input.code);

    let row;
    try {
      row = await createDiningTableRecord(tx, {
        areaId: input.areaId,
        code: input.code,
        seats: input.seats,
        status: input.status,
        occupancy: 'VACANT',
      });
    } catch (error) {
      mapDiningTableUniqueViolation(error);
    }

    const dto = diningTableDto(row);
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_CREATED',
      entityType: DINING_TABLE_ENTITY_TYPE,
      entityKey: { id: row.id },
      details: { after: diningTableAuditState(dto) },
    });
    return dto;
  });
}

export function updateDiningTable(
  token: string,
  id: number,
  input: PatchDiningTableInput,
): Promise<ReturnType<typeof diningTableDto>> {
  const MAX_ATTEMPTS = 5;
  async function attempt(
    attemptNumber: number,
  ): Promise<ReturnType<typeof diningTableDto>> {
    try {
      return await transaction(async (tx) => {
        const actor = await authorize(tx, token, TABLES_MANAGE_PERMISSION);
        const snapshot = await findDiningTableAreaSnapshot(tx, id);
        if (!snapshot) throw new ApiError(404, 'TABLE_NOT_FOUND');

        await lockServiceAreas(
          tx,
          input.areaId === undefined
            ? [snapshot.areaId]
            : [snapshot.areaId, input.areaId],
        );
        await lockDiningTable(tx, id);

        const rowBefore = await findDiningTable(tx, id);
        if (!rowBefore) throw new ApiError(404, 'TABLE_NOT_FOUND');
        // Retry if a concurrent move changed the source area before our area locks landed.
        if (rowBefore.areaId !== snapshot.areaId) {
          throw new StaleTableAreaSnapshotError();
        }

        const before = await assertTableConfigurable(tx, rowBefore);
        const isMoving =
          input.areaId !== undefined && input.areaId !== before.areaId;
        const isActivating =
          before.status !== 'ACTIVE' && input.status === 'ACTIVE';
        if (isMoving || isActivating) {
          await assertTargetAreaAvailable(tx, input.areaId ?? before.areaId);
        }

        if (input.code !== undefined) {
          await assertNoDuplicateTableCode(tx, input.code, id);
        }

        let rowAfter;
        try {
          rowAfter = await updateDiningTableRecord(tx, id, {
            areaId: input.areaId,
            code: input.code,
            seats: input.seats,
            status: input.status,
          });
        } catch (error) {
          mapDiningTableUniqueViolation(error);
        }

        const dto = diningTableDto(rowAfter);
        await audit(tx, {
          employeeId: actor.id,
          action: 'RECORD_UPDATED',
          entityType: DINING_TABLE_ENTITY_TYPE,
          entityKey: { id },
          details: {
            before: diningTableAuditState(before),
            after: diningTableAuditState(dto),
          },
        });
        return dto;
      });
    } catch (error) {
      if (!(error instanceof StaleTableAreaSnapshotError)) throw error;
      if (attemptNumber + 1 >= MAX_ATTEMPTS) {
        throw new ApiError(409, 'TABLE_AREA_CHANGED');
      }
      return attempt(attemptNumber + 1);
    }
  }
  return attempt(0);
}

export function deleteDiningTable(token: string, id: number) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, TABLES_MANAGE_PERMISSION);
    await lockDiningTable(tx, id);
    const before = await assertTableConfigurable(
      tx,
      await findDiningTable(tx, id),
    );

    const deletedAt = new Date();
    await softDeleteDiningTableRecord(tx, id, deletedAt);

    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_SOFT_DELETED',
      entityType: DINING_TABLE_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: { ...diningTableAuditState(before), deleted_at: null },
        after: {
          ...diningTableAuditState(before),
          status: 'INACTIVE',
          deleted_at: deletedAt.toISOString(),
        },
      },
    });
  });
}

/**
 * Explicit staff occupy transition: checks missing/deleted (`404 TABLE_NOT_FOUND`),
 * then already occupied (`409 TABLE_OCCUPIED` regardless of table/area status),
 * then serviceability (`422 TABLE_UNAVAILABLE` / `422 AREA_UNAVAILABLE`), then
 * sets `OCCUPIED` and writes a `RECORD_UPDATED` audit with occupancy before/after.
 */
export function occupyDiningTable(token: string, id: number) {
  return transaction(async (tx) => {
    const actor = await authorizeAnyOf(tx, token, TABLE_OCCUPANCY_PERMISSIONS);
    const context = await lockTableContext(tx, id);
    if (context.occupancy === 'OCCUPIED') {
      throw new ApiError(409, 'TABLE_OCCUPIED');
    }
    assertTableServiceable(context);
    await occupyTable(tx, id);
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_UPDATED',
      entityType: DINING_TABLE_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: { occupancy: 'VACANT' },
        after: { occupancy: 'OCCUPIED' },
      },
    });
  });
}

/**
 * Explicit staff table-release transition: locks only the employee (via authorization)
 * and the dining-table row, then checks blockers in strict precedence order:
 * 1. Missing or soft-deleted table (`404 TABLE_NOT_FOUND`)
 * 2. Not occupied (`409 TABLE_NOT_OCCUPIED`, before order or item checks)
 * 3. Any `OPEN` order (`409 TABLE_HAS_OPEN_ORDER`)
 * 4. Any item in a non-`CANCELLED` order with `preparedQuantity + cancelledQuantity < quantity`
 *    (`409 TABLE_HAS_UNSERVED_ITEMS`)
 *
 * Active table or area status is intentionally not required so an inconsistent occupied
 * table can still become `VACANT`. Transitions occupancy to `VACANT` and writes one
 * `TABLE_RELEASED` audit in the same transaction.
 *
 * Serializes against future dine-in order creation on the dining-table row lock when
 * order writers go through `tables.public.ts` (`lockTableContext` -> `assertTableServiceable`
 * -> `occupyTable` -> insert order). Writers that bypass that seam do not receive this
 * serialization guarantee. Payment, order cancellation, shift closing, and elapsed time
 * never invoke this transition.
 */
export function releaseDiningTable(token: string, id: number) {
  return transaction(async (tx) => {
    const actor = await authorizeAnyOf(tx, token, TABLE_OCCUPANCY_PERMISSIONS);
    const context = await lockTableContext(tx, id);
    if (context.occupancy !== 'OCCUPIED') {
      throw new ApiError(409, 'TABLE_NOT_OCCUPIED');
    }
    if ((await countOpenTableOrders(tx, id)) > 0) {
      throw new ApiError(409, 'TABLE_HAS_OPEN_ORDER');
    }
    if (await hasUnservedTableOrderItems(tx, id)) {
      throw new ApiError(409, 'TABLE_HAS_UNSERVED_ITEMS');
    }
    await markDiningTableVacant(tx, id);
    await audit(tx, {
      employeeId: actor.id,
      action: 'TABLE_RELEASED',
      entityType: DINING_TABLE_ENTITY_TYPE,
      entityKey: { id },
      details: {
        tableId: context.id,
        areaId: context.areaId,
        code: context.code,
        before: { occupancy: 'OCCUPIED' },
        after: { occupancy: 'VACANT' },
      },
    });
  });
}
