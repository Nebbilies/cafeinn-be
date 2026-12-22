import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/common/api-error.ts";
import type { Transaction } from "../src/database/transaction.ts";
import { itemContributions } from "../src/modules/collection-refunds/collection-refunds.items.ts";
import {
  buildPaymentConfirmedAudit,
  buildPaymentMismatchAudit,
} from "../src/modules/payments/payments.audit.ts";
import { auditFailureDetails } from "../src/modules/audit-logs/audit-logs.schema.ts";
import { acquirePaymentLocks } from "../src/modules/payments/payments.locks.ts";
import {
  buildWebhookAllocations,
  extractOrderIdFromWebhook,
  extractPaymentReferenceFromWebhook,
  formatQrIntentTransferContent,
  parseIncomingSePayWebhook,
  verifySePayWebhookSignature,
} from "../src/modules/payments/payment-webhook.ts";
import type { OrderPaymentSourcesRecord } from "../src/modules/payments/payments.repository.ts";
import { summarizePaymentSources } from "../src/modules/payments/payments.summary.ts";
import {
  DEFAULT_PAYMENT_QR_TTL_SECONDS,
  DEFAULT_PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS,
  readEnvironment,
} from "../src/config/env.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { buildVietQrPayload, crc16CcittFalse } from "../src/modules/payments/vietqr.ts";
import {
  assertCashTenderSufficient,
  cashCollectionFingerprint,
  qrIntentFingerprint,
} from "../src/modules/payments/payments.service.ts";
import { reconcilePaymentTransaction } from "../src/modules/payments/payments.reconciliation.service.ts";
import { ingestPaymentWebhook } from "../src/modules/payments/payments.webhook.service.ts";
import {
  reconcilePaymentInput,
  reconciliationQuery,
} from "../src/modules/payments/payments.schema.ts";
import {
  signSePayPayload,
  TEST_WEBHOOK_SECRET,
} from "./support/payment-webhook-fixture.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";

const CHECKED_IN = new Date("2026-12-21T02:00:00.000Z");
const CHECKED_OUT = new Date("2026-12-21T04:00:00.000Z");

function buildSampleRecord(): OrderPaymentSourcesRecord {
  return {
    order: {
      id: 12,
      serviceType: "STUDY_ROOM",
      status: "OPEN",
      orderItems: [
        { quantity: 2, cancelledQuantity: 0, unitPrice: 30_000 },
        { quantity: 2, cancelledQuantity: 1, unitPrice: 20_000 },
      ],
      eventSurcharges: [
        { id: 101, checkInId: 501, unitPrice: 25_000, amount: 25_000 },
        { id: 102, checkInId: 502, unitPrice: 15_000, amount: 30_000 },
      ],
      roomRentals: [
        {
          id: 201,
          roomId: 1,
          checkedInAt: CHECKED_IN,
          checkedOutAt: CHECKED_OUT,
          amount: 50_000,
        },
        {
          id: 202,
          roomId: 2,
          checkedInAt: CHECKED_OUT,
          checkedOutAt: null,
          amount: null,
        },
      ],
    },
    allocations: [
      {
        amount: 80_000,
        orderId: 12,
        eventSurchargeId: null,
        roomRentalId: null,
        refundRequests: [{ amount: 20_000 }],
      },
      {
        amount: 10_000,
        orderId: null,
        eventSurchargeId: 101,
        roomRentalId: null,
        refundRequests: [{ amount: 5_000 }],
      },
      {
        amount: 50_000,
        orderId: null,
        eventSurchargeId: null,
        roomRentalId: 201,
        refundRequests: [],
      },
    ],
  };
}

test("summarizePaymentSources separates items, surcharges, and rentals and never re-opens refunded dues", () => {
  const summary = summarizePaymentSources(buildSampleRecord());
  assert.equal(summary.orderId, 12);
  assert.equal(summary.orderCode, "DH012");
  assert.equal(summary.currency, "VND");
  assert.equal(summary.totalAmount, 185_000);
  assert.equal(summary.collectedAmount, 140_000);
  assert.equal(summary.refundedAmount, 25_000);
  assert.equal(summary.dueAmount, 45_000);

  assert.deepEqual(summary.sources.items, {
    source: "ORDER_ITEMS",
    orderId: 12,
    amount: 80_000,
    collectedAmount: 80_000,
    refundedAmount: 20_000,
    dueAmount: 0,
  });
  assert.deepEqual(summary.sources.eventSurcharges, [
    {
      source: "EVENT_SURCHARGE",
      eventSurchargeId: 101,
      checkInId: 501,
      unitPrice: 25_000,
      amount: 25_000,
      collectedAmount: 10_000,
      refundedAmount: 5_000,
      dueAmount: 15_000,
    },
    {
      source: "EVENT_SURCHARGE",
      eventSurchargeId: 102,
      checkInId: 502,
      unitPrice: 15_000,
      amount: 30_000,
      collectedAmount: 0,
      refundedAmount: 0,
      dueAmount: 30_000,
    },
  ]);
  assert.deepEqual(summary.sources.roomRentals, [
    {
      source: "ROOM_RENTAL",
      roomRentalId: 201,
      roomId: 1,
      checkedInAt: CHECKED_IN.toISOString(),
      checkedOutAt: CHECKED_OUT.toISOString(),
      amount: 50_000,
      collectedAmount: 50_000,
      refundedAmount: 0,
      dueAmount: 0,
    },
    {
      source: "ROOM_RENTAL",
      roomRentalId: 202,
      roomId: 2,
      checkedInAt: CHECKED_OUT.toISOString(),
      checkedOutAt: null,
      amount: 0,
      collectedAmount: 0,
      refundedAmount: 0,
      dueAmount: 0,
    },
  ]);
});

