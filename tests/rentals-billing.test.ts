import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/common/api-error.ts";
import {
  billRental,
  carryOverSnapshot,
  deriveAllowedActions,
  deriveReadyBlockers,
  deriveRentalEndReason,
  deriveRentalStatus,
  estimateRentalAmount,
  isOnHalfHourGrid,
  isRentalOverstay,
  rentalClosingInstant,
  type ReadyBlockerOrder,
  type RentalSnapshot,
} from "../src/modules/rentals/rentals.billing.ts";

const defaultSnapshot: RentalSnapshot = {
  hourlyRate: 80_000,
  minimumDurationMinutes: 60,
  roundingBlockMinutes: 15,
};

function vn(time: string, date = "2026-12-20"): Date {
  return new Date(`${date}T${time}+07:00`);
}

test("billRental matches the BL-057 checkout billing matrix (E1-E8 and seconds edges)", () => {
  const cases: {
    name: string;
    checkedInAt: Date;
    checkedOutAt: Date;
    snapshot?: RentalSnapshot;
    endReason?: "CHECKED_OUT" | "MOVED";
    expected: { actualMinutes: number; billableMinutes: number; amount: number };
  }[] = [
    {
      name: "E1 below minimum applies minimum duration",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("14:40:00"),
      expected: { actualMinutes: 40, billableMinutes: 60, amount: 80_000 },
    },
    {
      name: "E2 61 minutes rounds up to next 15-minute block",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("15:01:00"),
      expected: { actualMinutes: 61, billableMinutes: 75, amount: 100_000 },
    },
    {
      name: "E3 exact block does not round up",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("15:30:00"),
      expected: { actualMinutes: 90, billableMinutes: 90, amount: 120_000 },
    },
    {
      name: "E4 2 hours exact",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("16:00:00"),
      expected: { actualMinutes: 120, billableMinutes: 120, amount: 160_000 },
    },
    {
      name: "E5 trailing seconds are dropped before rounding",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("15:00:40"),
      expected: { actualMinutes: 60, billableMinutes: 60, amount: 80_000 },
    },
    {
      name: "59 seconds past check-in drops to 0 actual minutes (CHECKED_OUT applies minimum)",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("14:00:59"),
      expected: { actualMinutes: 0, billableMinutes: 60, amount: 80_000 },
    },
    {
      name: "59 seconds past check-in on MOVED bills 0 minutes and 0 dong",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("14:00:59"),
      endReason: "MOVED",
      expected: { actualMinutes: 0, billableMinutes: 0, amount: 0 },
    },
    {
      name: "E6 minimum not divisible by rounding block applies max before ceil",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("14:30:00"),
      snapshot: { hourlyRate: 80_000, minimumDurationMinutes: 50, roundingBlockMinutes: 15 },
      expected: { actualMinutes: 30, billableMinutes: 60, amount: 80_000 },
    },
    {
      name: "E7 non-divisible hourly rate rounds down at .25",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("15:15:00"),
      snapshot: { hourlyRate: 33_333, minimumDurationMinutes: 60, roundingBlockMinutes: 15 },
      expected: { actualMinutes: 75, billableMinutes: 75, amount: 41_666 },
    },
    {
      name: "E8 non-divisible hourly rate rounds up at .75 once on the total",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("15:45:00"),
      snapshot: { hourlyRate: 33_333, minimumDurationMinutes: 60, roundingBlockMinutes: 15 },
      expected: { actualMinutes: 105, billableMinutes: 105, amount: 58_333 },
    },
    {
      name: "exact .5 dong rounds half up",
      checkedInAt: vn("14:00:00"),
      checkedOutAt: vn("14:30:00"),
      snapshot: { hourlyRate: 1, minimumDurationMinutes: 1, roundingBlockMinutes: 30 },
      expected: { actualMinutes: 30, billableMinutes: 30, amount: 1 },
    },
  ];

  for (const row of cases) {
    assert.deepEqual(
      billRental({
        checkedInAt: row.checkedInAt,
        checkedOutAt: row.checkedOutAt,
        snapshot: row.snapshot ?? defaultSnapshot,
        endReason: row.endReason ?? "CHECKED_OUT",
      }),
      row.expected,
      row.name,
    );
  }
});

test("billRental rejects checkout at or before check-in with 409 CHECKOUT_FAILED", () => {
  for (const [label, out] of [
    ["equal", vn("14:00:00")],
    ["earlier", vn("13:59:59")],
    ["invalid date", new Date(Number.NaN)],
  ] as const) {
    assert.throws(
      () =>
        billRental({
          checkedInAt: vn("14:00:00"),
          checkedOutAt: out,
          snapshot: defaultSnapshot,
          endReason: "CHECKED_OUT",
        }),
      (error) => error instanceof ApiError && error.status === 409 && error.code === "CHECKOUT_FAILED",
      label,
    );
  }
});

