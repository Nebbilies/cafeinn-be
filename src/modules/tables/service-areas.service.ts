import { Prisma } from '../../generated/prisma/client.ts';
import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import {
  SERVICE_AREA_ENTITY_TYPE,
  TABLES_MANAGE_PERMISSION,
  type AreaKind,
  type AreaStatus,
} from './service-areas.constants.ts';
import type {
  CreateServiceAreaInput,
  PatchServiceAreaInput,
  ServiceAreaListQuery,
} from './service-areas.schema.ts';
import {
  countActiveAreaPrograms,
  countAreaPrograms,
  countLiveAreaTables,
  countOccupiedLiveAreaTables,
  createServiceAreaRecord,
  findServiceArea,
  findServiceAreaByName,
  findServiceAreaPage,
  hasAreaBookings,
  lockLiveAreaTables,
  serviceAreaDto,
  softDeleteServiceAreaRecord,
  updateServiceAreaRecord,
} from './service-areas.repository.ts';
import { lockServiceAreas } from './tables.repository.ts';

function serviceAreaAuditState(area: {
  name: string;
  kind: AreaKind;
  status: AreaStatus;
}) {
  return { name: area.name, kind: area.kind, status: area.status };
}

async function assertNoDuplicateAreaName(
  tx: Transaction,
  name: string,
  excludeId?: number,
) {
  const existing = await findServiceAreaByName(tx, name);
  if (existing && existing.id !== excludeId) {
    throw new ApiError(409, 'AREA_NAME_EXISTS');
  }
}

function mapServiceAreaUniqueViolation(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  ) {
    throw new ApiError(409, 'AREA_NAME_EXISTS');
  }
  throw error;
}

/**
 * Authenticated-only directory read: any active staff member may list areas, and
 * the session idle timestamp is not refreshed because no permission is required.
 */
export function listServiceAreas(token: string, query: ServiceAreaListQuery) {
  return transaction(async (tx) => {
    await authorize(tx, token);
    return findServiceAreaPage(tx, query);
  }, 'RepeatableRead');
}

export function serviceAreaDetail(token: string, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token);
    const row = await findServiceArea(tx, id);
    if (!row) throw new ApiError(404, 'AREA_NOT_FOUND');
    return serviceAreaDto(row);
  });
}

export function createServiceArea(
  token: string,
  input: CreateServiceAreaInput,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, TABLES_MANAGE_PERMISSION);
    await assertNoDuplicateAreaName(tx, input.name);

    let row;
    try {
      row = await createServiceAreaRecord(tx, {
        name: input.name,
        kind: input.kind,
        status: input.status,
      });
    } catch (error) {
      mapServiceAreaUniqueViolation(error);
    }

    const dto = serviceAreaDto(row);
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_CREATED',
      entityType: SERVICE_AREA_ENTITY_TYPE,
      entityKey: { id: row.id },
      details: { after: serviceAreaAuditState(dto) },
    });
    return dto;
  });
}

export function updateServiceArea(
  token: string,
  id: number,
  input: PatchServiceAreaInput,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, TABLES_MANAGE_PERMISSION);
    await lockServiceAreas(tx, [id]);
    const before = await findServiceArea(tx, id);
    if (!before) throw new ApiError(404, 'AREA_NOT_FOUND');

    if (input.name !== undefined) {
      await assertNoDuplicateAreaName(tx, input.name, id);
    }

    if (before.kind === 'ACOUSTIC' && input.kind === 'REGULAR') {
      if ((await countAreaPrograms(tx, id)) > 0) {
        throw new ApiError(409, 'AREA_HAS_PROGRAMS');
      }
    }

    if (before.status === 'ACTIVE' && input.status === 'INACTIVE') {
      await lockLiveAreaTables(tx, id);
      if ((await countOccupiedLiveAreaTables(tx, id)) > 0) {
        throw new ApiError(409, 'AREA_HAS_OCCUPIED_TABLES');
      }
      if ((await countActiveAreaPrograms(tx, id, new Date())) > 0) {
        throw new ApiError(409, 'AREA_HAS_ACTIVE_PROGRAMS');
      }
    }

    let row;
    try {
      row = await updateServiceAreaRecord(tx, id, {
        name: input.name,
        kind: input.kind,
        status: input.status,
      });
    } catch (error) {
      mapServiceAreaUniqueViolation(error);
    }

    const dto = serviceAreaDto(row);
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_UPDATED',
      entityType: SERVICE_AREA_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: serviceAreaAuditState(before),
        after: serviceAreaAuditState(dto),
      },
    });
    return dto;
  });
}

export function deleteServiceArea(token: string, id: number) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, TABLES_MANAGE_PERMISSION);
    await lockServiceAreas(tx, [id]);
    const before = await findServiceArea(tx, id);
    if (!before) throw new ApiError(404, 'AREA_NOT_FOUND');

    await lockLiveAreaTables(tx, id);
    if ((await countLiveAreaTables(tx, id)) > 0) {
      throw new ApiError(409, 'AREA_HAS_TABLES');
    }
    if ((await countActiveAreaPrograms(tx, id, new Date())) > 0) {
      throw new ApiError(409, 'AREA_HAS_ACTIVE_PROGRAMS');
    }
    if (await hasAreaBookings(tx, id)) {
      throw new ApiError(409, 'AREA_HAS_BOOKINGS');
    }

    const deletedAt = new Date();
    await softDeleteServiceAreaRecord(tx, id, deletedAt);

    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_SOFT_DELETED',
      entityType: SERVICE_AREA_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: { ...serviceAreaAuditState(before), deleted_at: null },
        after: {
          ...serviceAreaAuditState(before),
          status: 'INACTIVE',
          deleted_at: deletedAt.toISOString(),
        },
      },
    });
  });
}