test("summarizePaymentSources floors over-collected source due at zero without masking another source's due", () => {
  const record = buildSampleRecord();
  record.allocations = [
    {
      amount: 100_000,
      orderId: 12,
      eventSurchargeId: null,
      roomRentalId: null,
      refundRequests: [],
    },
  ];
  const summary = summarizePaymentSources(record);
  assert.equal(summary.sources.items.dueAmount, 0);
  assert.equal(summary.dueAmount, 105_000);
});

test("buildPaymentConfirmedAudit produces payloads accepted by collection-refunds item evidence parsing", () => {
  const full = buildPaymentConfirmedAudit({
    transactionId: 91,
    employeeId: 4,
    fullyPaidOrderIds: [12, 5, 12],
    paidItems: [
      { orderItemId: 33, quantity: 2 },
      { orderItemId: 11, quantity: 1 },
    ],
  });
  assert.deepEqual(full, {
    action: "PAYMENT_CONFIRMED",
    entityType: "PaymentTransaction",
    entityKey: { id: 91 },
    employeeId: 4,
    details: {
      fullyPaidOrderIds: [5, 12],
      paidItems: [
        { orderItemId: 11, quantity: 1 },
        { orderItemId: 33, quantity: 2 },
      ],
    },
  });

  const parsed = itemContributions([
    {
      action: full.action,
      orderId: null,
      detailsJson: JSON.stringify(full.details),
    },
  ]);
  assert.equal(parsed.missing, false);
  assert.equal(parsed.contributions.length, 2);
  assert.deepEqual([...parsed.contributions[0].orderIds], [5, 12]);
  assert.equal(parsed.contributions[0].returned, false);

  const partial = buildPaymentConfirmedAudit({
    transactionId: 92,
    employeeId: null,
    fullyPaidOrderIds: [],
    paidItems: [],
  });
  const parsedPartial = itemContributions([
    {
      action: partial.action,
      orderId: null,
      detailsJson: JSON.stringify(partial.details),
    },
  ]);
  assert.equal(parsedPartial.missing, false);
  assert.deepEqual(parsedPartial.contributions, []);
});

test("buildPaymentConfirmedAudit rejects duplicate item IDs and invalid identifiers or quantities", () => {
  assert.throws(() =>
    buildPaymentConfirmedAudit({
      transactionId: 0,
      employeeId: 1,
      fullyPaidOrderIds: [],
      paidItems: [],
    }),
  );
  assert.throws(() =>
    buildPaymentConfirmedAudit({
      transactionId: 1,
      employeeId: 1,
      fullyPaidOrderIds: [-3],
      paidItems: [],
    }),
  );
  assert.throws(() =>
    buildPaymentConfirmedAudit({
      transactionId: 1,
      employeeId: 1,
      fullyPaidOrderIds: [1],
      paidItems: [
        { orderItemId: 10, quantity: 1 },
        { orderItemId: 10, quantity: 2 },
      ],
    }),
  );
  assert.throws(() =>
    buildPaymentConfirmedAudit({
      transactionId: 1,
      employeeId: 1,
      fullyPaidOrderIds: [1],
      paidItems: [{ orderItemId: 10, quantity: 0 }],
    }),
  );
});

function createLockProbeTx() {
  const calls: { sql: string; values: unknown[] }[] = [];
  const tx = {
    $queryRaw: (query: TemplateStringsArray | { sql: string; values: unknown[] }, ...args: unknown[]) => {
      const sql = "sql" in query ? query.sql : query.join("?");
      const values = "sql" in query ? query.values : args;
      calls.push({ sql, values });
      if (sql.includes("cashier_shifts")) {
        return Promise.resolve([{ id: 7 }]);
      }
      if (sql.includes("payment_transactions")) {
        return Promise.resolve([
          {
            id: 42n,
            receivedInShiftId: 7n,
            kind: "COLLECTION",
            method: "BANK_TRANSFER",
            amount: 50_000n,
            status: "PENDING",
            targetOrderId: 10n,
          },
        ]);
      }
      if (sql.includes("FROM orders")) {
        return Promise.resolve([
          { id: 3n, status: "OPEN" },
          { id: 10n, status: "OPEN" },
        ]);
      }
      return Promise.resolve([]);
    },
    cashierShift: {
      findUnique: () =>
        Promise.resolve({
          id: 7,
          employeeId: 2,
          previousShiftId: null,
          openedAt: CHECKED_IN,
          closedAt: null,
          openingCashAdjustment: 0,
          countedCash: null,
        }),
    },
  } as unknown as Transaction;
  return { tx, calls };
}

test("acquirePaymentLocks acquires open shift, payment transaction, ascending room rental, and ascending order locks in order", async () => {
  const { tx, calls } = createLockProbeTx();
  const locked = await acquirePaymentLocks(tx, {
    requireShift: true,
    transactionId: 42,
    roomRentalIds: [9, 4, 9],
    orderIds: [10, 3, 10],
  });
  assert.equal(locked.shift?.id, 7);
  assert.equal(locked.transaction?.id, 42);
  assert.equal(locked.transaction?.amount, 50_000);
  assert.deepEqual(locked.orders, [
    { id: 3, status: "OPEN" },
    { id: 10, status: "OPEN" },
  ]);
  assert.equal(calls.length, 4);
  assert.match(calls[0].sql, /cashier_shifts.*LOCK IN SHARE MODE/s);
  assert.match(calls[1].sql, /FROM payment_transactions.*FOR UPDATE/s);
  assert.match(calls[2].sql, /FROM room_rentals.*ORDER BY id ASC FOR UPDATE/s);
  assert.deepEqual(
    (calls[2].values[1] as { values: number[] }).values,
    [4, 9],
  );
  assert.match(calls[3].sql, /FROM orders.*ORDER BY id ASC FOR UPDATE/s);
  assert.deepEqual(calls[3].values, [3, 10]);

  const noShiftProbe = createLockProbeTx();
  const noShift = await acquirePaymentLocks(noShiftProbe.tx, {
    requireShift: false,
    transactionId: 42,
  });
  assert.equal(noShift.shift, null);
  assert.equal(noShift.transaction?.id, 42);
  assert.deepEqual(noShift.orders, []);
  assert.equal(noShiftProbe.calls.length, 1);
  assert.match(noShiftProbe.calls[0].sql, /FROM payment_transactions.*FOR UPDATE/s);
});

