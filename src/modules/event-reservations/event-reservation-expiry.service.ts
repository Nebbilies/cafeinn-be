import { audit } from "../../common/audit/audit.ts";
import { transaction } from "../../database/transaction.ts";
import { lockProgramContext } from "../programs/programs.public.ts";
import { RECONCILIATION_EVENT_LIMIT, RECONCILIATION_POLL_MS } from "./constants/event-reservations.constants.ts";
import { arrivedGuestCount, effectiveBookingStatus, holdsPlaces } from "./event-reservations.policy.ts";
import { dueBookings, dueEventIds, updateBookingStatus } from "./event-reservations.repository.ts";
import { bookingTransaction } from "./event-reservations.transaction.ts";

export function reconcileEventBookings(programId: number, clock = () => new Date()) {
  return bookingTransaction(async (tx) => {
    const program = await lockProgramContext(tx, programId);
    const now = clock();
    const concluded = program.status === "PUBLISHED" && program.endsAt <= now;
    const bookings = await dueBookings(tx, programId, now, concluded);
    let changes = 0;
    for (const booking of bookings) {
      const arrived = arrivedGuestCount(booking);
      const status = effectiveBookingStatus(booking, program, now, arrived);
      if (status === booking.status || (status !== "HOLD_EXPIRED" && status !== "NO_SHOW" && status !== "ARRIVED")) continue;

      await updateBookingStatus(tx, booking.id, status); // NOSONAR -- status and audit share one transaction.
      changes += 1;
      const released = holdsPlaces(booking.status) ? Math.max(0, booking.guestCount - arrived) : 0;
      const action = released > 0 ? "BOOKING_HOLD_RELEASED" : "RECORD_UPDATED";
      await audit(tx, { // NOSONAR
        action, entityType: "EventBooking", entityKey: { id: booking.id },
        details: {
          programId, beforeStatus: booking.status, status,
          admittedGuestCount: arrived, releasedGuestCount: released,
        },
      });
    }
    return changes;
  });
}

export function startEventReservationExpiry(onFailure: () => void) {
  let batch: Promise<void> | undefined;
  let afterId = 0;

  async function reconcileBatch() {
    const events = await transaction((tx) => dueEventIds(tx, new Date(), afterId));
    for (const { programId } of events) {
      try {
        await reconcileEventBookings(programId); // NOSONAR -- events share area locks.
      } catch {
        onFailure();
      }
    }
    afterId = events.length === RECONCILIATION_EVENT_LIMIT ? events.at(-1)!.programId : 0;
  }

  function poll() {
    batch ??= reconcileBatch().catch(onFailure).finally(() => { batch = undefined; });
  }
  const timer = setInterval(poll, RECONCILIATION_POLL_MS);
  timer.unref();
  poll();
  return async () => {
    clearInterval(timer);
    await batch;
  };
}