test("transfer minimum carryover matches 1-hop and 2-hop examples (E11-E13)", () => {
  // E11: P01 14:00 -> P02 14:20 -> out 16:10
  const e11A = billRental({
    checkedInAt: vn("14:00:00"),
    checkedOutAt: vn("14:20:00"),
    snapshot: defaultSnapshot,
    endReason: "MOVED",
  });
  assert.deepEqual(e11A, { actualMinutes: 20, billableMinutes: 30, amount: 40_000 });
  const e11BSnapshot = carryOverSnapshot(defaultSnapshot, e11A);
  assert.deepEqual(e11BSnapshot, {
    hourlyRate: 80_000,
    minimumDurationMinutes: 30,
    roundingBlockMinutes: 15,
  });
  const e11B = billRental({
    checkedInAt: vn("14:20:00"),
    checkedOutAt: vn("16:10:00"),
    snapshot: e11BSnapshot,
    endReason: "CHECKED_OUT",
  });
  assert.deepEqual(e11B, { actualMinutes: 110, billableMinutes: 120, amount: 160_000 });

  // E12: P01 14:00 -> P02 15:50 -> out 16:00 (remaining minimum floored at 0)
  const e12A = billRental({
    checkedInAt: vn("14:00:00"),
    checkedOutAt: vn("15:50:00"),
    snapshot: defaultSnapshot,
    endReason: "MOVED",
  });
  assert.deepEqual(e12A, { actualMinutes: 110, billableMinutes: 120, amount: 160_000 });
  const e12BSnapshot = carryOverSnapshot(defaultSnapshot, e12A);
  assert.equal(e12BSnapshot.minimumDurationMinutes, 0);
  const e12B = billRental({
    checkedInAt: vn("15:50:00"),
    checkedOutAt: vn("16:00:00"),
    snapshot: e12BSnapshot,
    endReason: "CHECKED_OUT",
  });
  assert.deepEqual(e12B, { actualMinutes: 10, billableMinutes: 15, amount: 20_000 });

  // E13: 2-hop P01 14:00 -> P02 14:20 -> P03 14:40 -> out 15:30
  const e13A = billRental({
    checkedInAt: vn("14:00:00"),
    checkedOutAt: vn("14:20:00"),
    snapshot: defaultSnapshot,
    endReason: "MOVED",
  });
  const e13BSnapshot = carryOverSnapshot(defaultSnapshot, e13A);
  const e13B = billRental({
    checkedInAt: vn("14:20:00"),
    checkedOutAt: vn("14:40:00"),
    snapshot: e13BSnapshot,
    endReason: "MOVED",
  });
  const e13CSnapshot = carryOverSnapshot(e13BSnapshot, e13B);
  assert.deepEqual(e13CSnapshot, {
    hourlyRate: 80_000,
    minimumDurationMinutes: 0,
    roundingBlockMinutes: 15,
  });
  const e13C = billRental({
    checkedInAt: vn("14:40:00"),
    checkedOutAt: vn("15:30:00"),
    snapshot: e13CSnapshot,
    endReason: "CHECKED_OUT",
  });
  assert.deepEqual(e13A, { actualMinutes: 20, billableMinutes: 30, amount: 40_000 });
  assert.deepEqual(e13B, { actualMinutes: 20, billableMinutes: 30, amount: 40_000 });
  assert.deepEqual(e13C, { actualMinutes: 50, billableMinutes: 60, amount: 80_000 });
});

test("estimateRentalAmount uses max(expectedCheckoutAt, now)", () => {
  assert.equal(
    estimateRentalAmount(defaultSnapshot, vn("14:00:00"), vn("15:00:00"), vn("14:30:00")),
    80_000,
  );
  assert.equal(
    estimateRentalAmount(defaultSnapshot, vn("14:00:00"), vn("15:00:00"), vn("15:30:00")),
    120_000,
  );
});

