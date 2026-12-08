export const AREA_KINDS = ['REGULAR', 'ACOUSTIC'] as const;
export const AREA_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export const AREA_SORTS = ['id.asc', 'name.asc', 'name.desc'] as const;
export const DEFAULT_AREA_SORT = 'id.asc';
export const MAX_AREA_ID = 2_147_483_647;

export type AreaKind = (typeof AREA_KINDS)[number];
export type AreaStatus = (typeof AREA_STATUSES)[number];
export type AreaSort = (typeof AREA_SORTS)[number];