test("cashCollectionFingerprint is canonical across allocation order and includes order and operation scope", () => {
  const baseInput = {
    requestKey: "key-1",
    amount: 50_000,
    cashTendered: 60_000,
    allocations: [
      { orderId: 12, amount: 30_000 },
      { eventSurchargeId: 4, amount: 20_000 },
    ],
  } as const;
  const first = cashCollectionFingerprint(12, baseInput);
  const reordered = cashCollectionFingerprint(12, {
    ...baseInput,
    allocations: [...baseInput.allocations].reverse(),
  });
  const otherKey = cashCollectionFingerprint(12, {
    ...baseInput,
    requestKey: "key-2",
  });
  const otherOrder = cashCollectionFingerprint(13, baseInput);
  const otherTender = cashCollectionFingerprint(12, {
    ...baseInput,
    cashTendered: 70_000,
  });
  assert.equal(first, reordered);
  assert.equal(first, otherKey);
  assert.equal(first.length, 64);
  assert.notEqual(first, otherOrder);
  assert.notEqual(first, otherTender);
});

test("assertCashTenderSufficient rejects under-tender with CASH_INSUFFICIENT and accepts exact or over tender", () => {
  assert.throws(
    () => assertCashTenderSufficient({ amount: 50_000, cashTendered: 49_999 }),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 400 &&
      error.code === "CASH_INSUFFICIENT",
  );
  assert.doesNotThrow(() =>
    assertCashTenderSufficient({ amount: 50_000, cashTendered: 50_000 }),
  );
  assert.doesNotThrow(() =>
    assertCashTenderSufficient({ amount: 50_000, cashTendered: 100_000 }),
  );
});

function parseTlv(value: string): { tag: string; length: number; value: string }[] {
  const fields: { tag: string; length: number; value: string }[] = [];
  let offset = 0;
  while (offset < value.length) {
    const tag = value.slice(offset, offset + 2);
    const length = Number(value.slice(offset + 2, offset + 4));
    const start = offset + 4;
    const content = value.slice(start, start + length);
    assert.equal(content.length, length, `TLV ${tag} length`);
    fields.push({ tag, length, value: content });
    offset = start + length;
  }
  assert.equal(offset, value.length);
  return fields;
}

test("crc16CcittFalse matches the standard CCITT-FALSE test vectors", () => {
  assert.equal(crc16CcittFalse("123456789"), "29B1");
  assert.equal(crc16CcittFalse(""), "FFFF");
});

test("buildVietQrPayload encodes the EMVCo NAPAS 247 TLV structure and trailing CRC", () => {
  const payload = buildVietQrPayload({
    bankBin: "970422",
    accountNumber: "0123456789",
    amount: 125_000,
    transferContent: "DH007",
  });
  const fields = parseTlv(payload);
  assert.deepEqual(
    fields.map((field) => field.tag),
    ["00", "01", "38", "53", "54", "58", "62", "63"],
  );
  const byTag = Object.fromEntries(fields.map((field) => [field.tag, field.value]));
  assert.equal(byTag["00"], "01");
  assert.equal(byTag["01"], "12");
  assert.equal(byTag["53"], "704");
  assert.equal(byTag["54"], "125000");
  assert.equal(byTag["58"], "VN");

  const merchant = parseTlv(byTag["38"]);
  assert.deepEqual(
    merchant.map((field) => field.tag),
    ["00", "01", "02"],
  );
  const merchantByTag = Object.fromEntries(
    merchant.map((field) => [field.tag, field.value]),
  );
  assert.equal(merchantByTag["00"], "A000000727");
  assert.equal(merchantByTag["02"], "QRIBFTTA");

  const beneficiary = parseTlv(merchantByTag["01"]);
  assert.deepEqual(
    beneficiary.map((field) => field.tag),
    ["00", "01"],
  );
  const beneficiaryByTag = Object.fromEntries(
    beneficiary.map((field) => [field.tag, field.value]),
  );
  assert.equal(beneficiaryByTag["00"], "970422");
  assert.equal(beneficiaryByTag["01"], "0123456789");

  const additional = parseTlv(byTag["62"]);
  assert.deepEqual(
    additional.map((field) => field.tag),
    ["08"],
  );
  assert.equal(additional[0].value, "DH007");

  assert.match(byTag["63"], /^[0-9A-F]{4}$/);
  assert.equal(byTag["63"], crc16CcittFalse(payload.slice(0, -4)));
  assert.ok(payload.endsWith("6304" + byTag["63"]));
});

test("buildVietQrPayload rejects malformed bank, account, amount, and transfer content", () => {
  const valid = {
    bankBin: "970422",
    accountNumber: "0123456789",
    amount: 50_000,
    transferContent: "DH007",
  };
  assert.throws(() => buildVietQrPayload({ ...valid, bankBin: "97042" }), /bank BIN/i);
  assert.throws(
    () => buildVietQrPayload({ ...valid, accountNumber: "ACCT-123" }),
    /account number/i,
  );
  assert.throws(() => buildVietQrPayload({ ...valid, amount: 0 }), /amount/i);
  assert.throws(() => buildVietQrPayload({ ...valid, amount: 1.5 }), /amount/i);
  assert.throws(
    () => buildVietQrPayload({ ...valid, transferContent: "ĐH007" }),
    /transfer content/i,
  );
});

