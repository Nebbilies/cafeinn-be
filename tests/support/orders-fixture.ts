import type { Prisma, PrismaClient } from "../../src/generated/prisma/client.ts";
import type { OrderServiceType } from "../../src/generated/prisma/enums.ts";
import { hashPassword } from "../../src/modules/auth/auth-password.ts";

const HOUR_MS = 3_600_000;

/** Password of both order-read staff accounts created by `seedOrderStaff`. */
export const ORDERS_STAFF_PASSWORD = "orders-read-Pass-123";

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
      passwordHash: "not-used-by-this-suite", // NOSONAR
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

/** A vacant table in an existing service area, ready for dine-in order reads. */
export function seedDiningTable(
  db: PrismaClient,
  input: { areaId: number; code: string; seats?: number },
) {
  return db.diningTable.create({
    data: {
      areaId: input.areaId,
      code: input.code,
      seats: input.seats ?? 2,
      status: "ACTIVE",
      occupancy: "VACANT",
    },
  });
}

function createStaffAccount(
  db: PrismaClient,
  username: string,
  roleId: number,
  passwordHash: string,
) {
  return db.employee.create({
    data: {
      username,
      fullName: `Orders ${username}`,
      email: `${username}@example.test`,
      passwordHash,
      status: "ACTIVE",
      employeeRoles: { create: { roleId } },
    },
  });
}

/**
 * The grants and accounts the HTTP read suite signs in with: one cashier holding
 * `sales.manage` and one floor account holding none of it. The orders schema is
 * migrated empty, so the suite creates the grants it needs.
 */
