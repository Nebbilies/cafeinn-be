import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createConnection } from "mariadb";
import { createApp } from "../src/app.ts";
import { formatOrderCode } from "../src/common/utils/order-code.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  INTERNAL_RECEIPT_DISCLAIMER,
  INTERNAL_RECEIPT_LABEL,
} from "../src/modules/payments/payments.constants.ts";
import { createInMemoryDisplaySessionStore } from "../src/modules/payments/payments.display.store.ts";
import type { DisplaySessionServiceDeps } from "../src/modules/payments/payments.display.types.ts";
import type { ReceiptServiceDeps } from "../src/modules/payments/payments.receipt.types.ts";
import {
  cashCollectionOutput,
  displayProjectionDto,
  displaySessionOutput,
  displaySessionStateDto,
  qrIntentOutput,
  receiptDeliveryOutput,
  receiptOutput,
  type DisplaySessionOutputDto,
  type ReceiptDto,
} from "../src/modules/payments/payments.schema.ts";
import { login, requestJson } from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import {
  postSignedWebhook,
  TEST_WEBHOOK_SECRET,
} from "./support/payment-webhook-fixture.ts";
import {
  addHours,
  linkRentalToOrder,
  ORDERS_STAFF_PASSWORD,
  POS_NOON,
  seedEventSurcharge,
  seedOrder,
  seedOrderItem,
  seedOrderStaff,
  seedOrdersBase,
  seedRental,
  seedRoom,
} from "./support/orders-fixture.ts";
import { paymentsTestDatabaseUrl } from "./support/payments-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const testDatabaseUrl = paymentsTestDatabaseUrl(
  process.env.PAYMENTS_TEST_DATABASE_URL,
);
process.env.DATABASE_URL = testDatabaseUrl;

const db = getPrisma();
const PAYMENT_CONFIG = {
  vietQrBankBin: "970422",
  vietQrAccountNumber: "0123456789",
  qrTtlSeconds: 600,
  webhookSecret: TEST_WEBHOOK_SECRET,
  webhookMaxDriftSeconds: 300,
};
const DISPLAY_START = new Date();
const DISPLAY_TTL_SECONDS = 900;
const DISPLAY_EXPIRES_AT = new Date(
  DISPLAY_START.getTime() + DISPLAY_TTL_SECONDS * 1000,
);
const RECEIPT_DELIVERY_TIME = new Date("2026-12-18T07:00:00.000Z");

let displayNow = DISPLAY_START;
const displayDeps: DisplaySessionServiceDeps = {
  store: createInMemoryDisplaySessionStore(),
  now: () => displayNow,
  ttlSeconds: DISPLAY_TTL_SECONDS,
};

const deliveryCalls = {
  mailerFails: false,
  printerFails: false,
  printedReceipts: 0,
  deliveredRecipients: [] as string[],
  deliveredSubjects: [] as string[],
};
const receiptDeps: ReceiptServiceDeps = {
  now: () => RECEIPT_DELIVERY_TIME,
  mailer: (message) => {
    if (deliveryCalls.mailerFails) {
      return Promise.reject(new Error("mail relay unavailable"));
    }
    deliveryCalls.deliveredRecipients.push(message.to);
    deliveryCalls.deliveredSubjects.push(message.subject);
    return Promise.resolve();
  },
  printer: () => {
    deliveryCalls.printedReceipts += 1;
    if (deliveryCalls.printerFails) {
      return Promise.reject(new Error("printer offline"));
    }
    return Promise.resolve();
  },
};

type AppResponse = Awaited<ReturnType<typeof requestJson>>;
type OrdersBase = Awaited<ReturnType<typeof seedOrdersBase>>;
type CashAllocation = {
  orderId?: number;
  eventSurchargeId?: number;
  roomRentalId?: number;
  amount: number;
};

type BillInput = {
  roomCode: string;
  itemQuantity: number;
  itemUnitPrice: number;
  cancelledQuantity?: number;
  surchargeAmount?: number;
  roomChargeAmount?: number;
};

type Bill = {
  shiftId: number;
  order: { id: number };
  item: { id: number };
  surcharge: { id: number } | null;
  rental: { id: number } | null;
  itemsAmount: number;
  surchargeAmount: number;
  roomChargeAmount: number;
  totalAmount: number;
};

function assertApiError(response: AppResponse, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal(response.body.error.code, code);
}

async function seedRentalCharge(roomCode: string, amount: number) {
  const room = await seedRoom(db, roomCode, `Bill room ${roomCode}`);
  return seedRental(db, {
    roomId: room.id,
    checkedInAt: addHours(POS_NOON, -2),
    checkedOutAt: POS_NOON,
    amount,
  });
}

/** One order carrying item, event surcharge, and room charge lines plus their amounts. */
async function seedBill(fixture: OrdersBase, input: BillInput): Promise<Bill> {
  const cancelledQuantity = input.cancelledQuantity ?? 0;
  const itemsAmount =
    (input.itemQuantity - cancelledQuantity) * input.itemUnitPrice;
  const surchargeAmount = input.surchargeAmount ?? 0;
  const roomChargeAmount = input.roomChargeAmount ?? 0;
  const totalAmount = itemsAmount + surchargeAmount + roomChargeAmount;
  const rental =
    roomChargeAmount > 0
      ? await seedRentalCharge(input.roomCode, roomChargeAmount)
      : null;
  const order = await seedOrder(db, {
    shiftId: fixture.shift.id,
    roomRentalId: rental?.id,
    totalAmount,
  });
  if (rental !== null) await linkRentalToOrder(db, rental.id, order.id);
  const item = await seedOrderItem(db, {
    orderId: order.id,
    menuItemId: fixture.menuItem.id,
    quantity: input.itemQuantity,
    cancelledQuantity,
    unitPrice: input.itemUnitPrice,
  });
  const surcharge =
    surchargeAmount > 0
      ? await seedEventSurcharge(db, {
          areaId: fixture.area.id,
          orderId: order.id,
          amount: surchargeAmount,
        })
      : null;
  return {
    shiftId: fixture.shift.id,
    order,
    item,
    surcharge,
    rental,
    itemsAmount,
    surchargeAmount,
    roomChargeAmount,
    totalAmount,
  };
}

function billAllocations(bill: Bill): CashAllocation[] {
  const allocations: CashAllocation[] = [
    { orderId: bill.order.id, amount: bill.itemsAmount },
  ];
  if (bill.surcharge !== null) {
    allocations.push({
      eventSurchargeId: bill.surcharge.id,
      amount: bill.surchargeAmount,
    });
  }
  if (bill.rental !== null) {
    allocations.push({
      roomRentalId: bill.rental.id,
      amount: bill.roomChargeAmount,
    });
  }
  return allocations;
}