test("environment keeps payment settings optional with QR TTL and webhook drift defaults", () => {
  const defaults = readEnvironment({});
  assert.equal(defaults.VIETQR_BANK_BIN, undefined);
  assert.equal(defaults.VIETQR_ACCOUNT_NUMBER, undefined);
  assert.equal(defaults.VIETQR_ACCOUNT_NAME, undefined);
  assert.equal(defaults.PAYMENT_WEBHOOK_SECRET, undefined);
  assert.equal(defaults.PAYMENT_QR_TTL_SECONDS, DEFAULT_PAYMENT_QR_TTL_SECONDS);
  assert.equal(defaults.PAYMENT_QR_TTL_SECONDS, 900);
  assert.equal(
    defaults.PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS,
    DEFAULT_PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS,
  );
  assert.equal(defaults.PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS, 300);

  const configured = readEnvironment({
    VIETQR_BANK_BIN: "970422",
    VIETQR_ACCOUNT_NUMBER: "0123456789",
    VIETQR_ACCOUNT_NAME: "CafeInn",
    PAYMENT_QR_TTL_SECONDS: "600",
    PAYMENT_WEBHOOK_SECRET: "a".repeat(16),
    PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS: "120",
  });
  assert.equal(configured.VIETQR_BANK_BIN, "970422");
  assert.equal(configured.VIETQR_ACCOUNT_NUMBER, "0123456789");
  assert.equal(configured.VIETQR_ACCOUNT_NAME, "CafeInn");
  assert.equal(configured.PAYMENT_QR_TTL_SECONDS, 600);
  assert.equal(configured.PAYMENT_WEBHOOK_SECRET, "a".repeat(16));
  assert.equal(configured.PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS, 120);
});

test("environment rejects malformed payment settings when present", () => {
  for (const value of ["97042", "9704220", "abcdef", "97042a", ""]) {
    assert.throws(
      () => readEnvironment({ VIETQR_BANK_BIN: value }),
      /VIETQR_BANK_BIN/,
      `VIETQR_BANK_BIN=${value}`,
    );
  }
  for (const value of ["ACCT-123", "tài khoản", ""]) {
    assert.throws(
      () => readEnvironment({ VIETQR_ACCOUNT_NUMBER: value }),
      /VIETQR_ACCOUNT_NUMBER/,
      value,
    );
  }
  assert.throws(
    () => readEnvironment({ VIETQR_ACCOUNT_NAME: "   " }),
    /VIETQR_ACCOUNT_NAME/,
  );
  for (const value of ["0", "-1", "1.5", "abc", ""]) {
    assert.throws(
      () => readEnvironment({ PAYMENT_QR_TTL_SECONDS: value }),
      /PAYMENT_QR_TTL_SECONDS/,
      value,
    );
    assert.throws(
      () => readEnvironment({ PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS: value }),
      /PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS/,
      value,
    );
  }
  assert.throws(
    () => readEnvironment({ PAYMENT_WEBHOOK_SECRET: "too-short" }),
    /PAYMENT_WEBHOOK_SECRET/,
  );
});

test("qrIntentFingerprint is stable and distinguishes order and explicit versus default amount", () => {
  const explicit = qrIntentFingerprint(7, { amount: 50_000 });
  assert.equal(explicit, qrIntentFingerprint(7, { amount: 50_000 }));
  assert.equal(explicit.length, 64);
  assert.notEqual(explicit, qrIntentFingerprint(7, {}));
  assert.notEqual(explicit, qrIntentFingerprint(7, { amount: 40_000 }));
  assert.notEqual(explicit, qrIntentFingerprint(8, { amount: 50_000 }));
});

test("acquirePaymentLocks supports non-throwing shared shift locking when no shift is open", async () => {
  const calls: string[] = [];
  const closedShiftTx = {
    $queryRaw: (query: TemplateStringsArray | { sql: string }) => {
      const sql = "sql" in query ? query.sql : query.join("?");
      calls.push(sql);
      return Promise.resolve([]);
    },
    cashierShift: {
      findUnique: () => Promise.resolve(null),
    },
  } as unknown as Transaction;

  const locked = await acquirePaymentLocks(closedShiftTx, {
    requireShift: false,
    lockOpenShift: true,
    transactionId: 42,
  });
  assert.equal(locked.shift, null);
  assert.equal(locked.transaction, null);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /cashier_shifts.*LOCK IN SHARE MODE/s);
  assert.match(calls[1], /FROM payment_transactions.*FOR UPDATE/s);
});

test("verifySePayWebhookSignature verifies raw wire bytes with drift boundary and rejects tampered inputs", () => {
  const nowSec = 1_766_000_000;
  const rawBody = Buffer.from('{"id": 1, "transferAmount": 50000}', "utf8");
  const valid = signSePayPayload(rawBody, { timestamp: nowSec });
  const verified = verifySePayWebhookSignature({
    rawBody,
    signatureHeader: valid.signature,
    timestampHeader: valid.timestamp,
    secret: TEST_WEBHOOK_SECRET,
    maxDriftSeconds: 300,
    nowMs: nowSec * 1000,
  });
  assert.equal(verified.timestamp, nowSec);
  assert.equal(verified.payloadHash.length, 64);

  const upper = signSePayPayload(rawBody, { timestamp: nowSec - 300, uppercaseHex: true });
  assert.equal(
    verifySePayWebhookSignature({
      rawBody,
      signatureHeader: upper.signature,
      timestampHeader: upper.timestamp,
      secret: TEST_WEBHOOK_SECRET,
      maxDriftSeconds: 300,
      nowMs: nowSec * 1000,
    }).payloadHash,
    verified.payloadHash,
  );

  // Re-serialized JSON without whitespace must fail signature verification.
  const reserialized = Buffer.from('{"id":1,"transferAmount":50000}', "utf8");
  assert.throws(
    () =>
      verifySePayWebhookSignature({
        rawBody: reserialized,
        signatureHeader: valid.signature,
        timestampHeader: valid.timestamp,
        secret: TEST_WEBHOOK_SECRET,
        maxDriftSeconds: 300,
        nowMs: nowSec * 1000,
      }),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 401 &&
      error.code === "WEBHOOK_AUTH_FAILED",
  );

  assert.throws(
    () =>
      verifySePayWebhookSignature({
        rawBody,
        signatureHeader: valid.signature,
        timestampHeader: String(nowSec - 301),
        secret: TEST_WEBHOOK_SECRET,
        maxDriftSeconds: 300,
        nowMs: nowSec * 1000,
      }),
    (error: unknown) => error instanceof ApiError && error.status === 401,
  );
  assert.throws(
    () =>
      verifySePayWebhookSignature({
        rawBody,
        signatureHeader: valid.signature,
        timestampHeader: valid.timestamp,
        secret: "short",
        maxDriftSeconds: 300,
        nowMs: nowSec * 1000,
      }),
    (error: unknown) => error instanceof ApiError && error.status === 401,
  );
});

