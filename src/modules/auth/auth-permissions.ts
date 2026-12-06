import { AUDIT_READ_PERMISSION, EVENTS_MANAGE_PERMISSION, REPORTS_READ_PERMISSION } from '../../common/constants/permissions.constants.ts';

export const staffGrants = {
  ADMIN: [
    'users.manage',
    REPORTS_READ_PERMISSION,
    'menu.manage',
    'tables.manage',
    'rooms.manage',
    'refunds.approve',
    'expenses.manage',
    'policies.manage',
    AUDIT_READ_PERMISSION,
  ],
  EVENT_STAFF: [EVENTS_MANAGE_PERMISSION],
  SALES_STAFF: ['sales.manage', 'menu.status', 'refunds.request'],
} as const;