test("derived status, endReason, overstay, readyBlockers, and allowedActions", () => {
  assert.equal(deriveRentalStatus({ checkedOutAt: null, readyConfirmedAt: null }), "IN_USE");
  assert.equal(
    deriveRentalStatus({ checkedOutAt: vn("15:00:00"), readyConfirmedAt: null }),
    "CHECKED_OUT",
  );
  assert.equal(
    deriveRentalStatus({ checkedOutAt: vn("15:00:00"), readyConfirmedAt: vn("15:10:00") }),
    "COMPLETED",
  );

  assert.equal(deriveRentalEndReason({ checkedOutAt: null, movedToRentalId: null }), null);
  assert.equal(
    deriveRentalEndReason({ checkedOutAt: vn("15:00:00"), movedToRentalId: null }),
    "CHECKED_OUT",
  );
  assert.equal(
    deriveRentalEndReason({ checkedOutAt: vn("15:00:00"), movedToRentalId: 22 }),
    "MOVED",
  );

  assert.equal(
    isRentalOverstay({ status: "IN_USE", expectedCheckoutAt: vn("15:00:00"), now: vn("15:00:00") }),
    false,
  );
  assert.equal(
    isRentalOverstay({ status: "IN_USE", expectedCheckoutAt: vn("15:00:00"), now: vn("15:00:01") }),
    true,
  );
  assert.equal(
    isRentalOverstay({
      status: "CHECKED_OUT",
      expectedCheckoutAt: vn("15:00:00"),
      now: vn("16:00:00"),
    }),
    false,
  );

  const paidPreparedOrder: ReadyBlockerOrder = {
    status: "PAID",
    dueAmount: 0,
    items: [{ quantity: 2, preparedQuantity: 1, cancelledQuantity: 1 }],
  };
  const unpaidPendingOrder: ReadyBlockerOrder = {
    status: "OPEN",
    dueAmount: 10_000,
    items: [{ quantity: 2, preparedQuantity: 1, cancelledQuantity: 0 }],
  };
  const cancelledOrder: ReadyBlockerOrder = {
    status: "CANCELLED",
    dueAmount: 50_000,
    items: [{ quantity: 3, preparedQuantity: 0, cancelledQuantity: 0 }],
  };

  assert.deepEqual(
    deriveReadyBlockers({ status: "CHECKED_OUT", endReason: "CHECKED_OUT", chainOrders: [] }),
    ["ORDER_UNPAID"],
  );
  assert.deepEqual(
    deriveReadyBlockers({
      status: "CHECKED_OUT",
      endReason: "CHECKED_OUT",
      chainOrders: [cancelledOrder],
    }),
    ["ORDER_UNPAID"],
  );
  assert.deepEqual(
    deriveReadyBlockers({
      status: "CHECKED_OUT",
      endReason: "CHECKED_OUT",
      chainOrders: [paidPreparedOrder, unpaidPendingOrder],
    }),
    ["ORDER_UNPAID", "ITEMS_PENDING"],
  );
  assert.deepEqual(
    deriveReadyBlockers({
      status: "CHECKED_OUT",
      endReason: "CHECKED_OUT",
      chainOrders: [paidPreparedOrder, cancelledOrder],
    }),
    [],
  );
  assert.deepEqual(
    deriveReadyBlockers({
      status: "CHECKED_OUT",
      endReason: "MOVED",
      chainOrders: [unpaidPendingOrder],
    }),
    [],
  );
  assert.deepEqual(
    deriveReadyBlockers({
      status: "IN_USE",
      endReason: null,
      chainOrders: [unpaidPendingOrder],
    }),
    [],
  );

  assert.deepEqual(
    deriveAllowedActions({
      status: "IN_USE",
      endReason: null,
      readyBlockers: [],
      canExtend: true,
      canMove: true,
    }),
    ["EXTEND", "MOVE", "CHECK_OUT"],
  );
  assert.deepEqual(
    deriveAllowedActions({
      status: "IN_USE",
      endReason: null,
      readyBlockers: [],
      canExtend: false,
      canMove: false,
    }),
    ["CHECK_OUT"],
  );
  assert.deepEqual(
    deriveAllowedActions({
      status: "CHECKED_OUT",
      endReason: "MOVED",
      readyBlockers: [],
      canExtend: false,
      canMove: false,
    }),
    ["CONFIRM_READY"],
  );
  assert.deepEqual(
    deriveAllowedActions({
      status: "CHECKED_OUT",
      endReason: "CHECKED_OUT",
      readyBlockers: ["ORDER_UNPAID"],
      canExtend: false,
      canMove: false,
    }),
    ["CHECK_OUT"],
  );
  assert.deepEqual(
    deriveAllowedActions({
      status: "CHECKED_OUT",
      endReason: "CHECKED_OUT",
      readyBlockers: [],
      canExtend: false,
      canMove: false,
    }),
    ["CHECK_OUT", "CONFIRM_READY"],
  );
  assert.deepEqual(
    deriveAllowedActions({
      status: "COMPLETED",
      endReason: "CHECKED_OUT",
      readyBlockers: [],
      canExtend: false,
      canMove: false,
    }),
    [],
  );

  assert.equal(rentalClosingInstant(vn("08:15:00")).toISOString(), vn("23:00:00").toISOString());
  assert.equal(isOnHalfHourGrid(vn("14:30:00")), true);
  assert.equal(isOnHalfHourGrid(vn("14:15:00")), false);
});
