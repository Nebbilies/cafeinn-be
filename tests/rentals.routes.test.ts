import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_SIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import {
  RENTAL_ALLOWED_ACTIONS,
  RENTAL_CHECK_IN_TYPES,
  RENTAL_END_REASONS,
  RENTAL_ORDER_STATUSES,
  RENTAL_READY_BLOCKERS,
  RENTALS_MANAGE_PERMISSION,
  ROOM_RENTAL_STATUSES,
} from "../src/modules/rentals/rentals.constants.ts";
import {
  expectInvalidIds,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
  sortedKeys,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const rentalsPath = "/api/v1/room-rentals";
const cookie = "cafeinn_session=" + "a".repeat(64);
const badIds = ["0", "-1", "abc", "1.5", String(MAX_SIGNED_INT + 1)];

test("rental routes require a staff session", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [["GET", `${rentalsPath}/1`]]);
});

test("rental detail rejects invalid IDs with 400 INVALID_INPUT", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    badIds,
    [{ path: (id) => `${rentalsPath}/${id}`, method: "GET" }],
    { cookie },
  );
});

test("OpenAPI documents GET /api/v1/room-rentals/{id} with RoomRental DTO and staff security", async (context) => {
  const base = await serve(createApp(), context);
  const response = await fetch(`${base}/api-docs.json`);
  assert.equal(response.status, 200);
  const document = (await response.json()) as {
    paths: Record<
      string,
      {
        get: {
          description?: string;
          responses: Record<
            string,
            {
              description?: string;
              content?: {
                "application/json"?: {
                  schema?: {
                    properties?: Record<
                      string,
                      {
                        enum?: string[];
                        items?: { enum?: string[] };
                        properties?: Record<string, unknown>;
                      }
                    >;
                  };
                };
              };
            }
          >;
        };
      }
    >;
  };

  const operation = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}",
    ["get"],
  ).get;
  assert.match(operation.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  for (const status of ["200", "400", "401", "403", "404", "500"]) {
    assert.ok(operation.responses[status], status);
  }
  const schema =
    operation.responses["200"]?.content?.["application/json"]?.schema;
  assert.ok(schema?.properties);
  assert.deepEqual(sortedKeys(schema.properties), [
    "allowedActions",
    "billing",
    "booking",
    "checkedInAt",
    "checkedOutAt",
    "checkInType",
    "contactName",
    "endReason",
    "estimatedAmount",
    "expectedCheckoutAt",
    "guestCount",
    "id",
    "movedFromRentalId",
    "movedToRentalId",
    "order",
    "overstay",
    "phone",
    "readyBlockers",
    "room",
    "snapshot",
    "status",
  ]);
  assert.deepEqual(schema.properties.checkInType?.enum, [...RENTAL_CHECK_IN_TYPES]);
  assert.deepEqual(schema.properties.status?.enum, [...ROOM_RENTAL_STATUSES]);
  assert.deepEqual(schema.properties.endReason?.enum, [...RENTAL_END_REASONS]);
  assert.deepEqual(schema.properties.readyBlockers?.items?.enum, [...RENTAL_READY_BLOCKERS]);
  assert.deepEqual(schema.properties.allowedActions?.items?.enum, [...RENTAL_ALLOWED_ACTIONS]);

  const rawOrder = schema.properties.order as {
    properties?: Record<string, { enum?: string[] }>;
    anyOf?: { type?: string; properties?: Record<string, { enum?: string[] }> }[];
  };
  const orderSchema =
    rawOrder.properties !== undefined
      ? rawOrder
      : rawOrder.anyOf?.find((variant) => variant.type === "object");
  assert.ok(orderSchema?.properties, "order schema properties");
  assert.deepEqual(sortedKeys(orderSchema.properties), [
    "code",
    "id",
    "itemsAmount",
    "paidAmount",
    "roomCharge",
    "status",
    "total",
  ]);
  assert.deepEqual(orderSchema.properties.status?.enum, [...RENTAL_ORDER_STATUSES]);
});