test("parseIncomingSePayWebhook accepts extra provider fields, string or number IDs, and nullable code", () => {
  const parsed = parseIncomingSePayWebhook(
    Buffer.from(
      JSON.stringify({
        id: "tx-99",
        referenceCode: " FT26092212345 ",
        transferType: "in",
        transferAmount: 50_000,
        code: null,
        content: "MBVCB.123456.DH042.CT tu A",
        gateway: "Vietcombank",
      }),
      "utf8",
    ),
  );
  assert.ok(parsed);
  assert.equal(parsed.id, "tx-99");
  assert.equal(parsed.referenceCode, "FT26092212345");
  assert.equal(parsed.code, null);

  assert.throws(
    () => parseIncomingSePayWebhook(Buffer.from("{not-json", "utf8")),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 400 &&
      error.code === "INVALID_INPUT",
  );
  assert.throws(() =>
    parseIncomingSePayWebhook(
      Buffer.from(
        JSON.stringify({
          id: 1,
          referenceCode: "FT1",
          transferType: "in",
          transferAmount: 0,
          content: "DH001",
        }),
        "utf8",
      ),
    ),
  );
  assert.throws(() =>
    parseIncomingSePayWebhook(Buffer.from(JSON.stringify({ id: 1 }), "utf8")),
  );
});

test("parseIncomingSePayWebhook skips incoming-only validation for outgoing transfers", () => {
  const outgoing = Buffer.from(
    JSON.stringify({
      id: 2,
      referenceCode: "",
      transferType: "out",
      transferAmount: 0,
    }),
    "utf8",
  );
  assert.equal(parseIncomingSePayWebhook(outgoing), null);
});

test("extractOrderIdFromWebhook normalizes CafeInn order codes across bank memo formats", () => {
  assert.equal(extractOrderIdFromWebhook({ code: "DH042", content: "" }), 42);
  assert.equal(extractOrderIdFromWebhook({ code: "dh-042", content: "" }), 42);
  assert.equal(
    extractOrderIdFromWebhook({
      code: null,
      content: "MBVCB.123456.DH042.CT tu NGUYEN VAN A",
    }),
    42,
  );
  assert.equal(
    extractOrderIdFromWebhook({
      code: "",
      content: "PAY-dh 0007 chuyen khoan",
    }),
    7,
  );
  assert.equal(
    extractOrderIdFromWebhook({
      code: "UNRELATED",
      content: "MBVCB.123456.DH1234.CT",
    }),
    1234,
  );
  assert.equal(
    extractOrderIdFromWebhook({ code: null, content: "DH042 repeat DH042" }),
    42,
  );
  assert.equal(
    extractOrderIdFromWebhook({ code: null, content: "DH042 and DH043" }),
    null,
  );
  assert.equal(extractOrderIdFromWebhook({ code: null, content: "ABDH042" }), null);
  assert.equal(extractOrderIdFromWebhook({ code: null, content: "DH042X" }), null);
  assert.equal(extractOrderIdFromWebhook({ code: null, content: "DH000" }), null);
  assert.equal(
    extractOrderIdFromWebhook({ code: null, content: "ORD-000042" }),
    null,
  );
});

test("buildWebhookAllocations allocates sequentially across items, surcharges, and rentals without exceeding due", () => {
  const summary = summarizePaymentSources(buildSampleRecord());
  const full = buildWebhookAllocations(12, 45_000, summary);
  assert.deepEqual(full, [
    { amount: 15_000, orderId: null, eventSurchargeId: 101, roomRentalId: null },
    { amount: 30_000, orderId: null, eventSurchargeId: 102, roomRentalId: null },
  ]);

  const partialRecord = buildSampleRecord();
  partialRecord.allocations = [];
  const partialSummary = summarizePaymentSources(partialRecord);
  const partial = buildWebhookAllocations(12, 110_000, partialSummary);
  assert.deepEqual(partial, [
    { amount: 80_000, orderId: 12, eventSurchargeId: null, roomRentalId: null },
    { amount: 25_000, orderId: null, eventSurchargeId: 101, roomRentalId: null },
    { amount: 5_000, orderId: null, eventSurchargeId: 102, roomRentalId: null },
  ]);
  assert.throws(() => buildWebhookAllocations(12, 45_001, summary), /exceeds/);
});

test("buildPaymentMismatchAudit conforms to auditFailureDetails", () => {
  const entry = buildPaymentMismatchAudit({
    transactionId: 55,
    reasonCode: "AMOUNT_MISMATCH",
    amount: 40_000,
  });
  assert.equal(entry.action, "PAYMENT_MISMATCH");
  assert.equal(entry.entityType, "PaymentTransaction");
  assert.deepEqual(entry.entityKey, { id: 55 });
  assert.equal(entry.employeeId, null);
  assert.deepEqual(auditFailureDetails.parse(entry.details), {
    reasonCode: "AMOUNT_MISMATCH",
    transactionId: 55,
    amount: 40_000,
  });
});

