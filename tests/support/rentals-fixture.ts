import type { PrismaClient } from "../../src/generated/prisma/client.ts";
import { hashPassword } from "../../src/modules/auth/auth-password.ts";
import { seedOrder, seedOrderItem, seedCollection, linkRentalToOrder } from "./orders-fixture.ts";

export { linkRentalToOrder, seedCollection, seedOrder, seedOrderItem };

export const RENTALS_STAFF_PASSWORD = "rentals-test-Pass-123";

/** Grants `sales.manage` to one cashier account and creates one manager account without `sales.manage`. */
export async function seedRentalStaff(db: PrismaClient) {
  const salesPermission = await db.permission.upsert({
    where: { code: "sales.manage" },
    create: { code: "sales.manage" },
    update: {},
  });
  const roomsPermission = await db.permission.upsert({
    where: { code: "rooms.manage" },
    create: { code: "rooms.manage" },
    update: {},
  });
  const salesRole = await db.role.upsert({
    where: { name: "SALES_STAFF" },
    create: {
      name: "SALES_STAFF",
      rolePermissions: { create: { permissionId: salesPermission.id } },
    },
    update: {},
  });
  const nonSalesRole = await db.role.upsert({
    where: { name: "ADMIN" },
    create: {
      name: "ADMIN",
      rolePermissions: { create: { permissionId: roomsPermission.id } },
    },
    update: {},
  });
  const passwordHash = await hashPassword(RENTALS_STAFF_PASSWORD);
  const sales = await db.employee.create({
    data: {
      username: "rental-sales",
      fullName: "Rental Sales",
      email: "rental-sales@example.test",
      passwordHash,
      status: "ACTIVE",
      employeeRoles: { create: { roleId: salesRole.id } },
    },
  });
  const nonSales = await db.employee.create({
    data: {
      username: "rental-non-sales",
      fullName: "Rental Non Sales",
      email: "rental-non-sales@example.test",
      passwordHash,
      status: "ACTIVE",
      employeeRoles: { create: { roleId: nonSalesRole.id } },
    },
  });
  return { sales, nonSales };
}

/** Seeds one study room and one open cashier shift plus a menu item for rental lifecycle tests. */
export async function seedRentalCatalog(db: PrismaClient, employeeId: number) {
  const shift = await db.cashierShift.create({
    data: {
      employeeId,
      openedAt: new Date("2026-12-20T00:00:00.000Z"),
    },
  });
  const category = await db.menuCategory.create({
    data: { name: "Rental Drinks" },
  });
  const menuItem = await db.menuItem.create({
    data: {
      categoryId: category.id,
      name: "Iced Tea",
      unitPrice: 20_000,
      status: "AVAILABLE",
    },
  });
  return { shift, menuItem };
}

export function seedRentalRoom(
  db: PrismaClient,
  input: {
    code: string;
    name?: string;
    capacity?: number;
    hourlyRate?: number;
    minimumDurationMinutes?: number;
    status?: "ACTIVE" | "MAINTENANCE";
  },
) {
  return db.studyRoom.create({
    data: {
      code: input.code,
      name: input.name ?? `Room ${input.code}`,
      capacity: input.capacity ?? 4,
      hourlyRate: input.hourlyRate ?? 80_000,
      minimumDurationMinutes: input.minimumDurationMinutes ?? 60,
      status: input.status ?? "ACTIVE",
    },
  });
}

export function seedRentalRecord(
  db: PrismaClient,
  input: {
    roomId: number;
    roomBookingId?: number | null;
    roomChargeOrderId?: number | null;
    contactName?: string | null;
    phone?: string | null;
    guestCount?: number;
    checkedInAt: Date;
    expectedCheckoutAt: Date;
    checkedOutAt?: Date | null;
    readyConfirmedAt?: Date | null;
    hourlyRate?: number;
    minimumDurationMinutes?: number;
    roundingMinutes?: number;
    amount?: number | null;
  },
) {
  return db.roomRental.create({
    data: {
      roomId: input.roomId,
      roomBookingId: input.roomBookingId ?? null,
      roomChargeOrderId: input.roomChargeOrderId ?? null,
      contactName: input.contactName ?? null,
      phone: input.phone ?? null,
      guestCount: input.guestCount ?? 2,
      checkedInAt: input.checkedInAt,
      expectedCheckoutAt: input.expectedCheckoutAt,
      checkedOutAt: input.checkedOutAt ?? null,
      readyConfirmedAt: input.readyConfirmedAt ?? null,
      hourlyRate: input.hourlyRate ?? 80_000,
      minimumDurationMinutes: input.minimumDurationMinutes ?? 60,
      roundingMinutes: input.roundingMinutes ?? 15,
      amount: input.amount ?? null,
    },
  });
}

export function seedRoomMovedAudit(
  db: PrismaClient,
  input: { fromRentalId: number; toRentalId: number; fromRoomId: number; toRoomId: number; orderId?: number | null },
) {
  return db.auditLog.create({
    data: {
      action: "ROOM_MOVED",
      entityType: "RoomRental",
      entityKey: { id: input.toRentalId },
      details: {
        from_rental_id: input.fromRentalId,
        to_rental_id: input.toRentalId,
        oldRentalId: input.fromRentalId,
        newRentalId: input.toRentalId,
        from_room_id: input.fromRoomId,
        to_room_id: input.toRoomId,
        orderId: input.orderId ?? null,
      },
    },
  });
}
