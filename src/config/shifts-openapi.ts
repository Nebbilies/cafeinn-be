import { z } from "zod";
import { SHIFTS_MANAGE_PERMISSION } from "../modules/shifts/constants/shifts.constants.ts";
import { openShiftSchema, shiftOutput } from "../modules/shifts/shifts.schema.ts";

const error = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string() }),
});

const responses = {
  "201": {
    description: "The cashier shift is open and owns the drawer.",
    content: {
      "application/json": {
        schema: z.toJSONSchema(shiftOutput, { target: "openapi-3.0", io: "output" }),
      },
    },
  },
  "400": {
    description:
      "INVALID_INPUT. The opening cash adjustment is negative, not a whole number, or outside 0..2147483647.",
    content: { "application/json": { schema: z.toJSONSchema(error, { target: "openapi-3.0", io: "output" }) } },
  },
  "401": {
    description: "SESSION_REQUIRED. Missing or expired staff session.",
    content: { "application/json": { schema: z.toJSONSchema(error, { target: "openapi-3.0", io: "output" }) } },
  },
  "403": {
    description: `FORBIDDEN requires ${SHIFTS_MANAGE_PERMISSION}. ORIGIN_REJECTED rejects foreign-origin writes.`,
    content: { "application/json": { schema: z.toJSONSchema(error, { target: "openapi-3.0", io: "output" }) } },
  },
  "409": {
    description:
      "SHIFT_ALREADY_OPEN when a shift is already open or a racing open commits first. SHIFT_WRITE_CONFLICT when the drawer write lock cannot be acquired in time.",
    content: { "application/json": { schema: z.toJSONSchema(error, { target: "openapi-3.0", io: "output" }) } },
  },
  "500": {
    description: "INTERNAL_ERROR. Details are withheld.",
    content: { "application/json": { schema: z.toJSONSchema(error, { target: "openapi-3.0", io: "output" }) } },
  },
} as const;

export const shiftPaths = {
  "/api/v1/shifts/open": {
    post: {
      tags: ["Shifts"],
      summary: "Open a cashier shift",
      description:
        `Opens the single cashier shift with the acting employee as the responsible cashier. ` +
        `The drawer starts from the latest closed shift's counted cash plus the non-negative opening cash adjustment, ` +
        `or from zero plus the adjustment on the first shift ever. Opening links the predecessor through previousShiftId, ` +
        `records the adjustment as a non-revenue drawer movement, and copies no orders or prior collections. ` +
        `Requires ${SHIFTS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: z.toJSONSchema(openShiftSchema, { target: "openapi-3.0", io: "input" }),
          },
        },
      },
      responses,
    },
  },
};