test("reconcilePaymentInput trims notes, requires allocations, and rejects duplicate sources", () => {
  const parsed = reconcilePaymentInput.parse({
    reconciliationNote: "  Matched bank transfer  ",
    allocations: [
      { orderId: 7, amount: 50_000 },
      { eventSurchargeId: 3, amount: 10_000 },
    ],
  });
  assert.equal(parsed.reconciliationNote, "Matched bank transfer");
  assert.equal(parsed.allocations.length, 2);
  for (const body of [
    { reconciliationNote: "   ", allocations: [{ orderId: 7, amount: 10_000 }] },
    { reconciliationNote: "Note", allocations: [] },
    {
      reconciliationNote: "Note",
      allocations: [
        { eventSurchargeId: 3, amount: 5_000 },
        { eventSurchargeId: 3, amount: 5_000 },
      ],
    },
    {
      reconciliationNote: "Note",
      allocations: [
        { roomRentalId: 4, amount: 5_000 },
        { roomRentalId: 4, amount: 5_000 },
      ],
    },
  ]) {
    assert.throws(() => reconcilePaymentInput.parse(body));
  }
});

test("reconciliationQuery applies pagination defaults, maximum, and rejects unknown fields", () => {
  assert.deepEqual(reconciliationQuery.parse({}), { page: 1, pageSize: 10 });
  assert.deepEqual(reconciliationQuery.parse({ page: "2", pageSize: "50" }), {
    page: 2,
    pageSize: 50,
  });
  for (const query of [
    { page: "0" },
    { pageSize: "51" },
    { page: "1", unknown: "1" },
    { page: "1.5" },
  ]) {
    assert.throws(() => reconciliationQuery.parse(query));
  }
});

test("ingestPaymentWebhook records RECONCILIATION_REQUIRED when post-confirmation order update fails", async (context) => {
  context.after(disconnectDatabase);
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const intentUpdates: Record<string, unknown>[] = [];
  const audits: Record<string, unknown>[] = [];
  let txCount = 0;

  const tx = {
    $queryRaw: (query: TemplateStringsArray | { sql: string }) => {
      const sql = "sql" in query ? query.sql : query.join("?");
      if (sql.includes("cashier_shifts")) return Promise.resolve([{ id: 3 }]);
      if (sql.includes("payment_transactions")) {
        return Promise.resolve([
          {
            id: 77n,
            receivedInShiftId: 3n,
            kind: "COLLECTION",
            method: "BANK_TRANSFER",
            amount: 50_000n,
            status: txCount === 1 ? "PENDING" : "RECONCILIATION_REQUIRED",
            targetOrderId: 42n,
            bankReference: null,
            expiresAt: new Date(Date.now() + 60_000),
          },
        ]);
      }
      if (sql.includes("FROM orders")) {
        return Promise.resolve([{ id: 42n, status: "OPEN" }]);
      }
      return Promise.resolve([]);
    },
    cashierShift: {
      findUnique: async () => ({
        id: 3,
        employeeId: 2,
        previousShiftId: null,
        openedAt: CHECKED_IN,
        closedAt: null,
        openingCashAdjustment: 0,
        countedCash: null,
        explanation: null,
      }),
    },
    roomRental: {
      findMany: async () => [],
    },
    paymentTransaction: {
      findUnique: async () => null,
      findMany: async () => [
        {
          id: 77,
          amount: 50_000,
          expiresAt: new Date(Date.now() + 60_000),
          receivedInShiftId: 3,
        },
      ],
      update: async ({ data }: { data: Record<string, unknown> }) => {
        intentUpdates.push(data);
        return { id: 77, status: data.status };
      },
    },
    order: {
      findUnique: async () => ({
        id: 42,
        serviceType: "DINE_IN",
        status: "OPEN",
        orderItems: [{ quantity: 1, cancelledQuantity: 0, unitPrice: 50_000 }],
        eventSurcharges: [],
        roomRentals: [],
      }),
      updateMany: async () => {
        throw new Error("simulated post-confirmation order update failure");
      },
    },
    paymentAllocation: {
      findMany: async () => [],
    },
    auditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        audits.push(data);
        return data;
      },
    },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof tx) => Promise<unknown>) => {
      txCount += 1;
      return work(tx);
    },
  });

  const rawBody = JSON.stringify({
    id: 1,
    referenceCode: "FT_POST_FAIL_01",
    transferType: "in",
    transferAmount: 50_000,
    code: null,
    content: "MBVCB.1.DH042.CT",
  });
  const signed = signSePayPayload(rawBody);
  const result = await ingestPaymentWebhook({
    rawBody: signed.rawBody,
    signatureHeader: signed.signature,
    timestampHeader: signed.timestamp,
    paymentConfig: {
      qrTtlSeconds: 900,
      webhookSecret: TEST_WEBHOOK_SECRET,
      webhookMaxDriftSeconds: 300,
    },
  });
  assert.deepEqual(result, { outcome: "reconciliation" });
  assert.equal(txCount, 3);
  assert.equal(intentUpdates.length, 3);
  assert.equal(intentUpdates[0].status, "RECONCILIATION_REQUIRED");
  assert.equal(intentUpdates[0].bankReference, "FT_POST_FAIL_01");
  assert.equal(intentUpdates[0].receivedInShiftId, 3);
  assert.equal(intentUpdates[1].status, "SUCCEEDED");
  assert.match(String(intentUpdates[2].reconciliationNote), /settlement update failed/);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "PAYMENT_MISMATCH");
  assert.deepEqual(audits[0].details, {
    reasonCode: "POST_CONFIRMATION_UPDATE_FAILED",
    transactionId: 77,
    amount: 50_000,
  });
});

