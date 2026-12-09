import {
  AUDIT_READ_PERMISSION,
  EVENTS_MANAGE_PERMISSION,
  REPORTS_READ_PERMISSION,
  REPORTS_MANAGE_PERMISSION,
  EXPENSES_MANAGE_PERMISSION,
} from "../../common/constants/permissions.constants.ts";

export const staffGrants = {
  ADMIN: [
    "users.manage",
    REPORTS_READ_PERMISSION,
    REPORTS_MANAGE_PERMISSION,
    "menu.manage",
    "tables.manage",
    "rooms.manage",
    "refunds.approve",
    EXPENSES_MANAGE_PERMISSION,
    "policies.manage",
    AUDIT_READ_PERMISSION,
  ],
  EVENT_STAFF: [EVENTS_MANAGE_PERMISSION],
  SALES_STAFF: ["sales.manage", "menu.status", "refunds.request"],
} as const;
