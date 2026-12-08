export const TABLE_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export const TABLE_OCCUPANCIES = ['VACANT', 'OCCUPIED'] as const;
export const TABLE_SORTS = [
  'id.asc',
  'code.asc',
  'code.desc',
  'seats.asc',
  'seats.desc',
] as const;
export const DEFAULT_TABLE_SORT = 'id.asc';
export const MAX_TABLE_ID = 2_147_483_647;
export const MAX_TABLE_CODE_LENGTH = 10;
export const MIN_TABLE_SEATS = 1;
export const MAX_TABLE_SEATS = 255;
export const DINING_TABLE_ENTITY_TYPE = 'dining_tables' as const;

/**
 * Table reads and occupancy actions are available to table configuration and sales staff.
 * Table configuration mutations (create, update, delete) remain restricted to `tables.manage`.
 */
export const TABLE_READ_PERMISSIONS = ['tables.manage', 'sales.manage'] as const;
export const TABLE_OCCUPANCY_PERMISSIONS = TABLE_READ_PERMISSIONS;

export type DiningTableStatus = (typeof TABLE_STATUSES)[number];
export type TableOccupancyValue = (typeof TABLE_OCCUPANCIES)[number];
export type DiningTableSort = (typeof TABLE_SORTS)[number];