function seedBankTransferCollection(
  bill: Bill,
  input: {
    requestKey: string;
    bankReference?: string;
    transferContent?: string;
  },
) {
  return db.paymentTransaction.create({
    data: {
      receivedInShiftId: bill.shiftId,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      amount: bill.totalAmount,
      status: "SUCCEEDED",
      requestKey: input.requestKey,
      targetOrderId: bill.order.id,
      bankReference: input.bankReference ?? null,
      transferContent: input.transferContent ?? null,
      paymentAllocations: { create: billAllocations(bill) },
    },
  });
}

function issueReceiptRequest(
  base: string,
  cookie: string,
  transactionId: number,
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/payments/${transactionId}/receipt`,
    cookie,
  );
}

function readReceiptRequest(
  base: string,
  cookie: string,
  transactionId: number,
) {
  return requestJson(
    base,
    "GET",
    `/api/v1/payments/${transactionId}/receipt`,
    cookie,
  );
}

function reprintReceiptRequest(
  base: string,
  cookie: string,
  transactionId: number,
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/payments/${transactionId}/receipt/reprint`,
    cookie,
  );
}

type ReceiptDeliveryBody =
  | { channel: "PRINT"; copyKind?: "ORIGINAL" | "COPY" }
  | {
      channel: "EMAIL";
      recipient: string;
      copyKind?: "ORIGINAL" | "COPY";
    };

function deliverReceiptRequest(
  base: string,
  cookie: string,
  transactionId: number,
  body: ReceiptDeliveryBody,
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/payments/${transactionId}/receipt/deliver`,
    cookie,
    body,
  );
}

function createDisplayRequest(
  base: string,
  cookie: string,
  body: { orderId: number; method: "CASH" | "BANK_TRANSFER" },
) {
  return requestJson(
    base,
    "POST",
    "/api/v1/payments/display-sessions",
    cookie,
    body,
  );
}

function patchDisplayRequest(
  base: string,
  cookie: string,
  sessionId: string,
  body: {
    orderId?: number;
    method?: "CASH" | "BANK_TRANSFER";
  },
) {
  return requestJson(
    base,
    "PATCH",
    `/api/v1/payments/display-sessions/${sessionId}`,
    cookie,
    body,
  );
}

function rotateDisplayRequest(
  base: string,
  cookie: string,
  sessionId: string,
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/payments/display-sessions/${sessionId}/rotate`,
    cookie,
  );
}