test("reconcilePaymentTransaction rejects a PAID target order with ORDER_ALREADY_PAID before any write", async (context) => {
  context.after(disconnectDatabase);
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const writes: string[] = [];
  const auth = fakeAuthTx(staff(["refunds.approve"])).tx;
  const tx = {
    ...auth,
    $queryRaw: (query: TemplateStringsArray | { sql: string }) => {
      const sql = "sql" in query ? query.sql : query.join("?");
      if (sql.includes("cashier_shifts")) return Promise.resolve([{ id: 3 }]);
      if (sql.includes("payment_transactions")) {
        return Promise.resolve([
          {
            id: 55n,
            receivedInShiftId: 3n,
            kind: "COLLECTION",
            method: "BANK_TRANSFER",
            amount: 50_000n,
            status: "RECONCILIATION_REQUIRED",
            targetOrderId: 42n,
            bankReference: "FT_RECON_PAID_01",
            expiresAt: null,
          },
        ]);
      }
      if (sql.includes("FROM orders")) {
        return Promise.resolve([{ id: 42n, status: "PAID" }]);
      }
      if (sql.includes("auth_sessions")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    },
    cashierShift: {
      findUnique: async () => ({
        id: 3,
        employeeId: 2,
        previousShiftId: null,
        openedAt: CHECKED_IN,
        closedAt: null,
        openingCashAdjustment: 0,
        countedCash: null,
        explanation: null,
      }),
    },
    paymentAllocation: {
      count: async () => 0,
      findMany: async () => [],
    },
    order: {
      findUnique: async () => ({
        id: 42,
        serviceType: "DINE_IN",
        status: "PAID",
        orderItems: [{ quantity: 1, cancelledQuantity: 0, unitPrice: 50_000 }],
        eventSurcharges: [],
        roomRentals: [],
      }),
      updateMany: async () => {
        writes.push("order.updateMany");
        return { count: 1 };
      },
    },
    roomRental: {
      findMany: async () => [],
    },
    paymentTransaction: {
      update: async () => {
        writes.push("paymentTransaction.update");
        return {};
      },
    },
    auditLog: {
      create: async () => {
        writes.push("auditLog.create");
        return {};
      },
    },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof tx) => Promise<unknown>) =>
      work(tx),
  });

  await assert.rejects(
    reconcilePaymentTransaction("session-token", 55, {
      reconciliationNote: "Match paid order",
      allocations: [{ orderId: 42, amount: 50_000 }],
    }),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 409 &&
      error.code === "ORDER_ALREADY_PAID",
  );
  assert.deepEqual(writes, []);
});

test("ingestPaymentWebhook acknowledges a signed outgoing transfer with empty incoming fields without database access", async (context) => {
  context.after(disconnectDatabase);
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: () => {
      throw new Error("database must not be accessed");
    },
  });
  const signed = signSePayPayload(
    JSON.stringify({
      id: 3,
      referenceCode: "",
      transferType: "out",
      transferAmount: 0,
    }),
  );
  const result = await ingestPaymentWebhook({
    rawBody: signed.rawBody,
    signatureHeader: signed.signature,
    timestampHeader: signed.timestamp,
    paymentConfig: {
      qrTtlSeconds: 900,
      webhookSecret: TEST_WEBHOOK_SECRET,
      webhookMaxDriftSeconds: 300,
    },
  });
  assert.deepEqual(result, { outcome: "ignored" });
});

test("extractPaymentReferenceFromWebhook parses intent-bound memos and falls back to plain order codes", () => {
  assert.equal(formatQrIntentTransferContent(42, 91), "DH042T91");
  assert.deepEqual(
    extractPaymentReferenceFromWebhook({
      code: null,
      content: "MBVCB.123456.DH042T91.CT tu KH",
    }),
    { orderId: 42, intentId: 91 },
  );
  assert.deepEqual(
    extractPaymentReferenceFromWebhook({
      code: "dh-007-t101",
      content: "",
    }),
    { orderId: 7, intentId: 101 },
  );
  assert.deepEqual(
    extractPaymentReferenceFromWebhook({
      code: null,
      content: "DH042T91 and DH042T92",
    }),
    { orderId: null, intentId: null },
  );
  assert.deepEqual(
    extractPaymentReferenceFromWebhook({
      code: null,
      content: "MBVCB.123456.DH042.CT tu KH",
    }),
    { orderId: 42, intentId: null },
  );
});

