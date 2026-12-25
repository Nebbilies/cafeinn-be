import type { DemoData } from "./data-types.ts";
import type { DemoCalendar, DemoMode } from "./demo-calendar.ts";
import { addDemoRoomUsage } from "./demo-rooms.ts";
import { DEMO_ORDER_COUNT } from "./demo-seed.constants.ts";

type OrderTiming = ReturnType<typeof orderTiming>;
type DemoOrder = DemoData["order"][number];

export function addDemoOrders(
  data: DemoData,
  calendar: DemoCalendar,
  programDays: number[],
  mode: DemoMode,
) {
  for (let id = 1; id <= DEMO_ORDER_COUNT; id++) {
    const timing = orderTiming(id, programDays, calendar);
    const order = appendDemoOrder(data, calendar, timing, mode);
    data.auditLog.push({
      id: BigInt(data.auditLog.length + 1),
      employeeId: orderEmployee(timing),
      action: "ORDER_CREATED",
      entityType: "Order",
      entityKey: { id: order.id },
      details: { serviceType: order.serviceType },
      createdAt: timing.time,
    });
  }
}

function orderDay(id: number, open: boolean, programDays: number[]) {
  if (open) return 0;
  if (id <= 20) return programDays[Math.floor((id - 1) / 5)];
  return -29 + ((id - 1) % 29);
}

function orderTiming(id: number, programDays: number[], { at }: DemoCalendar) {
  const room = id >= 101 && id <= 130;
  const open = (id >= 86 && id <= 95) || (id >= 126 && id <= 130);
  const cancelled = id >= 96 && id <= 100;
  const day = orderDay(id, open, programDays);
  const ordinaryHour = id === 131 ? 14 : 10;
  const hour = id <= 20 ? 19 : ordinaryHour;
  const time = at(day, hour, id === 131 ? 50 : 0);
  const historicalShift = (day + 29) * 2 + (hour >= 15 ? 2 : 1);
  const shiftId = open ? 59 : historicalShift;
  return { id, room, open, cancelled, day, hour, time, shiftId };
}

function orderEmployee({ open, hour }: OrderTiming) {
  if (open) return 9;
  return hour >= 15 ? 5 : 4;
}

function makeOrder(
  timing: OrderTiming,
  roomRentalId: number | null,
  { meta }: DemoCalendar,
): DemoOrder {
  const { id, room, open, cancelled, shiftId, time } = timing;
  const takeaway = id > 130;
  const table = open ? id - 85 : ((id - 1) % 23) + 1;
  const tableService = takeaway ? "TAKEAWAY" : "DINE_IN";
  const closedStatus = cancelled ? "CANCELLED" : "PAID";
  return {
    id,
    createdInShiftId: shiftId,
    serviceType: room ? "STUDY_ROOM" : tableService,
    diningTableId: room || takeaway ? null : table,
    roomRentalId,
    status: open ? "OPEN" : closedStatus,
    totalAmount: 0,
    ...meta(time),
  };
}

function appendDemoOrder(
  data: DemoData,
  calendar: DemoCalendar,
  timing: OrderTiming,
  mode: DemoMode,
) {
  const { id, room } = timing;
  const rentalId = room ? addDemoRoomUsage(data, calendar, timing) : null;
  const order = makeOrder(timing, rentalId, calendar);
  addDemoOrderItems(data, calendar, timing, mode);
  const itemAmount = data.orderItem
    .filter((item) => item.orderId === id)
    .reduce(
      (sum, item) =>
        sum + (item.quantity - item.cancelledQuantity) * item.unitPrice,
      0,
    );
  const fees = data.eventSurcharge.filter((fee) => fee.orderId === id);
  const rentals = data.roomRental.filter(
    (rental) => rental.roomChargeOrderId === id,
  );
  order.totalAmount =
    itemAmount +
    fees.reduce((sum, fee) => sum + fee.amount, 0) +
    rentals.reduce((sum, rental) => sum + (rental.amount ?? 0), 0);
  data.order.push(order);
  if (order.status === "PAID") {
    addDemoCollection(data, calendar, timing, order, {
      itemAmount,
      fees,
      rentals,
    });
  }
  return order;
}

function addDemoOrderItems(
  data: DemoData,
  calendar: DemoCalendar,
  timing: OrderTiming,
  mode: DemoMode,
) {
  const { id } = timing;
  const onlyFee = id <= 8 || (id >= 101 && id <= 110);
  if (onlyFee) return;
  for (let line = 0; line < 2 + (id % 3); line++) {
    addDemoOrderItem(data, calendar, timing, mode, line);
  }
}

