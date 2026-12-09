import { vietnamDateRange } from "../../common/utils/time-interval.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { ReportPeriod } from "./profit-reports.schema.ts";
import {
  findCheckInCharges,
  findCheckoutCharges,
  findPeriodEvents,
  findPreparedOrderItems,
  findSourceEvents,
  type RevenueRange,
} from "./profit-revenue.repository.ts";
import { preparationDetails, type VerifiedRefundEvidence } from "./profit-revenue-source.schema.ts";
import { collectRevenueDeductions } from "./profit-revenue-deductions.ts";
import { eventsBySource, sourceRefs, withinRevenueRange } from "./utils/revenue-source.ts";
import { revenueGroup, timedRevenueEntry, type RevenueFacts } from "./utils/revenue-confirmation.ts";

type PreparedItem = Awaited<ReturnType<typeof findPreparedOrderItems>>[number];
type SourceEvent = Awaited<ReturnType<typeof findSourceEvents>>[number];

function evidencedPreparations(item: PreparedItem, events: SourceEvent[], range: RevenueRange) {
  let prepared = 0;
  const entries: RevenueFacts["entries"] = [];
  for (const event of events) {
    const details = preparationDetails.safeParse(event.details);
    if (!details.success || details.data.unitPrice !== item.unitPrice || event.createdAt < item.createdAt)
      return null;

    const { quantity, unitPrice } = details.data;
    prepared += quantity;
    if (withinRevenueRange(event.createdAt, range))
      entries.push(timedRevenueEntry(`preparation:${event.id}`, quantity * unitPrice, event.createdAt, `OrderItem:${item.id}`));
  }
  return prepared === item.preparedQuantity ? entries : null;
}

async function collectPreparedItems(tx: Transaction, range: RevenueRange): Promise<RevenueFacts> {
  const periodEvents = await findPeriodEvents(tx, "ITEM_PREPARED", range);
  const { ids, malformed } = sourceRefs(periodEvents, "OrderItem");
  const items = await findPreparedOrderItems(tx, range, ids);
  const events = await findSourceEvents(tx, "ITEM_PREPARED", "OrderItem", items.map(({ id }) => id));
  const byItem = eventsBySource(events);
  const existing = new Set(items.map(({ id }) => id));
  let missing = malformed || ids.some((id) => !existing.has(id));
  const entries: RevenueFacts["entries"] = [];
  for (const item of items) {
    const prepared = evidencedPreparations(item, byItem.get(item.id) ?? [], range);
    if (prepared === null) missing = true;
    else entries.push(...prepared);
  }
  return {
    entries,
    issues: missing ? ["Prepared quantities do not reconcile with the dated item preparation evidence."] : [],
  };
}

async function collectCheckInCharges(tx: Transaction, range: RevenueRange): Promise<RevenueFacts> {
  const rows = await findCheckInCharges(tx, range);
  return {
    entries: rows.filter(({ checkIn }) => checkIn.guestCount > 0).map(({ id, amount, checkIn }) =>
      timedRevenueEntry(`surcharge:${id}`, amount, checkIn.createdAt, `EventCheckIn:${checkIn.id}`)),
    issues: rows.some(({ checkIn }) => checkIn.guestCount === 0)
      ? ["A surcharge is linked to a check-in with no guests."] : [],
  };
}

async function collectCheckoutCharges(tx: Transaction, range: RevenueRange): Promise<RevenueFacts> {
  const rows = await findCheckoutCharges(tx, range);
  let missing = false;
  const entries = rows.flatMap(({ id, amount, checkedOutAt, checkedInAt }) => {
    if (amount === null || checkedOutAt === null || checkedOutAt < checkedInAt) {
      missing = true;
      return [];
    }
    return [timedRevenueEntry(`rental:${id}`, amount, checkedOutAt, `RoomRental:${id}`)];
  });
  return { entries, issues: missing ? ["A room checkout lacks a finalized charge or valid checkout time."] : [] };
}

export async function periodRevenueGroups(tx: Transaction, { fromDate, toDate }: ReportPeriod, verifiedEvidence?: VerifiedRefundEvidence) {
  const period = { fromDate, toDate };
  const range = vietnamDateRange(fromDate, toDate);
  const [items, surcharges, rooms, deductions] = await Promise.all([
    collectPreparedItems(tx, range),
    collectCheckInCharges(tx, range),
    collectCheckoutCharges(tx, range),
    collectRevenueDeductions(tx, period, range, verifiedEvidence),
  ]);
  return [
    revenueGroup(period, "A", items),
    revenueGroup(period, "B", surcharges),
    revenueGroup(period, "C", rooms),
    revenueGroup(period, "D", deductions),
  ];
}
