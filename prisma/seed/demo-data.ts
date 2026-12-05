import { emptyData, type DemoData } from "./data-types.ts";
import { addDemoAuditHistory } from "./demo-audit.ts";
import { demoCalendar, type DemoMode } from "./demo-calendar.ts";
import {
  addDemoMenu,
  addDemoStaff,
  addDemoVenues,
} from "./demo-directories.ts";
import {
  addDemoPrograms,
  addFutureEventBookings,
  addHistoricalEventBookings,
  adjustDemoEventArrivals,
} from "./demo-events.ts";
import {
  addDemoExpenses,
  addDemoRefunds,
  addDemoShifts,
  addPendingCollections,
  closeDemoShifts,
} from "./demo-finance.ts";
import {
  addDemoRoomReservations,
  finalizeDemoRentalTimestamps,
} from "./demo-rooms.ts";
import { addDemoOrders } from "./demo-sales.ts";
import { addDemoProfitReports } from "./profit-fixtures.ts";

export const DEMO_VERSION = "1";
export const DEMO_MARKER = "DEMO_SEED_V1";
export const DEMO_PASSWORD = "cafeinn@123";

export function buildDemoData(
  referenceDate: string,
  mode: DemoMode = "current",
) {
  const data = emptyData();
  const calendar = demoCalendar(referenceDate);
  addDemoStaff(data, calendar);
  addDemoMenu(data, calendar);
  addDemoVenues(data, calendar);
  addDemoShifts(data, calendar);
  const programDays = addDemoPrograms(data, calendar);
  addHistoricalEventBookings(data, calendar, programDays);
  addDemoOrders(data, calendar, programDays, mode);
  addDemoRoomReservations(data, calendar);
  addFutureEventBookings(data, calendar);
  adjustDemoEventArrivals(data, calendar);
  addPendingCollections(data, calendar);
  addDemoRefunds(data, calendar);
  closeDemoShifts(data);
  addDemoExpenses(data, calendar, mode);
  const evidence = addDemoProfitReports(
    data,
    calendar,
    mode === "legacy",
    mode === "upgrade",
  );
  finalizeDemoRentalTimestamps(data);
  addDemoAuditHistory(data, evidence, mode);
  data.systemSetting.push({
    key: "DEMO_CURRENCY",
    value: "VND",
    description: "Demo amounts use whole Vietnamese dong",
    ...calendar.meta(),
  });
  syncDeletedRecordTimestamps(data);
  return data;
}

function syncDeletedRecordTimestamps(data: DemoData) {
  for (const rows of [data.employee, data.menuItem, data.diningTable]) {
    for (const row of rows) {
      if (row.deletedAt) row.updatedAt = row.deletedAt;
    }
  }
}