function closeDisplayRequest(
  base: string,
  cookie: string,
  sessionId: string,
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/payments/display-sessions/${sessionId}/close`,
    cookie,
  );
}

function readGuestDisplayRequest(base: string, token: string) {
  return requestJson(base, "GET", `/api/v1/public/display/${token}`);
}

function receiptAuditCountFor(
  receiptId: number,
  actions: readonly ("RECEIPT_ISSUED" | "RECEIPT_REPRINTED" | "RECORD_UPDATED")[],
) {
  return db.auditLog.count({
    where: {
      action: { in: [...actions] },
      entityType: "Receipt",
      entityKey: { path: "$.id", equals: receiptId },
    },
  });
}

function receiptAuditCount(receiptId: number) {
  return receiptAuditCountFor(receiptId, [
    "RECEIPT_ISSUED",
    "RECEIPT_REPRINTED",
  ]);
}

function receiptReprintAuditCount(receiptId: number) {
  return receiptAuditCountFor(receiptId, ["RECEIPT_REPRINTED"]);
}

function receiptOriginalDeliveryAuditCount(receiptId: number) {
  return receiptAuditCountFor(receiptId, ["RECORD_UPDATED"]);
}

function receiptRowCount(transactionId: number) {
  return db.receipt.count({ where: { transactionId } });
}

const deliveryFailures: Record<
  "EMAIL" | "PRINT",
  (failing: boolean) => void
> = {
  EMAIL: (failing) => {
    deliveryCalls.mailerFails = failing;
  },
  PRINT: (failing) => {
    deliveryCalls.printerFails = failing;
  },
};

/** Run one delivery against an armed side effect and prove the 502 stays retryable. */
async function expectDeliveryFailure(input: {
  base: string;
  cookie: string;
  transactionId: number;
  body: ReceiptDeliveryBody;
}) {
  const channel = input.body.channel;
  deliveryFailures[channel](true);
  try {
    const response = await deliverReceiptRequest(
      input.base,
      input.cookie,
      input.transactionId,
      input.body,
    );
    assertApiError(response, 502, "RECEIPT_DELIVERY_FAILED");
  } finally {
    deliveryFailures[channel](false);
  }
}

function expectedTransactionCode(transactionId: number) {
  return `TX${String(transactionId).padStart(6, "0")}`;
}

test("customer display sessions and receipts persist against a disposable MariaDB schema", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(
    createApp({
      paymentConfig: PAYMENT_CONFIG,
      displayDeps,
      receiptDeps,
    }),
    context,
  );
  const fixture = await seedOrdersBase(db);
  const staff = await seedOrderStaff(db);
  const cashierSession = await login(
    base,
    staff.cashier.username,
    ORDERS_STAFF_PASSWORD,
  );
  const floorSession = await login(
    base,
    staff.floor.username,
    ORDERS_STAFF_PASSWORD,
  );

  const orderA = await seedBill(fixture, {
    roomCode: "A1",
    itemQuantity: 3,
    itemUnitPrice: 25_000,
    cancelledQuantity: 1,
    surchargeAmount: 20_000,
    roomChargeAmount: 80_000,
  });
  const orderB = await seedBill(fixture, {
    roomCode: "B1",
    itemQuantity: 2,
    itemUnitPrice: 30_000,
  });
  assert.equal(orderA.totalAmount, 150_000);
  assert.equal(orderB.totalAmount, 60_000);

  let sessionOne: DisplaySessionOutputDto | undefined;
  let rotatedSession: DisplaySessionOutputDto | undefined;
  let cashReceipt: ReceiptDto | undefined;

  await context.test(
    "staff without sales.manage cannot open a display session or write an audit row",
    async () => {
      const create = await createDisplayRequest(
        base,
        floorSession.cookie,
        { orderId: orderA.order.id, method: "CASH" },
      );
      assertApiError(create, 403, "FORBIDDEN");
      assert.equal(
        await db.auditLog.count({
          where: { action: "RECORD_CREATED", entityType: "DisplaySession" },
        }),
        0,
      );
    },
  );

  await context.test(
    "opening a display session audits the session without its raw token and returns the live projection",
    async () => {
      const response = await createDisplayRequest(base, cashierSession.cookie, {
        orderId: orderA.order.id,
        method: "BANK_TRANSFER",
      });
      assert.equal(response.status, 201);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      sessionOne = displaySessionOutput.parse(response.body);
      assert.equal(sessionOne.orderId, orderA.order.id);
      assert.equal(sessionOne.method, "BANK_TRANSFER");
      assert.equal(sessionOne.status, "ACTIVE");
      assert.equal(sessionOne.createdByEmployeeId, staff.cashier.id);
      assert.equal(sessionOne.closedAt, null);
      assert.equal(sessionOne.createdAt, DISPLAY_START.toISOString());
      assert.equal(sessionOne.expiresAt, DISPLAY_EXPIRES_AT.toISOString());
      assert.match(sessionOne.token, /^[0-9a-f]{64}$/);

      const projection = sessionOne.projection;
      assert.equal(projection.orderId, orderA.order.id);
      assert.equal(projection.orderCode, formatOrderCode(orderA.order.id));
      assert.equal(projection.serviceType, "STUDY_ROOM");
      assert.equal(projection.currency, "VND");
      assert.equal(projection.paymentStatus, "WAITING_PAYMENT");
      assert.equal(projection.qr, null);
      assert.deepEqual(
        projection.items.map((line) => ({
          orderItemId: line.orderItemId,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
        })),
        [
          {
            orderItemId: orderA.item.id,
            quantity: 2,
            unitPrice: 25_000,
            lineTotal: 50_000,
          },
        ],
      );
      assert.deepEqual(
        projection.surcharges.map((line) => ({
          eventSurchargeId: line.eventSurchargeId,
          amount: line.amount,
        })),
        [{ eventSurchargeId: orderA.surcharge?.id, amount: 20_000 }],
      );
      assert.equal(projection.roomCharges.length, 1);
      assert.equal(projection.roomCharges[0].roomRentalId, orderA.rental?.id);
      assert.equal(projection.roomCharges[0].roomCode, "A1");
      assert.equal(projection.roomCharges[0].amount, 80_000);
      assert.equal(projection.itemsAmount, 50_000);
      assert.equal(projection.surchargeAmount, 20_000);
      assert.equal(projection.roomChargeAmount, 80_000);
      assert.equal(projection.totalAmount, 150_000);
      assert.equal(projection.collectedAmount, 0);
      assert.equal(projection.remainingAmount, 150_000);
      assert.equal(projection.updatedAt, DISPLAY_START.toISOString());

      const auditRow = await db.auditLog.findFirstOrThrow({
        where: {
          action: "RECORD_CREATED",
          entityType: "DisplaySession",
          entityKey: { path: "$.id", equals: sessionOne.sessionId },
        },
      });
      assert.equal(auditRow.employeeId, staff.cashier.id);
      assert.deepEqual(auditRow.entityKey, { id: sessionOne.sessionId });
      assert.deepEqual(auditRow.details, {
        orderId: orderA.order.id,
        method: "BANK_TRANSFER",
        expiresAt: sessionOne.expiresAt,
      });
      const auditText = JSON.stringify({
        entityKey: auditRow.entityKey,
        details: auditRow.details,
      });
      assert.equal(auditText.includes(sessionOne.token), false);
    },
  );

  await context.test(
    "the paired guest screen reads the bill privately with no guest contact PII",
    async () => {
      assert.ok(sessionOne);
      const response = await readGuestDisplayRequest(base, sessionOne.token);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const projection = displayProjectionDto.parse(response.body);
      assert.equal(projection.orderId, orderA.order.id);
      assert.equal(projection.totalAmount, 150_000);
      assert.equal(projection.paymentStatus, "WAITING_PAYMENT");
      const serialized = JSON.stringify(response.body);
      const forbiddenKeys = [
        "contactName",
        "phone",
        "email",
        "employeeId",
        "sessionId",
        "token",
        "POS guest",
        "0900000000",
      ];
      for (const forbiddenKey of forbiddenKeys) {
        assert.equal(
          serialized.includes(forbiddenKey),
          false,
          `guest projection leaked ${forbiddenKey}`,
        );
      }
    },
  );

  await context.test(
    "a pending bank transfer intent populates the guest QR and reports AWAITING_TRANSFER",
    async () => {
      assert.ok(sessionOne);
      const created = await requestJson(
        base,
        "POST",
        `/api/v1/orders/${orderA.order.id}/payments/qr-intents`,
        cashierSession.cookie,
        { requestKey: "display-qr-order-a" },
      );
      assert.equal(created.status, 201);
      const intent = qrIntentOutput.parse(created.body);
      assert.equal(intent.amount, orderA.totalAmount);

      const response = await readGuestDisplayRequest(base, sessionOne.token);
      assert.equal(response.status, 200);
      const projection = displayProjectionDto.parse(response.body);
      assert.equal(projection.paymentStatus, "AWAITING_TRANSFER");
      assert.deepEqual(projection.qr, {
        transactionId: intent.transactionId,
        amount: intent.amount,
        transferContent: intent.transferContent,
        qrPayload: intent.qrPayload,
        expiresAt: intent.expiresAt,
      });
    },
  );

  await context.test(
    "a transfer awaiting reconciliation hides its QR on both customer display projections",
    async () => {
      const bill = await seedBill(fixture, {
        roomCode: "DR1",
        itemQuantity: 2,
        itemUnitPrice: 30_000,
      });
      const sessionResponse = await createDisplayRequest(
        base,
        cashierSession.cookie,
        { orderId: bill.order.id, method: "BANK_TRANSFER" },
      );
      assert.equal(sessionResponse.status, 201);
      const session = displaySessionOutput.parse(sessionResponse.body);
      const created = await requestJson(
        base,
        "POST",
        `/api/v1/orders/${bill.order.id}/payments/qr-intents`,
        cashierSession.cookie,
        { requestKey: "display-qr-reconciliation" },
      );
      assert.equal(created.status, 201);
      const intent = qrIntentOutput.parse(created.body);
      const waiting = await readGuestDisplayRequest(base, session.token);
      assert.equal(waiting.status, 200);
      assert.equal(displayProjectionDto.parse(waiting.body).qr?.amount, 60_000);

      const webhook = await postSignedWebhook(base, {
        id: 9_061_002,
        referenceCode: "FT_DISPLAY_RECONCILIATION",
        transferType: "in",
        transferAmount: 59_000,
        code: null,
        content: intent.transferContent,
      });
      assert.equal(webhook.status, 200);
      const guest = await readGuestDisplayRequest(base, session.token);
      const staff = await patchDisplayRequest(
        base,
        cashierSession.cookie,
        session.sessionId,
        { method: "BANK_TRANSFER" },
      );
      assert.equal(guest.status, 200);
      assert.equal(staff.status, 200);
      for (const projection of [
        displayProjectionDto.parse(guest.body),
        displaySessionOutput.parse(staff.body).projection,
      ]) {
        assert.equal(projection.paymentStatus, "RECONCILIATION_REQUIRED");
        assert.equal(projection.qr, null);
      }
    },
  );

  await context.test(
    "switching the method to cash clears the guest QR, keeps the prior QR hidden on return, and shows a new intent",
    async () => {
      assert.ok(sessionOne);
      const originalIntent = await db.paymentTransaction.findFirstOrThrow({
        where: {
          targetOrderId: orderA.order.id,
          requestKey: "display-qr-order-a",
        },
      });
      displayNow = new Date(
        Math.max(Date.now(), originalIntent.createdAt.getTime() + 1),
      );

      const cashSwitch = await patchDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
        { method: "CASH" },
      );
      assert.equal(cashSwitch.status, 200);
      const cashSession = displaySessionOutput.parse(cashSwitch.body);
      assert.equal(cashSession.method, "CASH");
      assert.equal(cashSession.projection.method, "CASH");
      assert.equal(cashSession.projection.qr, null);
      assert.equal(cashSession.projection.paymentStatus, "WAITING_PAYMENT");

      const guestCash = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, sessionOne.token)).body,
      );
      assert.equal(guestCash.method, "CASH");
      assert.equal(guestCash.qr, null);

      const bankSwitch = await patchDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
        { method: "BANK_TRANSFER" },
      );
      assert.equal(bankSwitch.status, 200);
      const bankSession = displaySessionOutput.parse(bankSwitch.body);
      assert.equal(bankSession.projection.qr, null);
      assert.equal(bankSession.projection.paymentStatus, "WAITING_PAYMENT");

      const guestBank = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, sessionOne.token)).body,
      );
      assert.equal(guestBank.method, "BANK_TRANSFER");
      assert.equal(guestBank.qr, null);
      assert.equal(guestBank.paymentStatus, "WAITING_PAYMENT");

      const created = await requestJson(
        base,
        "POST",
        `/api/v1/orders/${orderA.order.id}/payments/qr-intents`,
        cashierSession.cookie,
        { requestKey: "display-qr-order-a-2" },
      );
      assert.equal(created.status, 201);
      const newIntent = qrIntentOutput.parse(created.body);
      const refreshed = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, sessionOne.token)).body,
      );
      assert.equal(refreshed.paymentStatus, "AWAITING_TRANSFER");
      assert.equal(refreshed.qr?.transactionId, newIntent.transactionId);
      assert.equal(refreshed.qr?.amount, orderA.totalAmount);
    },
  );

  await context.test(
    "changing the displayed order swaps the bill and clears the previous order QR",
    async () => {
      assert.ok(sessionOne);
      const switched = await patchDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
        { orderId: orderB.order.id },
      );
      assert.equal(switched.status, 200);
      const switchedSession = displaySessionOutput.parse(switched.body);
      assert.equal(switchedSession.orderId, orderB.order.id);
      assert.equal(switchedSession.projection.orderId, orderB.order.id);
      assert.equal(switchedSession.projection.totalAmount, 60_000);
      assert.equal(switchedSession.projection.qr, null);

      const guestSwitched = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, sessionOne.token)).body,
      );
      assert.equal(guestSwitched.orderId, orderB.order.id);
      assert.equal(guestSwitched.qr, null);

      const missingOrder = await patchDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
        { orderId: 999_999 },
      );
      assertApiError(missingOrder, 404, "ORDER_NOT_FOUND");
      const unchanged = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, sessionOne.token)).body,
      );
      assert.equal(unchanged.orderId, orderB.order.id);
    },
  );

  await context.test(
    "a ledger confirmation of the displayed order flips the guest screen to PAID and clears the QR",
    async () => {
      assert.ok(sessionOne);
      const created = await requestJson(
        base,
        "POST",
        `/api/v1/orders/${orderB.order.id}/payments/qr-intents`,
        cashierSession.cookie,
        { requestKey: "display-qr-order-b" },
      );
      assert.equal(created.status, 201);
      const intent = qrIntentOutput.parse(created.body);

      const awaiting = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, sessionOne.token)).body,
      );
      assert.equal(awaiting.paymentStatus, "AWAITING_TRANSFER");
      assert.equal(awaiting.qr?.transactionId, intent.transactionId);
      assert.equal(awaiting.qr?.amount, 60_000);

      const webhook = await postSignedWebhook(base, {
        id: 9_061_001,
        referenceCode: "FT_DISPLAY_ORDER_B",
        transferType: "in",
        transferAmount: intent.amount,
        code: null,
        content: intent.transferContent,
      });
      assert.equal(webhook.status, 200);
      const storedIntent = await db.paymentTransaction.findUniqueOrThrow({
        where: { id: intent.transactionId },
      });
      assert.equal(storedIntent.status, "SUCCEEDED");

      const paid = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, sessionOne.token)).body,
      );
      assert.equal(paid.paymentStatus, "PAID");
      assert.equal(paid.qr, null);
      assert.equal(paid.collectedAmount, 60_000);
      assert.equal(paid.remainingAmount, 0);
    },
  );

  await context.test(
    "taking partial cash after QR intent creation clears the projection QR and reports PARTIALLY_PAID",
    async () => {
      const orderC = await seedBill(fixture, {
        roomCode: "C1",
        itemQuantity: 2,
        itemUnitPrice: 40_000,
      });
      const sessionResponse = await createDisplayRequest(
        base,
        cashierSession.cookie,
        { orderId: orderC.order.id, method: "BANK_TRANSFER" },
      );
      assert.equal(sessionResponse.status, 201);
      const session = displaySessionOutput.parse(sessionResponse.body);
      assert.equal(session.projection.paymentStatus, "WAITING_PAYMENT");
      assert.equal(session.projection.qr, null);

      const intentResponse = await requestJson(
        base,
        "POST",
        `/api/v1/orders/${orderC.order.id}/payments/qr-intents`,
        cashierSession.cookie,
        { requestKey: "display-qr-order-c" },
      );
      assert.equal(intentResponse.status, 201);
      const intent = qrIntentOutput.parse(intentResponse.body);
      const awaiting = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, session.token)).body,
      );
      assert.equal(awaiting.paymentStatus, "AWAITING_TRANSFER");
      assert.equal(awaiting.qr?.transactionId, intent.transactionId);

      const partialCash = await requestJson(
        base,
        "POST",
        `/api/v1/orders/${orderC.order.id}/payments/cash`,
        cashierSession.cookie,
        {
          requestKey: "display-partial-cash-0001",
          amount: 30_000,
          cashTendered: 30_000,
          allocations: [{ orderId: orderC.order.id, amount: 30_000 }],
        },
      );
      assert.equal(partialCash.status, 201);

      const partial = displayProjectionDto.parse(
        (await readGuestDisplayRequest(base, session.token)).body,
      );
      assert.equal(partial.paymentStatus, "PARTIALLY_PAID");
      assert.equal(partial.qr, null);
      assert.equal(partial.collectedAmount, 30_000);
      assert.equal(partial.remainingAmount, 50_000);
    },
  );

  await context.test(
    "rotating the token invalidates the previous guest token immediately",
    async () => {
      assert.ok(sessionOne);
      const expectedExpiresAt = new Date(
        displayNow.getTime() + DISPLAY_TTL_SECONDS * 1000,
      ).toISOString();
      const rotated = await rotateDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
      );
      assert.equal(rotated.status, 200);
      rotatedSession = displaySessionOutput.parse(rotated.body);
      assert.notEqual(rotatedSession.token, sessionOne.token);
      assert.equal(rotatedSession.expiresAt, expectedExpiresAt);

      const staleToken = await readGuestDisplayRequest(base, sessionOne.token);
      assertApiError(staleToken, 404, "DISPLAY_SESSION_NOT_FOUND");
      const freshToken = await readGuestDisplayRequest(base, rotatedSession.token);
      assert.equal(freshToken.status, 200);
      assert.equal(
        displayProjectionDto.parse(freshToken.body).paymentStatus,
        "PAID",
      );
    },
  );

  await context.test(
    "closing the session keeps its record and returns 410 to the paired guest screen",
    async () => {
      assert.ok(sessionOne);
      assert.ok(rotatedSession);
      const closed = await closeDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
      );
      assert.equal(closed.status, 200);
      const state = displaySessionStateDto.parse(closed.body);
      assert.equal(state.status, "CLOSED");
      assert.equal(state.closedAt, displayNow.toISOString());
      assert.equal(state.token, rotatedSession.token);

      const guestRead = await readGuestDisplayRequest(base, state.token);
      assertApiError(guestRead, 410, "DISPLAY_SESSION_CLOSED");
      const reclose = await closeDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
      );
      assertApiError(reclose, 410, "DISPLAY_SESSION_CLOSED");
      const update = await patchDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
        { method: "CASH" },
      );
      assertApiError(update, 410, "DISPLAY_SESSION_CLOSED");
      const rotate = await rotateDisplayRequest(
        base,
        cashierSession.cookie,
        sessionOne.sessionId,
      );
      assertApiError(rotate, 410, "DISPLAY_SESSION_CLOSED");
    },
  );

  await context.test(
    "an expired session returns 410 DISPLAY_SESSION_EXPIRED from the injected clock",
    async () => {
      const expectedExpiresAt = new Date(
        displayNow.getTime() + DISPLAY_TTL_SECONDS * 1000,
      ).toISOString();
      const created = await createDisplayRequest(base, cashierSession.cookie, {
        orderId: orderA.order.id,
        method: "CASH",
      });
      assert.equal(created.status, 201);
      const expiring = displaySessionOutput.parse(created.body);
      assert.equal(expiring.expiresAt, expectedExpiresAt);

      displayNow = new Date(
        displayNow.getTime() + (DISPLAY_TTL_SECONDS + 1) * 1000,
      );
      const guestRead = await readGuestDisplayRequest(base, expiring.token);
      assertApiError(guestRead, 410, "DISPLAY_SESSION_EXPIRED");
      const rotate = await rotateDisplayRequest(
        base,
        cashierSession.cookie,
        expiring.sessionId,
      );
      assertApiError(rotate, 410, "DISPLAY_SESSION_EXPIRED");
      const close = await closeDisplayRequest(
        base,
        cashierSession.cookie,
        expiring.sessionId,
      );
      assertApiError(close, 410, "DISPLAY_SESSION_EXPIRED");
    },
  );

  await context.test(
    "receipt endpoints reject staff without sales.manage and unconfirmed transactions",
    async () => {
      const bill = await seedBill(fixture, {
        roomCode: "R1",
        itemQuantity: 1,
        itemUnitPrice: 45_000,
      });
      const settled = await seedBankTransferCollection(bill, {
        requestKey: "receipt-plain-0001",
      });

      assertApiError(
        await issueReceiptRequest(base, floorSession.cookie, settled.id),
        403,
        "FORBIDDEN",
      );

      const pending = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 10_000,
          status: "PENDING",
        },
      });
      const pendingIssue = await issueReceiptRequest(
        base,
        cashierSession.cookie,
        pending.id,
      );
      assertApiError(pendingIssue, 409, "TRANSACTION_NOT_CONFIRMED");
      const refund = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "REFUND",
          method: "CASH",
          amount: 10_000,
          status: "SUCCEEDED",
        },
      });
      const refundIssue = await issueReceiptRequest(
        base,
        cashierSession.cookie,
        refund.id,
      );
      assertApiError(refundIssue, 409, "TRANSACTION_NOT_CONFIRMED");
      const missingIssue = await issueReceiptRequest(
        base,
        cashierSession.cookie,
        999_999,
      );
      assertApiError(missingIssue, 404, "PAYMENT_TRANSACTION_NOT_FOUND");

      assertApiError(
        await readReceiptRequest(base, cashierSession.cookie, settled.id),
        404,
        "RECEIPT_NOT_FOUND",
      );
      assertApiError(
        await reprintReceiptRequest(base, cashierSession.cookie, settled.id),
        404,
        "RECEIPT_NOT_FOUND",
      );
      assertApiError(
        await deliverReceiptRequest(
          base,
          cashierSession.cookie,
          settled.id,
          { channel: "EMAIL", recipient: "guest@example.com" },
        ),
        404,
        "RECEIPT_NOT_FOUND",
      );
      assert.equal(await receiptRowCount(settled.id), 0);
      assert.equal(deliveryCalls.deliveredRecipients.length, 0);
    },
  );

  await context.test(
    "issuing a receipt for a settled cash collection groups items, surcharges, and room charges with reconciling totals",
    async () => {
      const bill = await seedBill(fixture, {
        roomCode: "R2",
        itemQuantity: 3,
        itemUnitPrice: 40_000,
        cancelledQuantity: 1,
        surchargeAmount: 50_000,
        roomChargeAmount: 80_000,
      });
      const cash = await requestJson(
        base,
        "POST",
        `/api/v1/orders/${bill.order.id}/payments/cash`,
        cashierSession.cookie,
        {
          requestKey: "receipt-cash-0001",
          amount: bill.totalAmount,
          cashTendered: 250_000,
          allocations: billAllocations(bill),
        },
      );
      assert.equal(cash.status, 201);
      const collection = cashCollectionOutput.parse(cash.body);
      assert.equal(collection.change, 40_000);
      const issued = await issueReceiptRequest(
        base,
        cashierSession.cookie,
        collection.transactionId,
      );
      assert.equal(issued.status, 201);
      cashReceipt = receiptOutput.parse(issued.body);

      const receipt = cashReceipt;
      assert.equal(receipt.transactionId, collection.transactionId);
      assert.equal(
        receipt.transactionCode,
        expectedTransactionCode(collection.transactionId),
      );
      assert.equal(receipt.copyKind, "ORIGINAL");
      assert.equal(receipt.isCopy, false);
      assert.equal(receipt.documentLabel, INTERNAL_RECEIPT_LABEL);
      assert.equal(receipt.isLegalInvoice, false);
      assert.equal(receipt.disclaimer, INTERNAL_RECEIPT_DISCLAIMER);
      assert.equal(receipt.currency, "VND");

      assert.equal(receipt.groups.items.length, 1);
      const itemGroup = receipt.groups.items[0];
      assert.equal(itemGroup.orderId, bill.order.id);
      assert.equal(itemGroup.orderCode, formatOrderCode(bill.order.id));
      assert.equal(itemGroup.allocatedAmount, 80_000);
      assert.deepEqual(itemGroup.lines, [
        {
          orderItemId: bill.item.id,
          menuItemName: fixture.menuItem.name,
          quantity: 2,
          unitPrice: 40_000,
          lineTotal: 80_000,
        },
      ]);
      assert.equal(receipt.groups.surcharges.length, 1);
      const surchargeLine = receipt.groups.surcharges[0];
      assert.equal(surchargeLine.eventSurchargeId, bill.surcharge?.id);
      assert.equal(surchargeLine.orderId, bill.order.id);
      assert.equal(surchargeLine.amount, 50_000);
      assert.equal(surchargeLine.allocatedAmount, 50_000);
      assert.equal(receipt.groups.roomCharges.length, 1);
      const roomLine = receipt.groups.roomCharges[0];
      assert.equal(roomLine.roomRentalId, bill.rental?.id);
      assert.equal(roomLine.orderId, bill.order.id);
      assert.equal(roomLine.roomCode, "R2");
      assert.equal(roomLine.roomName, "Bill room R2");
      assert.equal(roomLine.checkedInAt, addHours(POS_NOON, -2).toISOString());
      assert.equal(roomLine.checkedOutAt, POS_NOON.toISOString());
      assert.equal(roomLine.amount, 80_000);
      assert.equal(roomLine.allocatedAmount, 80_000);
      assert.deepEqual(receipt.groups.discounts, []);

      const stored = await db.paymentTransaction.findUniqueOrThrow({
        where: { id: collection.transactionId },
      });
      assert.equal(receipt.totals.itemsAmount, 80_000);
      assert.equal(receipt.totals.surchargesAmount, 50_000);
      assert.equal(receipt.totals.roomChargesAmount, 80_000);
      assert.equal(receipt.totals.discountAmount, 0);
      assert.equal(receipt.totals.transactionAmount, stored.amount);
      assert.equal(
        receipt.totals.itemsAmount +
          receipt.totals.surchargesAmount +
          receipt.totals.roomChargesAmount -
          receipt.totals.discountAmount,
        stored.amount,
      );
      assert.deepEqual(receipt.payment, {
        method: "CASH",
        cashTendered: 250_000,
        change: 40_000,
        transferContent: null,
        bankReference: null,
      });

      const auditRow = await db.auditLog.findFirstOrThrow({
        where: {
          action: "RECEIPT_ISSUED",
          entityType: "Receipt",
          entityKey: { path: "$.id", equals: receipt.receiptId },
        },
      });
      assert.equal(auditRow.employeeId, staff.cashier.id);
      assert.deepEqual(auditRow.details, {
        transactionId: collection.transactionId,
        amount: stored.amount,
      });
      assert.equal(await receiptRowCount(collection.transactionId), 1);
    },
  );

  await context.test(
    "a bank transfer receipt renders transfer evidence and a plain read writes no audit row",
    async () => {
      const bill = await seedBill(fixture, {
        roomCode: "R3",
        itemQuantity: 1,
        itemUnitPrice: 75_000,
      });
      const transaction = await seedBankTransferCollection(bill, {
        requestKey: "receipt-bank-0001",
        bankReference: "FT_RECEIPT_BANK_0001",
        transferContent: "CK TX RECEIPT DEPOSIT",
      });
      const issued = await issueReceiptRequest(
        base,
        cashierSession.cookie,
        transaction.id,
      );
      assert.equal(issued.status, 201);
      const receipt = receiptOutput.parse(issued.body);
      assert.deepEqual(receipt.payment, {
        method: "BANK_TRANSFER",
        cashTendered: null,
        change: null,
        transferContent: "CK TX RECEIPT DEPOSIT",
        bankReference: "FT_RECEIPT_BANK_0001",
      });
      assert.equal(receipt.totals.transactionAmount, transaction.amount);
      assert.equal(receipt.totals.itemsAmount, 75_000);

      const auditCountBefore = await receiptAuditCount(receipt.receiptId);
      const read = await readReceiptRequest(
        base,
        cashierSession.cookie,
        transaction.id,
      );
      assert.equal(read.status, 200);
      const reread = receiptOutput.parse(read.body);
      assert.equal(reread.copyKind, "ORIGINAL");
      assert.equal(reread.isCopy, false);
      assert.deepEqual(reread, receipt);
      assert.equal(
        await receiptAuditCount(receipt.receiptId),
        auditCountBefore,
      );
    },
  );

  await context.test(
    "duplicate and concurrent issuance keep exactly one receipt and reject the copy with 409 RECEIPT_EXISTS",
    async () => {
      const bill = await seedBill(fixture, {
        roomCode: "R4",
        itemQuantity: 2,
        itemUnitPrice: 30_000,
      });
      const transaction = await seedBankTransferCollection(bill, {
        requestKey: "receipt-dup-0001",
      });
      const first = await issueReceiptRequest(
        base,
        cashierSession.cookie,
        transaction.id,
      );
      assert.equal(first.status, 201);
      const duplicate = await issueReceiptRequest(
        base,
        cashierSession.cookie,
        transaction.id,
      );
      assertApiError(duplicate, 409, "RECEIPT_EXISTS");
      assert.equal(await receiptRowCount(transaction.id), 1);

      const raceBill = await seedBill(fixture, {
        roomCode: "R5",
        itemQuantity: 1,
        itemUnitPrice: 55_000,
      });
      const raceTransaction = await seedBankTransferCollection(raceBill, {
        requestKey: "receipt-race-0001",
      });
      const transactionsBefore = await db.paymentTransaction.count();
      const raced = await Promise.all([
        issueReceiptRequest(base, cashierSession.cookie, raceTransaction.id),
        issueReceiptRequest(base, cashierSession.cookie, raceTransaction.id),
      ]);
      const statuses = raced
        .map((response) => response.status)
        .sort((left, right) => left - right);
      assert.deepEqual(statuses, [201, 409]);
      const conflict = raced.find((response) => response.status === 409);
      assert.ok(conflict);
      assert.equal(conflict.body.error.code, "RECEIPT_EXISTS");
      const winner = raced.find((response) => response.status === 201);
      assert.ok(winner);
      assert.equal(
        receiptOutput.parse(winner.body).transactionCode,
        expectedTransactionCode(raceTransaction.id),
      );
      assert.equal(await receiptRowCount(raceTransaction.id), 1);
      assert.equal(await db.paymentTransaction.count(), transactionsBefore);
    },
  );

  await context.test(
    "reprinting reuses the same receipt identity, audits every copy, and creates no second money record",
    async () => {
      assert.ok(cashReceipt);
      const receipt = cashReceipt;
      const receiptsBefore = await db.receipt.count();
      const transactionsBefore = await db.paymentTransaction.count();

      const firstCopy = await reprintReceiptRequest(
        base,
        cashierSession.cookie,
        receipt.transactionId,
      );
      assert.equal(firstCopy.status, 200);
      const copy = receiptOutput.parse(firstCopy.body);
      assert.equal(copy.receiptId, receipt.receiptId);
      assert.equal(copy.transactionId, receipt.transactionId);
      assert.equal(copy.copyKind, "COPY");
      assert.equal(copy.isCopy, true);
      assert.deepEqual(copy.totals, receipt.totals);
      assert.deepEqual(copy.groups, receipt.groups);
      assert.equal(await receiptReprintAuditCount(receipt.receiptId), 1);

      const secondCopy = await reprintReceiptRequest(
        base,
        cashierSession.cookie,
        receipt.transactionId,
      );
      assert.equal(secondCopy.status, 200);
      assert.equal(await receiptReprintAuditCount(receipt.receiptId), 2);
      assert.equal(await db.receipt.count(), receiptsBefore);
      assert.equal(await db.paymentTransaction.count(), transactionsBefore);
    },
  );

  await context.test(
    "failed delivery keeps retry as ORIGINAL, then successful delivery becomes COPY with a REPRINTED audit",
    async () => {
      assert.ok(cashReceipt);
      const receipt = cashReceipt;
      const initialReprints = await receiptReprintAuditCount(receipt.receiptId);
      const expectedReprintsAfterCopy = initialReprints + 1;
      assert.equal(await receiptOriginalDeliveryAuditCount(receipt.receiptId), 0);

      await expectDeliveryFailure({
        base,
        cookie: cashierSession.cookie,
        transactionId: receipt.transactionId,
        body: { channel: "EMAIL", recipient: " Guest@Example.COM " },
      });
      assert.equal(await receiptRowCount(receipt.transactionId), 1);
      assert.equal(deliveryCalls.deliveredRecipients.length, 0);
      assert.equal(await receiptOriginalDeliveryAuditCount(receipt.receiptId), 0);
      assert.equal(
        await receiptReprintAuditCount(receipt.receiptId),
        initialReprints,
      );

      const email = await deliverReceiptRequest(
        base,
        cashierSession.cookie,
        receipt.transactionId,
        { channel: "EMAIL", recipient: " Guest@Example.COM " },
      );
      assert.equal(email.status, 200);
      const delivered = receiptDeliveryOutput.parse(email.body);
      assert.equal(delivered.channel, "EMAIL");
      assert.equal(delivered.status, "DELIVERED");
      assert.equal(delivered.recipient, "guest@example.com");
      assert.equal(delivered.deliveredAt, RECEIPT_DELIVERY_TIME.toISOString());
      assert.equal(delivered.retryable, false);
      assert.equal(delivered.receipt.receiptId, receipt.receiptId);
      assert.equal(delivered.receipt.copyKind, "ORIGINAL");
      assert.equal(delivered.receipt.isCopy, false);
      assert.deepEqual(deliveryCalls.deliveredRecipients, [
        "guest@example.com",
      ]);
      assert.match(deliveryCalls.deliveredSubjects[0], /\(ORIGINAL\)/);
      assert.equal(await receiptOriginalDeliveryAuditCount(receipt.receiptId), 1);
      assert.equal(
        await receiptReprintAuditCount(receipt.receiptId),
        initialReprints,
      );

      const printedBefore = deliveryCalls.printedReceipts;
      await expectDeliveryFailure({
        base,
        cookie: cashierSession.cookie,
        transactionId: receipt.transactionId,
        body: { channel: "PRINT" },
      });
      assert.equal(deliveryCalls.printedReceipts, printedBefore + 1);
      assert.equal(await receiptRowCount(receipt.transactionId), 1);
      assert.equal(await receiptOriginalDeliveryAuditCount(receipt.receiptId), 1);
      assert.equal(
        await receiptReprintAuditCount(receipt.receiptId),
        initialReprints,
      );

      const print = await deliverReceiptRequest(
        base,
        cashierSession.cookie,
        receipt.transactionId,
        { channel: "PRINT" },
      );
      assert.equal(print.status, 200);
      const printed = receiptDeliveryOutput.parse(print.body);
      assert.equal(printed.channel, "PRINT");
      assert.equal(printed.status, "READY_TO_PRINT");
      assert.equal(printed.recipient, null);
      assert.equal(printed.retryable, false);
      assert.equal(printed.receipt.receiptId, receipt.receiptId);
      assert.equal(printed.receipt.copyKind, "COPY");
      assert.equal(printed.receipt.isCopy, true);
      assert.equal(deliveryCalls.printedReceipts, printedBefore + 2);
      assert.equal(await receiptOriginalDeliveryAuditCount(receipt.receiptId), 1);
      assert.equal(
        await receiptReprintAuditCount(receipt.receiptId),
        expectedReprintsAfterCopy,
      );

      const explicitCopy = await deliverReceiptRequest(
        base,
        cashierSession.cookie,
        receipt.transactionId,
        {
          channel: "EMAIL",
          recipient: "copy@example.com",
          copyKind: "COPY",
        },
      );
      assert.equal(explicitCopy.status, 200);
      const copied = receiptDeliveryOutput.parse(explicitCopy.body);
      assert.equal(copied.receipt.copyKind, "COPY");
      assert.equal(copied.receipt.isCopy, true);
      assert.equal(copied.status, "DELIVERED");
      assert.deepEqual(deliveryCalls.deliveredRecipients, [
        "guest@example.com",
        "copy@example.com",
      ]);
      assert.match(deliveryCalls.deliveredSubjects[1], /\(COPY\)/);
      assert.equal(await receiptOriginalDeliveryAuditCount(receipt.receiptId), 1);
      assert.equal(
        await receiptReprintAuditCount(receipt.receiptId),
        expectedReprintsAfterCopy + 1,
      );
    },
  );

  await context.test(
    "a refund request and refund transaction never rewrite the original receipt",
    async () => {
      assert.ok(cashReceipt);
      const receipt = cashReceipt;
      const allocation = await db.paymentAllocation.findFirstOrThrow({
        where: { transactionId: receipt.transactionId, orderId: { not: null } },
      });
      const refundTransaction = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "REFUND",
          method: "CASH",
          amount: 25_000,
          status: "SUCCEEDED",
        },
      });
      await db.refundRequest.create({
        data: {
          allocationId: allocation.id,
          amount: 25_000,
          reason: "Guest returned one item after service",
          status: "COMPLETED",
          refundTransactionId: refundTransaction.id,
        },
      });

      const reread = receiptOutput.parse(
        (
          await readReceiptRequest(
            base,
            cashierSession.cookie,
            receipt.transactionId,
          )
        ).body,
      );
      assert.deepEqual(reread, receipt);
      assert.equal(reread.totals.transactionAmount, 210_000);
      assert.equal(await receiptRowCount(refundTransaction.id), 0);
      const refundIssue = await issueReceiptRequest(
        base,
        cashierSession.cookie,
        refundTransaction.id,
      );
      assertApiError(refundIssue, 409, "TRANSACTION_NOT_CONFIRMED");
      assert.equal(await receiptRowCount(receipt.transactionId), 1);
    },
  );

  await context.test(
    "a pending original rejects default delivery but allows an explicit copy",
    async (scenario) => {
      const bill = await seedBill(fixture, {
        roomCode: "R2",
        itemQuantity: 1,
        itemUnitPrice: 60_000,
      });
      const settled = await seedBankTransferCollection(bill, {
        requestKey: "receipt-concurrent-0001",
      });
      const issued = receiptOutput.parse(
        (
          await issueReceiptRequest(base, cashierSession.cookie, settled.id)
        ).body,
      );

      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let releaseDispatch!: () => void;
      const dispatchGate = new Promise<void>((resolve) => {
        releaseDispatch = resolve;
      });
      const deadline = new AbortController();
      const raceBase = await serve(
        createApp({
          paymentConfig: PAYMENT_CONFIG,
          receiptDeps: {
            mailer: async () => {
              signalStarted();
              await dispatchGate;
              throw new Error("mail relay refused the original");
            },
          },
        }),
        scenario,
      );
      const original = deliverReceiptRequest(
        raceBase,
        cashierSession.cookie,
        settled.id,
        { channel: "EMAIL", recipient: "race-a@example.com" },
      );
      try {
        await Promise.race([
          started,
          original.then(() => assert.fail("original completed before dispatch")),
          delay(5_000, undefined, { signal: deadline.signal }).then(() =>
            assert.fail("original did not reach dispatch"),
          ),
        ]);
        const pending = await deliverReceiptRequest(
          base, cashierSession.cookie, settled.id, { channel: "PRINT" },
        );
        assertApiError(pending, 409, "RECEIPT_DELIVERY_PENDING");

        const explicitCopy = await deliverReceiptRequest(
          base, cashierSession.cookie, settled.id,
          { channel: "PRINT", copyKind: "COPY" },
        );
        assert.equal(explicitCopy.status, 200);
        assert.equal(receiptDeliveryOutput.parse(explicitCopy.body).receipt.copyKind, "COPY");
      } finally {
        deadline.abort();
        releaseDispatch();
        await original;
      }

      assertApiError(await original, 502, "RECEIPT_DELIVERY_FAILED");
      assert.equal(await receiptOriginalDeliveryAuditCount(issued.receiptId), 0);
      const retry = await deliverReceiptRequest(
        base, cashierSession.cookie, settled.id, { channel: "PRINT" },
      );
      assert.equal(retry.status, 200);
      assert.equal(receiptDeliveryOutput.parse(retry.body).receipt.copyKind, "ORIGINAL");
      assert.equal(await receiptOriginalDeliveryAuditCount(issued.receiptId), 1);
      assert.equal(await receiptReprintAuditCount(issued.receiptId), 1);
    },
  );

  await context.test("retries a failed claim release and keeps an unrecorded dispatch pending", async (scenario) => {
    const bill = await seedBill(fixture, {
      roomCode: "R2",
      itemQuantity: 1,
      itemUnitPrice: 60_000,
    });
    const settled = await seedBankTransferCollection(bill, {
      requestKey: "receipt-release-retry-0001",
    });
    const issued = receiptOutput.parse(
      (await issueReceiptRequest(base, cashierSession.cookie, settled.id)).body,
    );
    const receiptState = async () => (
      await db.receipt.findUniqueOrThrow({ where: { id: issued.receiptId } })
    ).originalDeliveryState;

    const ddl = await createConnection(testDatabaseUrl.replace(/^mysql:/, "mariadb:"));
    scenario.after(async () => {
      try {
        await ddl.query("DROP TRIGGER IF EXISTS receipt_test_delivery_failure");
        await ddl.query("DROP TABLE IF EXISTS receipt_test_release_attempts");
      } finally {
        await ddl.end();
      }
    });
    // Keep the attempt count even when the trigger aborts the first release.
    await ddl.query("CREATE TABLE receipt_test_release_attempts (attempts INT NOT NULL) ENGINE=MyISAM");
    await db.$executeRaw`INSERT INTO receipt_test_release_attempts VALUES (0)`;
    await ddl.query(`CREATE TRIGGER receipt_test_delivery_failure
      BEFORE UPDATE ON receipts FOR EACH ROW
      BEGIN
        IF OLD.original_delivery_state = 'PENDING'
          AND NEW.original_delivery_state = 'NOT_DELIVERED' THEN
          UPDATE receipt_test_release_attempts SET attempts = attempts + 1;
          IF (SELECT attempts FROM receipt_test_release_attempts) = 1 THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'test release failure';
          END IF;
        ELSEIF NEW.original_delivery_state = 'DELIVERED' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'test finalization failure';
        END IF;
      END`);

    await expectDeliveryFailure({
      base,
      cookie: cashierSession.cookie,
      transactionId: settled.id,
      body: { channel: "EMAIL", recipient: "retry@example.com" },
    });
    assert.deepEqual(
      await db.$queryRaw`SELECT attempts FROM receipt_test_release_attempts`,
      [{ attempts: 2 }],
    );
    assert.equal(await receiptState(), "NOT_DELIVERED");

    const mailCount = deliveryCalls.deliveredSubjects.length;
    const unrecorded = await deliverReceiptRequest(
      base, cashierSession.cookie, settled.id,
      { channel: "EMAIL", recipient: "retry@example.com" },
    );
    assert.equal(unrecorded.status, 500);
    assert.match(deliveryCalls.deliveredSubjects[mailCount], /\(ORIGINAL\)/);
    assert.equal(await receiptState(), "PENDING");
    assert.equal(await receiptOriginalDeliveryAuditCount(issued.receiptId), 0);

    const retry = await deliverReceiptRequest(
      base, cashierSession.cookie, settled.id,
      { channel: "EMAIL", recipient: "retry@example.com" },
    );
    assertApiError(retry, 409, "RECEIPT_DELIVERY_PENDING");
    assert.equal(deliveryCalls.deliveredSubjects.length, mailCount + 1);
  });
});
