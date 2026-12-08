import { MILLISECONDS_PER_DAY } from '../../../common/constants/time.constants.ts';

export const REPORT_SOURCES = ['ORDER_ITEMS', 'EVENT_SURCHARGE', 'ROOM_RENTAL'] as const;
export const REPORT_GROUPINGS = ['day', 'month', 'year'] as const;
export const DEFAULT_REPORT_GROUPING = 'day';
export const MAX_REPORT_ROWS = 10_000;
export const MAX_REPORT_DAYS = 366;
export const MAX_REPORT_PERIOD_MS = MAX_REPORT_DAYS * MILLISECONDS_PER_DAY;
export const MAX_RANKED_ITEMS = 10;
