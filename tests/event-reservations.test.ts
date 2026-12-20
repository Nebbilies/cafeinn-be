import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import type { Transaction } from "../src/database/transaction.ts";
import { Prisma } from "../src/generated/prisma/client.ts";
import { isMysqlLockConflict } from "../src/database/mysql-lock-conflict.ts";
import { normalizePhone } from "../src/common/utils/phone.ts";
import { ROOM_BOOKING_HASH_PREFIX } from "../src/modules/bookings/bookings.online.constants.ts";
import { lockLatestChallenge } from "../src/modules/event-reservations/event-booking-verification.repository.ts";
import { bookingCode, bookingCodeInput } from "../src/modules/event-reservations/event-reservations.public.ts";
import { cancellationBlock } from "../src/modules/event-reservations/event-reservations.policy.ts";
import { guestLookup } from "../src/modules/event-reservations/event-reservations.schema.ts";
import { expectForeignOriginRejected, expectInvalidBodies, expectStaffSessionRequired, openApiStaffOnlyOperations } from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

type StoredChallenge = {
  id: number;
  recipientEmail: string;
  codeHash: string;
  createdAt: Date;
};

/**
 * In-memory stand-in for the single `verification_codes` lock statement under test. It applies
 * the email filter and honors a room-domain exclusion only when the statement carries it, so a
 * missing or inverted clause surfaces as a wrong returned challenge.
 */
function verificationTx(rows: readonly StoredChallenge[]) {
  const statements: { sql: string; values: unknown[] }[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      statements.push({ sql, values });
      const [email] = values as [string];
      let latest: StoredChallenge | undefined;
      for (const row of rows) {
        if (row.recipientEmail !== email) continue;
        if (sql.includes("NOT LIKE") && row.codeHash.startsWith(ROOM_BOOKING_HASH_PREFIX)) continue;
        if (latest === undefined || row.id > latest.id) latest = row;
      }
      return latest ? [{ id: latest.id }] : [];
    },
    verificationCode: {
      findUnique: async ({ where }: { where: { id: number } }) =>
        rows.find((row) => row.id === where.id) ?? null,
    },
  } as unknown as Transaction;
  return { tx, statements };
}

