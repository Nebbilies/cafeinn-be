import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { transaction } from '../../database/transaction.ts';
import type { RoomBookingStatus } from '../../generated/prisma/enums.ts';
import { ROOM_BOOKING_ENTITY_TYPE } from './bookings.constants.ts';
import { bookingIdFromCode } from './utils/booking-code.ts';
import {
  cancellationDeadline,
  readBookingPolicy,
  type BookingPolicy,
} from './bookings.policy.ts';
import { bookingTransaction } from './bookings.transaction.ts';
import {
  consumeRoomBookingCode,
  verificationError,
} from './bookings.online.service.ts';
import { issueRoomBookingAccess } from './bookings.online.verification.ts';
import {
  cancelCustomerRoomBookingRecord,
  listCustomerRoomBookingRows,
  lockCustomerRoomBookingRow,
} from './bookings.customer.repository.ts';
import {
  customerRoomBookingView,
  type CustomerRoomBookingView,
} from './bookings.customer.presenter.ts';
import type {
  RoomBookingCancellation,
  RoomBookingManagementConfirmation,
} from './bookings.customer.schema.ts';

/** Audit reason recorded on a customer's own cancellation; nothing was prepaid, so no refund. */
export const CUSTOMER_CANCELLATION_REASON = 'CUSTOMER_SELF_CANCELLED';

/** A short-lived bearer token issued once an address proves ownership of its email code. */
export type RoomBookingAccess = {
  accessToken: string;
  expiresAt: string;
};

/** One verified customer's reservations; the email is echoed so the client knows what it proved. */
export type RoomBookingCustomerLookup = {
  email: string;
  bookings: CustomerRoomBookingView[];
};

/** Why a booking cannot be cancelled by its customer, independent of the HTTP response. */
export type CustomerCancellationRefusal =
  | 'CHECKED_IN'
  | 'NO_SHOW'
  | 'DEADLINE_PASSED';

/**
 * Refusal text is part of the contract: a checked-in booking belongs to the rental flow, while a
 * late cancellation has simply missed the deadline. The two never share a message, and the late
 * case never points at check-out.
 */
const CANCELLATION_REFUSAL_MESSAGES: Readonly<
  Record<CustomerCancellationRefusal, string>
> = {
  CHECKED_IN:
    'This booking is already checked in. Use the check-out flow to end the stay.',
  NO_SHOW: 'This booking is no longer held, so it cannot be cancelled.',
  DEADLINE_PASSED:
    'The cancellation deadline has passed, so this booking can no longer be cancelled online.',
};

/**
 * Decides whether a customer may still cancel a booking. A cancelled booking is handled by the
 * caller before this check, so it never reaches here. Checked-in and no-show bookings are owned by
 * their own flows; a held booking may be cancelled strictly before the configured deadline.
 */
export function customerCancellationRefusal(
  booking: { status: RoomBookingStatus; expectedCheckinAt: Date },
  policy: BookingPolicy,
  now: Date,
): CustomerCancellationRefusal | null {
  if (booking.status === 'CHECKED_IN') return 'CHECKED_IN';
  if (booking.status === 'NO_SHOW') return 'NO_SHOW';
  if (booking.status !== 'HELD') return null;
  return cancellationDeadline(
    booking.expectedCheckinAt,
    policy.cancellationDeadlineMinutes,
  ) <= now
    ? 'DEADLINE_PASSED'
    : null;
}

/**
 * Consumes one verified email code and exchanges it for a management token. The code is
 * single-use in the same transaction, so a replay reads as expired and a code presented for a
 * different address is refused without being spent.
 */
export async function confirmRoomBookingManagement(
  input: RoomBookingManagementConfirmation,
): Promise<RoomBookingAccess> {
  const outcome = await bookingTransaction((tx) =>
    consumeRoomBookingCode(tx, input),
  );
  if (outcome !== 'VERIFIED') throw verificationError(outcome);
  return issueRoomBookingAccess(input.email);
}

/**
 * Lists the bookings that carry the verified address. The read uses one RepeatableRead snapshot so
 * the list is consistent, and every row renders its derived booking code without guest contacts.
 */
export async function lookupVerifiedRoomBookings(
  email: string,
): Promise<RoomBookingCustomerLookup> {
  const bookings = await transaction(async (tx) => {
    const policy = await readBookingPolicy(tx);
    const rows = await listCustomerRoomBookingRows(tx, email);
    return rows.map((row) => customerRoomBookingView(row, policy));
  }, 'RepeatableRead');
  return { email, bookings };
}

/**
 * Cancels one `HELD` booking addressed by its derived code or ID. The row is locked first, so a
 * repeated cancellation observes `CANCELLED` and returns the same result without a second audit
 * row or any refund effect. A booking owned by another address reads as missing.
 */
export function cancelVerifiedRoomBooking(
  email: string,
  input: RoomBookingCancellation,
): Promise<CustomerRoomBookingView> {
  return bookingTransaction(async (tx) => {
    const bookingId =
      'bookingId' in input ? input.bookingId : bookingIdFromCode(input.bookingCode);
    if (bookingId === null) throw new ApiError(404, 'BOOKING_NOT_FOUND');

    const booking = await lockCustomerRoomBookingRow(tx, { bookingId, email });
    if (!booking) throw new ApiError(404, 'BOOKING_NOT_FOUND');

    const policy = await readBookingPolicy(tx);
    if (booking.status === 'CANCELLED') {
      return customerRoomBookingView(booking, policy);
    }
    const refusal = customerCancellationRefusal(booking, policy, new Date());
    if (refusal !== null) {
      throw new ApiError(
        409,
        'BOOKING_NOT_CANCELLABLE',
        CANCELLATION_REFUSAL_MESSAGES[refusal],
      );
    }

    const cancelled = await cancelCustomerRoomBookingRecord(tx, booking.id);
    await audit(tx, {
      action: 'BOOKING_CANCELLED',
      entityType: ROOM_BOOKING_ENTITY_TYPE,
      entityKey: { id: booking.id },
      details: {
        before: { status: 'HELD' },
        after: { status: 'CANCELLED' },
        reason: CUSTOMER_CANCELLATION_REASON,
      },
    });
    return customerRoomBookingView(cancelled, policy);
  });
}