export async function seedOrderStaff(db: PrismaClient) {
  const salesManage = await db.permission.create({
    data: { code: "sales.manage" },
  });
  const salesRole = await db.role.create({
    data: {
      name: "SALES_STAFF",
      rolePermissions: { create: { permissionId: salesManage.id } },
    },
  });
  const floorRole = await db.role.create({ data: { name: "EVENT_STAFF" } });
  const passwordHash = await hashPassword(ORDERS_STAFF_PASSWORD);
  const cashier = await createStaffAccount(
    db,
    "orders-cashier",
    salesRole.id,
    passwordHash,
  );
  const cashier2 = await createStaffAccount(
    db,
    "orders-cashier-2",
    salesRole.id,
    passwordHash,
  );
  const floor = await createStaffAccount(
    db,
    "orders-floor",
    floorRole.id,
    passwordHash,
  );
  return { cashier, cashier2, floor };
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

function orderServiceType(
  diningTableId: number | null,
  roomRentalId: number | null,
): OrderServiceType {
  if (diningTableId !== null) return "DINE_IN";
  if (roomRentalId !== null) return "STUDY_ROOM";
  return "TAKEAWAY";
}

/** An order in the requested service context: a table, a rental, or takeaway. */
export function seedOrder(
  db: PrismaClient,
  input: {
    shiftId: number;
    roomRentalId?: number;
    diningTableId?: number;
    status?: "OPEN" | "PAID" | "CANCELLED";
    totalAmount?: number;
  },
) {
  const roomRentalId = input.roomRentalId ?? null;
  const diningTableId = input.diningTableId ?? null;
  return db.order.create({
    data: {
      createdInShiftId: input.shiftId,
      serviceType: orderServiceType(diningTableId, roomRentalId),
      diningTableId,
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
    preparedQuantity?: number;
    cancelledQuantity?: number;
    notes?: string;
  },
) {
  return db.orderItem.create({
    data: {
      orderId: input.orderId,
      menuItemId: input.menuItemId,
      quantity: input.quantity,
      preparedQuantity: input.preparedQuantity ?? 0,
      cancelledQuantity: input.cancelledQuantity ?? 0,
      unitPrice: input.unitPrice,
      notes: input.notes ?? null,
    },
  });
}

/**
 * An OPEN order with one menu line, the shared arrangement of line-edit tests.
 * The order total follows the line's face value, so a fixture never starts in a
 * state the recalculation would contradict.
 */
export async function seedOrderLine(
  db: PrismaClient,
  input: {
    shiftId: number;
    menuItemId: number;
    quantity: number;
    unitPrice: number;
    status?: "OPEN" | "PAID" | "CANCELLED";
    preparedQuantity?: number;
    cancelledQuantity?: number;
    notes?: string;
  },
) {
  const order = await seedOrder(db, {
    shiftId: input.shiftId,
    status: input.status,
    totalAmount:
      (input.quantity - (input.cancelledQuantity ?? 0)) * input.unitPrice,
  });
  const line = await seedOrderItem(db, {
    orderId: order.id,
    menuItemId: input.menuItemId,
    quantity: input.quantity,
    unitPrice: input.unitPrice,
    preparedQuantity: input.preparedQuantity,
    cancelledQuantity: input.cancelledQuantity,
    notes: input.notes,
  });
  return { order, line };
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

export function seedCashCollection(
  db: PrismaClient,
  input: {
    shiftId: number;
    orderId: number;
    amount: number;
    cashTendered?: number;
    allocations: Prisma.PaymentAllocationUncheckedCreateWithoutTransactionInput[];
  },
) {
  return db.paymentTransaction.create({
    data: {
      receivedInShiftId: input.shiftId,
      kind: "COLLECTION",
      method: "CASH",
      amount: input.amount,
      cashTendered: input.cashTendered ?? input.amount,
      status: "SUCCEEDED",
      targetOrderId: input.orderId,
      paymentAllocations: { create: input.allocations },
    },
    include: { paymentAllocations: true },
  });
}

export function seedRefundRequest(
  db: PrismaClient,
  input: {
    allocationId: number;
    amount: number;
    status: "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "COMPLETED" | "FAILED";
    reason?: string;
    requestedById?: number;
    reviewerId?: number;
  },
) {
  const decided =
    input.status === "APPROVED" ||
    input.status === "REJECTED" ||
    input.status === "COMPLETED";
  const reviewerId = decided && input.reviewerId !== undefined ? input.reviewerId : null;
  return db.refundRequest.create({
    data: {
      allocationId: input.allocationId,
      amount: input.amount,
      reason: input.reason ?? "Test refund request",
      status: input.status,
      requestedById: input.requestedById ?? null,
      reviewerId,
      approvalBasis: decided ? "Verified by supervisor" : null,
      approvedAt: decided ? POS_NOON : null,
    },
  });
}

/** Seed a two-room rental transfer chain linked by a `ROOM_MOVED` audit entry. */
export async function seedTransferChain(
  db: PrismaClient,
  input: {
    fromRoomId: number;
    toRoomId: number;
    checkedInAt: Date;
    transferredAt: Date;
    fromAmount?: number;
  },
) {
  const from = await seedRental(db, {
    roomId: input.fromRoomId,
    checkedInAt: input.checkedInAt,
    checkedOutAt: input.transferredAt,
    amount: input.fromAmount ?? 50_000,
  });
  const to = await seedRental(db, {
    roomId: input.toRoomId,
    checkedInAt: input.transferredAt,
  });
  await db.auditLog.create({
    data: {
      action: "ROOM_MOVED",
      entityType: "RoomRental",
      entityKey: { id: to.id },
      details: { oldRentalId: from.id, newRentalId: to.id },
    },
  });
  return { from, to };
}

/** Temporarily close one shift for the duration of `run`, then reopen it in `finally`. */
export async function withClosedShift(
  db: PrismaClient,
  shiftId: number,
  run: () => Promise<void>,
) {
  await db.cashierShift.update({
    where: { id: shiftId },
    data: { closedAt: new Date() },
  });
  try {
    await run();
  } finally {
    await db.cashierShift.update({
      where: { id: shiftId },
      data: { closedAt: null },
    });
  }
}

/** Password of the refund-duty accounts created by `seedRefundStaff`. */
export const REFUND_STAFF_PASSWORD = "refund-duty-Pass-123";

/**
 * The grants the refund and charge-adjustment suites sign in with: one cashier
 * holding `sales.manage` and `refunds.request`, and one duty manager holding
 * `refunds.approve`. Pass `{ reuseOrderStaff: true }` when `seedOrderStaff`
 * already created `sales.manage` and the `SALES_STAFF` role.
 */
export async function seedRefundStaff(
  db: PrismaClient,
  options: { reuseOrderStaff?: boolean } = {},
) {
  const refundRequest = await db.permission.create({
    data: { code: "refunds.request" },
  });
  const refundApprove = await db.permission.create({
    data: { code: "refunds.approve" },
  });
  let salesRoleId: number;
  if (options.reuseOrderStaff) {
    const salesRole = await db.role.findUniqueOrThrow({
      where: { name: "SALES_STAFF" },
    });
    await db.rolePermission.create({
      data: { roleId: salesRole.id, permissionId: refundRequest.id },
    });
    salesRoleId = salesRole.id;
  } else {
    const salesManage = await db.permission.create({
      data: { code: "sales.manage" },
    });
    const salesRole = await db.role.create({
      data: {
        name: "SALES_STAFF",
        rolePermissions: {
          create: [
            { permissionId: salesManage.id },
            { permissionId: refundRequest.id },
          ],
        },
      },
    });
    salesRoleId = salesRole.id;
  }
  const managerRole = await db.role.create({
    data: {
      name: "ADMIN",
      rolePermissions: { create: [{ permissionId: refundApprove.id }] },
    },
  });
  const passwordHash = await hashPassword(REFUND_STAFF_PASSWORD);
  const cashier = await createStaffAccount(
    db,
    "refund-cashier",
    salesRoleId,
    passwordHash,
  );
  const manager = await createStaffAccount(
    db,
    "refund-manager",
    managerRole.id,
    passwordHash,
  );
  return { cashier, manager };
}