test("MySQL lock retries recognize the driver adapter error and reject unrelated failures", () => {
  const prismaError = (code: string, meta?: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError("MySQL test error", { code, clientVersion: "test", meta });
  const rawError = (originalCode: string) => prismaError("P2010", {
    driverAdapterError: { cause: { originalCode } },
  });

  assert.equal(isMysqlLockConflict(rawError("1205")), true);
  assert.equal(isMysqlLockConflict(rawError("1213")), true);
  assert.equal(isMysqlLockConflict(rawError("3572")), true);
  assert.equal(isMysqlLockConflict(prismaError("P2034")), true);
  assert.equal(isMysqlLockConflict(rawError("1064")), false);
  assert.equal(isMysqlLockConflict(prismaError("P2010")), false);
});

test("event booking references and phone normalization follow the agreed formats", () => {
  assert.equal(bookingCode(123), "SK-000123");
  assert.equal(bookingCode(1234567), "SK-1234567");
  for (const rejected of ["SK-000000", "SK-01", "sk-000123", "SK-0123456", "SK-2147483648"]) {
    assert.equal(bookingCodeInput.safeParse(rejected).success, false, rejected);
  }
  assert.equal(normalizePhone("(+84) 90.123-4567"), "84901234567");
  assert.equal(normalizePhone("0901234567"), "84901234567");
  assert.equal(normalizePhone("0084 901-234-567"), "84901234567");
  assert.equal(normalizePhone("+84 (0) 90 123 4567"), "84901234567");
  assert.equal(normalizePhone("0084 (0) 90 123 4567"), "84901234567");
  assert.equal(normalizePhone("840901234567"), "84901234567");
  const canonical = normalizePhone("+84 00090 123 4567");
  assert.equal(canonical, "84901234567");
  assert.equal(normalizePhone(canonical), canonical);
  assert.equal(normalizePhone("0084 00090 123 4567"), canonical);
  assert.equal(normalizePhone("+44 (0) 123456789"), null);
  assert.equal(normalizePhone(null), null);
  assert.equal(guestLookup.safeParse({ page: 2147483647, pageSize: 50 }).success, false);
});

test("guest cancellation closes exactly at the cutoff while staff can still cancel a hold with no arrivals", () => {
  const cutoff = new Date("2030-04-06T12:00:00Z");
  assert.equal(cancellationBlock("HELD", false, cutoff, new Date(cutoff.getTime() - 1), false), null);
  assert.equal(cancellationBlock("HELD", false, cutoff, cutoff, false), "BOOKING_CANCELLATION_CLOSED");
  assert.equal(cancellationBlock("HELD", false, cutoff, cutoff, true), null);
  assert.equal(cancellationBlock("HELD", true, cutoff, cutoff, true), "BOOKING_ALREADY_CHECKED_IN");
  assert.equal(cancellationBlock("HOLD_EXPIRED", false, cutoff, cutoff, true), "BOOKING_HOLD_UNAVAILABLE");
});

test("event booking challenges keep room booking challenges out of the cooldown anchor", async () => {
  const email = "guest@example.test";
  const issuedAt = new Date("2030-05-01T10:00:00.000Z");
  const roomChallenge: StoredChallenge = {
    id: 22,
    recipientEmail: email,
    codeHash: ROOM_BOOKING_HASH_PREFIX + "b".repeat(64),
    createdAt: issuedAt,
  };
  const eventChallenge: StoredChallenge = {
    id: 21,
    recipientEmail: email,
    codeHash: "a".repeat(64),
    createdAt: issuedAt,
  };

  const roomOnly = verificationTx([roomChallenge]);
  assert.equal(
    await lockLatestChallenge(roomOnly.tx, email),
    null,
    "a room challenge must not reach the event cooldown guard",
  );
  assert.match(roomOnly.statements[0].sql, /code_hash NOT LIKE \?/);
  assert.deepEqual(roomOnly.statements[0].values, [
    email,
    ROOM_BOOKING_HASH_PREFIX + "%",
  ]);

  const eventThenRoom = verificationTx([eventChallenge, roomChallenge]);
  assert.equal(
    (await lockLatestChallenge(eventThenRoom.tx, email))?.id,
    eventChallenge.id,
    "a newer room challenge must not hide the event cooldown anchor",
  );

  const eventOnly = verificationTx([eventChallenge]);
  assert.equal(
    (await lockLatestChallenge(eventOnly.tx, email))?.id,
    eventChallenge.id,
    "event-to-event cooldown still applies",
  );
});

test("event booking routes enforce origin, guest access, strict input, staff session and OpenAPI", async (context) => {
  const guestOrigin = "https://booking.example.test";
  const base = await serve(createApp({ eventBookingOrigin: guestOrigin }), context);
  const staff = "/api/v1/programs/12/bookings";
  const publicRoot = "/api/v1/public/event-bookings";
  const guestCreate = "/api/v1/public/programs/12/bookings";
  const staffCases = ["", "/lookup", "/cancel", "/resend"].map((suffix) => ["POST", staff + suffix] as const);
  await expectStaffSessionRequired(base, staffCases, "Sign in as staff to manage event bookings.");
  const bookingCode = "SK-000001";
  const staffBodies = [
    { contactName: "Guest", phone: "0901234567", guestCount: 1, termsToken: "a".repeat(64), guestConfirmed: true },
    { search: { by: "CODE", value: bookingCode } },
    { bookingCode, reason: "Customer request" },
    { bookingCode },
  ];
  await Promise.all(staffCases.map(([, path], index) => {
    const body = staffBodies[index];
    return expectInvalidBodies(base, "POST", path, [body, { ...body, expectedSessionId: "invalid" }],
      "cafeinn_session=" + "a".repeat(64));
  }));
  await expectForeignOriginRejected(base, [
    ...staffCases, ["POST", guestCreate], ["POST", publicRoot + "/verification/request"],
    ["POST", publicRoot + "/lookup"], ["POST", publicRoot + "/cancel"], ["POST", publicRoot + "/resend"],
  ]);
  await expectInvalidBodies(base, "POST", publicRoot + "/verification/request", [
    { action: "MANAGE", email: "invalid" }, { action: "MANAGE", email: "guest@example.test", programId: 12 },
    { action: "CREATE", email: "guest@example.test" },
  ]);
  await expectInvalidBodies(base, "POST", guestCreate, [{}, { code: "000000", guestCount: 1 }]);
  const response = await fetch(base + publicRoot + "/lookup", { method: "POST", headers: { Origin: guestOrigin } });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("access-control-allow-origin"), guestOrigin);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal((await response.json()).error.code, "BOOKING_ACCESS_REQUIRED");
  assert.equal((await fetch(base + "/api/v1/public/programs/0/booking-terms")).status, 400);

  const docs = await (await fetch(base + "/api-docs.json")).json();
  const staffOperation = openApiStaffOnlyOperations(docs, "/api/v1/programs/{programId}/bookings", ["post"]).post;
  for (const suffix of ["", "/lookup", "/cancel", "/resend"]) {
    const operation = docs.paths["/api/v1/programs/{programId}/bookings" + suffix].post;
    const input = operation.requestBody.content["application/json"].schema;
    assert.ok(input.required.includes("expectedSessionId"), suffix);
    assert.equal(input.properties.expectedSessionId.format, "uuid", suffix);
    assert.match(operation.responses["409"].description, /STAFF_SESSION_CHANGED/, suffix);
  }
  const guestOperation = docs.paths[publicRoot + "/cancel"].post;
  const onlineReceipt = docs.paths["/api/v1/public/programs/{programId}/bookings"].post
    .responses["201"].content["application/json"].schema;
  assert.ok(onlineReceipt.required.includes("accessToken"));
  assert.ok(onlineReceipt.required.includes("expiresAt"));
  assert.deepEqual(onlineReceipt.properties.deliveryStatus.enum, ["SENT", "FAILED", "UNCERTAIN", "NO_EMAIL"]);
  for (const path of [publicRoot + "/lookup", "/api/v1/programs/{programId}/bookings/lookup"]) {
    const item = docs.paths[path].post.responses["200"].content["application/json"].schema.properties.items.items;
    assert.ok(item.required.includes("deliveryStatus"));
    assert.ok(item.properties.deliveryStatus.nullable);
    assert.ok(item.required.includes("cancelledByEvent"));
    assert.equal(item.properties.cancelledByEvent.type, "boolean");
  }
  assert.deepEqual(guestOperation.security, [{ eventBookingBearer: [] }]);
  assert.ok(staffOperation.responses["201"].content["application/json"].schema);
  assert.ok(staffOperation.responses["409"].content["application/json"].schema);
  assert.deepEqual(docs.paths["/api/v1/public/programs/{programId}/booking-terms"].get.security, []);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
