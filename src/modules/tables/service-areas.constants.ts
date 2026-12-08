export const AREA_KINDS = ['REGULAR', 'ACOUSTIC'] as const;
export const AREA_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export const AREA_SORTS = ['id.asc', 'name.asc', 'name.desc'] as const;
export const DEFAULT_AREA_SORT = 'id.asc';
export const MAX_AREA_ID = 2_147_483_647;
export const TABLES_MANAGE_PERMISSION = 'tables.manage' as const;
export const SERVICE_AREA_ENTITY_TYPE = 'service_areas' as const;

export type AreaKind = (typeof AREA_KINDS)[number];
export type AreaStatus = (typeof AREA_STATUSES)[number];
export type AreaSort = (typeof AREA_SORTS)[number];
