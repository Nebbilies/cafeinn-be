import type { Prisma, PrismaClient } from "../../src/generated/prisma/client.ts";

const HOUR_MS = 3_600_000;

/** One fixed instant so transfer edges share exact check-out and check-in times. */
export const POS_NOON = new Date("2026-12-18T05:00:00.000Z");

export function addHours(from: Date, hours: number): Date {
  return new Date(from.getTime() + hours * HOUR_MS);
}

/** Staff, open shift, one study room, one saleable menu item, and one service area. */
export async function seedOrdersBase(db: PrismaClient) {
  const employee = await db.employee.create({
    data: {
      username: "orders-staff",
      email: "orders-staff@example.test",
      fullName: "Orders staff",
      passwordHash: "not-used-by-this-suite",
      status: "ACTIVE",
    },
  });
  const shift = await db.cashierShift.create({
    data: { employeeId: employee.id, openedAt: addHours(POS_NOON, -1) },
  });
  const room = await seedRoom(db, "P1", "POS room one");
  const menuItem = await db.menuItem.create({
    data: {
      name: "POS coffee",
      unitPrice: 25_000,
      status: "AVAILABLE",
      category: { create: { name: "POS drinks" } },
    },
  });
  const area = await db.serviceArea.create({
    data: { name: "POS stage", kind: "ACOUSTIC", status: "ACTIVE" },
  });
  return { employee, shift, room, menuItem, area };
}

export function seedRoom(db: PrismaClient, code: string, name: string) {
  return db.studyRoom.create({
    data: {
      code,
      name,
      capacity: 2,
      hourlyRate: 50_000,
      minimumDurationMinutes: 60,
      status: "ACTIVE",
    },
  });
}

export function seedRental(
  db: PrismaClient,
  input: {
    roomId: number;
    checkedInAt: Date;
    checkedOutAt?: Date;
    amount?: number;
    roomChargeOrderId?: number;
  },
) {
  return db.roomRental.create({
    data: {
      roomId: input.roomId,
      contactName: "POS guest",
      phone: "0900000000",
      guestCount: 1,
      checkedInAt: input.checkedInAt,
      expectedCheckoutAt: addHours(input.checkedInAt, 1),
      checkedOutAt: input.checkedOutAt ?? null,
      hourlyRate: 50_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
      amount: input.amount ?? null,
      roomChargeOrderId: input.roomChargeOrderId ?? null,
    },
  });
}

/** Dine-in context is unused here, so every fixture order is takeaway or room service. */
export function seedOrder(
  db: PrismaClient,
  input: {
    shiftId: number;
    roomRentalId?: number;
    status?: "OPEN" | "PAID";
    totalAmount?: number;
  },
) {
  const roomRentalId = input.roomRentalId ?? null;
  return db.order.create({
    data: {
      createdInShiftId: input.shiftId,
      serviceType: roomRentalId === null ? "TAKEAWAY" : "STUDY_ROOM",
      roomRentalId,
      status: input.status ?? "OPEN",
      totalAmount: input.totalAmount ?? 0,
    },
  });
}

export function seedOrderItem(
  db: PrismaClient,
  input: {
    orderId: number;
    menuItemId: number;
    quantity: number;
    unitPrice: number;
    cancelledQuantity?: number;
  },
) {
  return db.orderItem.create({
    data: {
      orderId: input.orderId,
      menuItemId: input.menuItemId,
      quantity: input.quantity,
      cancelledQuantity: input.cancelledQuantity ?? 0,
      unitPrice: input.unitPrice,
    },
  });
}

export function linkRentalToOrder(db: PrismaClient, rentalId: number, orderId: number) {
  return db.roomRental.update({
    where: { id: rentalId },
    data: { roomChargeOrderId: orderId },
    select: { id: true },
  });
}

/** An event surcharge needs the full program, attendance, and check-in chain. */
export async function seedEventSurcharge(
  db: PrismaClient,
  input: { areaId: number; orderId: number; amount: number },
) {
  const program = await db.program.create({
    data: {
      areaId: input.areaId,
      name: "POS surcharge event",
      kind: "SPECIAL",
      startsAt: addHours(POS_NOON, -4),
      endsAt: addHours(POS_NOON, 4),
      status: "DRAFT",
      specialEvent: {
        create: {
          capacityLimit: 10,
          surchargePerPerson: input.amount,
          registrationDeadline: addHours(POS_NOON, -4),
          cancellationDeadline: addHours(POS_NOON, -4),
          holdMinutes: 30,
        },
      },
    },
  });
  const attendance = await db.eventAttendance.create({
    data: { specialEventId: program.id, contactName: "POS guest", phone: "0900000000" },
  });
  const checkIn = await db.eventCheckIn.create({
    data: { attendanceId: attendance.id, guestCount: 1 },
  });
  return db.eventSurcharge.create({
    data: {
      checkInId: checkIn.id,
      orderId: input.orderId,
      unitPrice: input.amount,
      amount: input.amount,
    },
  });
}

export function seedCollection(
  db: PrismaClient,
  input: {
    shiftId: number;
    amount: number;
    allocations: Prisma.PaymentAllocationUncheckedCreateWithoutTransactionInput[];
    status?: "SUCCEEDED" | "PENDING";
  },
) {
  return db.paymentTransaction.create({
    data: {
      receivedInShiftId: input.shiftId,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      amount: input.amount,
      status: input.status ?? "SUCCEEDED",
      paymentAllocations: { create: input.allocations },
    },
    include: { paymentAllocations: true },
  });
}
