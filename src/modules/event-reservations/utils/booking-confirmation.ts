import { confirmedMailFailure } from "../../notifications/utils/mail-outcome.ts";
import type { BookingMailer } from "../event-booking-verification.service.ts";
import type { BookingRow } from "../event-reservations.repository.ts";
import { bookingCode, normalizeEmail } from "./booking-identity.ts";

export async function sendConfirmation(row: BookingRow, mailer: BookingMailer) {
  const email = normalizeEmail(row.email);
  if (!email) return "NO_EMAIL";
  const { program, surchargePerPerson } = row.specialEvent;
  const reference = bookingCode(row.id);
  try {
    await mailer({
      to: email,
      subject: `CafeInn · Xác nhận đặt chỗ ${reference}`,
      text: [
        `Mã đặt chỗ: ${reference}`,
        `Sự kiện: ${program.name}`,
        `Bắt đầu: ${vietnamTime.format(program.startsAt)}`,
        `Số khách: ${row.guestCount}`,
        `Phụ thu: ${surchargePerPerson.toLocaleString("vi-VN")} đồng/người, thu tại quán.`,
        `Hạn giữ chỗ: ${vietnamTime.format(row.holdUntil)}`,
        "Tra cứu bằng email đã đặt để xem trạng thái hiện tại.",
      ].join("\n"),
    });
    return "SENT";
  } catch (error) {
    return confirmedMailFailure(error) ? "FAILED" : "UNCERTAIN";
  }
}

const vietnamTime = new Intl.DateTimeFormat("vi-VN", {
  dateStyle: "short", timeStyle: "short", timeZone: "Asia/Ho_Chi_Minh",
});
