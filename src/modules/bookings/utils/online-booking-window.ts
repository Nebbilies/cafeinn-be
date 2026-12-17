import { ApiError } from '../../../common/api-error.ts';
import { vietnamDate } from '../../../common/utils/time-interval.ts';
import { addVietnamDays } from '../../rooms/rooms.public.ts';

/** The same Vietnam-date window the public availability endpoint advertises. */
export function assertOnlineBookingWindow(start: Date, horizonDays: number, now = new Date()): void {
  const lastBookableDate = addVietnamDays(vietnamDate(now), horizonDays - 1);
  if (start < now || vietnamDate(start) > lastBookableDate) {
    throw new ApiError(400, 'INVALID_INPUT', 'Choose a future time within the booking window.');
  }
}
