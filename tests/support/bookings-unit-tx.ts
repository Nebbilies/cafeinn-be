import type { Transaction } from '../../src/database/transaction.ts';
import type { RoomBookingStatus } from '../../src/generated/prisma/enums.ts';
import type { RoomBookingChannel } from '../../src/modules/bookings/bookings.constants.ts';
import type { RoomContext } from '../../src/modules/rooms/rooms.public.ts';

export type FakeBookingRow = {
  id: number;
  roomId: number;
  contactName: string;
  phone: string;
  email: string | null;
  channel: RoomBookingChannel;
  guestCount: number;
  expectedCheckinAt: Date;
  expectedCheckoutAt: Date;
  status: RoomBookingStatus;
  createdAt: Date;
};

export type FakeAuditRow = {
  employeeId?: number | null;
  action: string;
  entityType: string;
  entityKey: unknown;
  details: unknown;
};

type DateFilter = { lt?: Date; lte?: Date; gt?: Date };
type IdOrIn = number | { in: readonly number[] };
type BookingWhere = {
  id?: IdOrIn;
  roomId?: IdOrIn;
  status?: RoomBookingStatus | { in: readonly RoomBookingStatus[] };
  expectedCheckinAt?: DateFilter;
  expectedCheckoutAt?: DateFilter;
  AND?: readonly BookingWhere[];
  OR?: readonly BookingWhere[];
};

function matchesIdFilter(value: number, filter: IdOrIn | undefined): boolean {
  if (filter === undefined) return true;
  if (typeof filter === 'number') return value === filter;
  return new Set(filter.in).has(value);
}

function matchesDateFilter(value: Date, filter: DateFilter | undefined): boolean {
  if (filter === undefined) return true;
  if (filter.lt !== undefined && !(value < filter.lt)) return false;
  if (filter.lte !== undefined && !(value <= filter.lte)) return false;
  if (filter.gt !== undefined && !(value > filter.gt)) return false;
  return true;
}

function matchesBookingWhere(row: FakeBookingRow, where: BookingWhere): boolean {
  if (!matchesIdFilter(row.id, where.id)) return false;
  if (!matchesIdFilter(row.roomId, where.roomId)) return false;
  if (where.status !== undefined) {
    const matched =
      typeof where.status === 'string'
        ? row.status === where.status
        : new Set(where.status.in).has(row.status);
    if (!matched) return false;
  }
  if (!matchesDateFilter(row.expectedCheckinAt, where.expectedCheckinAt)) return false;
  if (!matchesDateFilter(row.expectedCheckoutAt, where.expectedCheckoutAt)) return false;
  if (where.AND && !where.AND.every((clause) => matchesBookingWhere(row, clause))) {
    return false;
  }
  if (where.OR && !where.OR.some((clause) => matchesBookingWhere(row, clause))) {
    return false;
  }
  return true;
}

export type FakeBookingStoreOptions = {
  rooms?: readonly RoomContext[];
  bookings?: readonly FakeBookingRow[];
  settings?: Record<string, string>;
  onRoomLock?: () => void;
  onBookingLock?: () => void;
};

/**
 * Creates an in-memory `Transaction` double covering booking creation, hold release, and
 * policy reads so unit tests can exercise lock-ordering and hold-finalization logic offline.
 */
export function createFakeBookingStore(options: FakeBookingStoreOptions = {}) {
  const rooms = new Map((options.rooms ?? []).map((room) => [room.id, { ...room }]));
  const bookings: FakeBookingRow[] = (options.bookings ?? []).map((row) => ({ ...row }));
  const settings = new Map(Object.entries(options.settings ?? {}));
  const audits: FakeAuditRow[] = [];
  let nextBookingId = bookings.reduce((max, row) => Math.max(max, row.id), 0) + 1;

  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('GET_LOCK')) return [{ acquired: 1 }];
      if (sql.includes('RELEASE_LOCK')) return [{ released: 1 }];
      if (sql.includes('FROM study_rooms')) {
        options.onRoomLock?.();
        return [];
      }
      if (sql.includes('SELECT id, phone, email FROM room_bookings')) {
        const [end, start, cutoff] = values as [Date, Date, Date];
        return bookings
          .filter(
            (row) =>
              row.expectedCheckinAt < end &&
              row.expectedCheckoutAt > start &&
              (row.status === 'CHECKED_IN' ||
                (row.status === 'HELD' && row.expectedCheckinAt > cutoff)),
          )
          .sort((left, right) => left.id - right.id)
          .map(({ id, phone, email }) => ({ id, phone, email }));
      }
      if (sql.includes('FROM room_bookings')) {
        options.onBookingLock?.();
        return [];
      }
      return [];
    },
    studyRoom: {
      findUnique: async ({ where }: { where: { id: number } }) =>
        rooms.get(where.id) ?? null,
    },
    systemSetting: {
      findMany: async ({ where }: { where: { key: { in: readonly string[] } } }) =>
        where.key.in.flatMap((key) => {
          const value = settings.get(key);
          return value === undefined ? [] : [{ key, value }];
        }),
    },
    roomBooking: {
      findMany: async ({ where }: { where: BookingWhere }) =>
        bookings
          .filter((row) => matchesBookingWhere(row, where))
          .sort((left, right) => left.id - right.id)
          .map((row) => ({ ...row })),
      update: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: Partial<FakeBookingRow>;
      }) => {
        const target = bookings.find((row) => row.id === where.id);
        if (!target) throw new Error(`Missing fake booking ${where.id}`);
        Object.assign(target, data);
        return { ...target };
      },
      create: async ({ data }: { data: Omit<FakeBookingRow, 'id' | 'createdAt'> }) => {
        const created: FakeBookingRow = {
          id: nextBookingId,
          createdAt: new Date(),
          ...data,
        };
        nextBookingId += 1;
        bookings.push(created);
        return { ...created };
      },
    },
    roomRental: {
      findMany: async () => [],
    },
    auditLog: {
      create: async ({ data }: { data: FakeAuditRow }) => {
        audits.push(data);
        return data;
      },
    },
  } as unknown as Transaction;

  return { tx, bookings, settings, audits };
}