function addDemoOrderItem(
  data: DemoData,
  { at, meta }: DemoCalendar,
  { id, open, cancelled, day, hour, time }: OrderTiming,
  mode: DemoMode,
  line: number,
) {
  const menuItemId = ((id + line) % 28) + 1;
  const quantity = 1 + ((id + line) % 3);
  const partialCancellation = id % 12 === 0 && line === 0 ? 1 : 0;
  const cancelledQuantity = cancelled ? quantity : partialCancellation;
  const itemId = data.orderItem.length + 1;
  const unitPrice = data.menuItem[menuItemId - 1].unitPrice;
  data.orderItem.push({
    id: itemId,
    orderId: id,
    menuItemId,
    quantity,
    preparedQuantity: open ? 0 : quantity - cancelledQuantity,
    cancelledQuantity,
    unitPrice,
    notes: line === 0 && id % 5 === 0 ? "Less sugar, no ice" : null,
    ...meta(time),
  });
  if (mode === "current" && !open && quantity > cancelledQuantity) {
    data.auditLog.push({
      id: BigInt(data.auditLog.length + 1),
      employeeId: hour >= 15 ? 5 : 4,
      action: "ITEM_PREPARED",
      entityType: "OrderItem",
      entityKey: { id: itemId },
      details: { quantity: quantity - cancelledQuantity, unitPrice },
      createdAt: at(day, hour, id === 131 ? 55 : 10),
    });
  }
  if (cancelledQuantity) {
    data.itemCancellationRequest.push({
      id: data.itemCancellationRequest.length + 1,
      orderItemId: itemId,
      employeeId: null,
      quantity: cancelledQuantity,
      reason: "Customer changed their order before preparation",
      requestKey: null,
      requestFingerprint: null,
      createdAt: time,
    });
  }
}

function demoPaidAt(
  { id, day, room, hour }: OrderTiming,
  { at }: DemoCalendar,
) {
  if (id === 131) return at(day, 15, 20);
  if (room) return at(day, hour + (id === 111 ? 3 : 2), 0);
  return at(day, hour, 30);
}

type OrderCharges = {
  itemAmount: number;
  fees: DemoData["eventSurcharge"];
  rentals: DemoData["roomRental"];
};

function addDemoCollection(
  data: DemoData,
  calendar: DemoCalendar,
  timing: OrderTiming,
  order: DemoOrder,
  { itemAmount, fees, rentals }: OrderCharges,
) {
  const { id, shiftId } = timing;
  const { meta } = calendar;
  const transactionId = data.paymentTransaction.length + 1;
  const cash = id % 2 === 0;
  const paidAt = demoPaidAt(timing, calendar);
  data.paymentTransaction.push({
    id: transactionId,
    receivedInShiftId: id === 131 ? shiftId + 1 : shiftId,
    kind: "COLLECTION",
    method: cash ? "CASH" : "BANK_TRANSFER",
    amount: order.totalAmount,
    status: "SUCCEEDED",
    cashTendered: cash ? Math.ceil(order.totalAmount / 100000) * 100000 : null,
    transferContent: cash ? null : `CAFEINN ORDER ${id}`,
    bankReference: cash ? null : `DEMO-BANK-${id}`,
    requestKey: null,
    requestFingerprint: null,
    targetOrderId: null,
    expiresAt: null,
    qrPayload: null,
    webhookPayloadHash: null,
    reconciliationNote: null,
    ...meta(paidAt),
  });
  const allocate = (
    amount: number,
    orderId: number | null,
    eventSurchargeId: number | null,
    roomRentalId: number | null,
  ) =>
    data.paymentAllocation.push({
      id: data.paymentAllocation.length + 1,
      transactionId,
      amount,
      orderId,
      eventSurchargeId,
      roomRentalId,
      createdAt: paidAt,
    });
  if (itemAmount) allocate(itemAmount, id, null, null);
  fees.forEach((fee) => allocate(fee.amount, null, fee.id, null));
  rentals.forEach((rental) => allocate(rental.amount!, null, null, rental.id));
  data.receipt.push({
    id: data.receipt.length + 1,
    transactionId,
    snapshot: null,
    originalDeliveryState: "NOT_DELIVERED",
    originalDeliveryClaimId: null,
    createdAt: paidAt,
  });
  order.updatedAt = paidAt;
}