test("ingestPaymentWebhook routes an expired intent memo to reconciliation instead of confirming a newer replacement intent", async (context) => {
  context.after(disconnectDatabase);
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const nowMs = Date.parse("2026-12-22T07:00:00.000Z");
  const captured: {
    updatedIntent: boolean;
    reconciliation: Record<string, unknown> | null;
    auditDetails: Record<string, unknown> | null;
  } = {
    updatedIntent: false,
    reconciliation: null,
    auditDetails: null,
  };
  const tx = {
    $queryRaw: async () => [{ id: 3 }],
    cashierShift: {
      findUnique: async () => ({
        id: 3,
        employeeId: 1,
        openedAt: new Date("2026-12-22T01:00:00.000Z"),
        closedAt: null,
      }),
    },
    roomRental: {
      findMany: async () => [],
    },
    paymentTransaction: {
      findUnique: async () => null,
      findMany: async () => [
        {
          id: 91,
          amount: 50_000,
          expiresAt: new Date("2026-12-22T06:55:00.000Z"),
          receivedInShiftId: 3,
        },
        {
          id: 92,
          amount: 50_000,
          expiresAt: new Date("2026-12-22T07:15:00.000Z"),
          receivedInShiftId: 3,
        },
      ],
      update: async () => {
        captured.updatedIntent = true;
        return { id: 92, status: "SUCCEEDED" };
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        captured.reconciliation = data;
        return { id: 501, status: "RECONCILIATION_REQUIRED" };
      },
    },
    order: {
      findUnique: async () => ({
        id: 42,
        serviceType: "TAKEAWAY",
        status: "OPEN",
        orderItems: [{ quantity: 1, cancelledQuantity: 0, unitPrice: 50_000 }],
        eventSurcharges: [],
        roomRentals: [],
      }),
    },
    paymentAllocation: { findMany: async () => [] },
    auditLog: {
      create: async ({ data }: { data: { details: Record<string, unknown> } }) => {
        captured.auditDetails = data.details;
        return {};
      },
    },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof tx) => Promise<unknown>) =>
      work(tx),
  });

  const signed = signSePayPayload(
    JSON.stringify({
      id: 400,
      referenceCode: "FT_EXPIRED_BOUND_91",
      transferType: "in",
      transferAmount: 50_000,
      code: null,
      content: "MBVCB.999.DH042T91.CT",
    }),
    { timestamp: Math.floor(nowMs / 1000) },
  );
  const result = await ingestPaymentWebhook({
    rawBody: signed.rawBody,
    signatureHeader: signed.signature,
    timestampHeader: signed.timestamp,
    paymentConfig: {
      qrTtlSeconds: 900,
      webhookSecret: TEST_WEBHOOK_SECRET,
      webhookMaxDriftSeconds: 300,
    },
    nowMs,
  });
  assert.deepEqual(result, { outcome: "reconciliation" });
  assert.equal(captured.updatedIntent, false);
  assert.equal(captured.reconciliation?.status, "RECONCILIATION_REQUIRED");
  assert.equal(captured.auditDetails?.reasonCode, "INTENT_EXPIRED");
});

test("ingestPaymentWebhook locks the intent and order before recording between-shifts matches for reconciliation", async (context) => {
  context.after(disconnectDatabase);
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const nowMs = Date.parse("2026-12-22T07:00:00.000Z");
  const lockQueries: string[] = [];
  const captured: {
    reconciliation: Record<string, unknown> | null;
    auditDetails: Record<string, unknown> | null;
  } = { reconciliation: null, auditDetails: null };
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray | { strings?: readonly string[] }) => {
      let text: string;
      if (Array.isArray(sql)) {
        text = sql.join(" ");
      } else if ("strings" in sql && sql.strings) {
        text = sql.strings.join(" ");
      } else {
        text = String(sql);
      }
      lockQueries.push(text);
      if (text.includes("FROM cashier_shifts")) return [];
      if (text.includes("FROM payment_transactions")) {
        return [
          {
            id: 91,
            receivedInShiftId: 3,
            kind: "COLLECTION",
            method: "BANK_TRANSFER",
            amount: 50_000,
            status: "PENDING",
            bankReference: null,
            targetOrderId: 42,
            expiresAt: new Date("2026-12-22T07:15:00.000Z"),
          },
        ];
      }
      if (text.includes("FROM room_rentals")) return [{ id: 12 }, { id: 19 }];
      if (text.includes("FROM orders")) return [{ id: 42, status: "OPEN" }];
      return [];
    },
    roomRental: {
      findMany: async () => [{ id: 19 }, { id: 12 }],
    },
    paymentTransaction: {
      findUnique: async () => null,
      findMany: async () => [
        {
          id: 91,
          amount: 50_000,
          expiresAt: new Date("2026-12-22T07:15:00.000Z"),
          receivedInShiftId: 3,
        },
      ],
      update: async ({ data }: { data: Record<string, unknown> }) => {
        captured.reconciliation = data;
        return { id: 91, status: "RECONCILIATION_REQUIRED" };
      },
    },
    order: {
      findUnique: async () => ({
        id: 42,
        serviceType: "STUDY_ROOM",
        status: "OPEN",
        orderItems: [],
        eventSurcharges: [],
        roomRentals: [
          {
            id: 12,
            roomId: 1,
            amount: 50_000,
            checkedInAt: new Date("2026-12-22T05:00:00.000Z"),
            checkedOutAt: new Date("2026-12-22T06:00:00.000Z"),
            room: { code: "R1", name: "Room 1" },
          },
        ],
      }),
    },
    paymentAllocation: { findMany: async () => [] },
    auditLog: {
      create: async ({ data }: { data: { details: Record<string, unknown> } }) => {
        captured.auditDetails = data.details;
        return {};
      },
    },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof tx) => Promise<unknown>) =>
      work(tx),
  });

  const signed = signSePayPayload(
    JSON.stringify({
      id: 401,
      referenceCode: "FT_BETWEEN_SHIFTS_91",
      transferType: "in",
      transferAmount: 50_000,
      code: null,
      content: "MBVCB.999.DH042T91.CT",
    }),
    { timestamp: Math.floor(nowMs / 1000) },
  );
  const result = await ingestPaymentWebhook({
    rawBody: signed.rawBody,
    signatureHeader: signed.signature,
    timestampHeader: signed.timestamp,
    paymentConfig: {
      qrTtlSeconds: 900,
      webhookSecret: TEST_WEBHOOK_SECRET,
      webhookMaxDriftSeconds: 300,
    },
    nowMs,
  });
  assert.deepEqual(result, { outcome: "reconciliation" });
  const intentLockIndex = lockQueries.findIndex((q) => q.includes("FROM payment_transactions"));
  const orderLockIndex = lockQueries.findIndex((q) => q.includes("FROM orders"));
  assert.ok(intentLockIndex >= 0 && orderLockIndex > intentLockIndex);
  assert.equal(captured.reconciliation?.status, "RECONCILIATION_REQUIRED");
  assert.equal(captured.reconciliation?.receivedInShiftId, null);
  assert.equal(captured.auditDetails?.reasonCode, "SHIFT_NOT_OPEN");
});
