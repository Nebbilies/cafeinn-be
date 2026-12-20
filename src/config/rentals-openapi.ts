import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { RENTALS_MANAGE_PERMISSION } from "../modules/rentals/rentals.constants.ts";
import { walkInCheckIn } from "../modules/rentals/rentals.check-in.schema.ts";
import { roomRentalExtension } from "../modules/rentals/rentals.extend.schema.ts";
import { roomRentalDto } from "../modules/rentals/rentals.schema.ts";
import { errorResponses, jsonContent } from "./openapi-helpers.ts";

export const roomRentalOutput = roomRentalDto;

const rentalIdParameter = {
  in: "path",
  name: "id",
  required: true,
  description: "Study-room rental ID.",
  schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
} as const;

const rentalDetailErrorDescriptions: Readonly<Record<number, string>> = {
  400: "Invalid rental identifier (INVALID_INPUT).",
  401: "Authentication session required or expired (SESSION_REQUIRED).",
  403: `Missing ${RENTALS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: "Study-room rental not found (RENTAL_NOT_FOUND).",
  500: "Internal server error (INTERNAL_ERROR).",
};

const walkInErrorDescriptions: Readonly<Record<number, string>> = {
  400: "Invalid body (INVALID_INPUT), or an expected checkout that is not strictly after now, not on the 30-minute grid, or outside today's 07:00-23:00 opening hours (INVALID_TIME_RANGE).",
  401: "Authentication session required or expired (SESSION_REQUIRED).",
  403: `Foreign origin (ORIGIN_REJECTED), or missing ${RENTALS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: "Study room not found or already soft-deleted (ROOM_NOT_FOUND).",
  409: "No open cashier shift (SHIFT_NOT_OPEN), an active rental still in the room (ROOM_OCCUPIED), a checked-out stay not yet confirmed ready (ROOM_NOT_READY), a guest count above room capacity (ROOM_CAPACITY_EXCEEDED), or an overlapping booking or rental (SLOT_CONFLICT).",
  422: "Study room is not ACTIVE, for example in maintenance (ROOM_UNAVAILABLE).",
  500: "Internal server error (INTERNAL_ERROR).",
};

const rentalExtensionErrorDescriptions: Readonly<Record<number, string>> = {
  400:
    "Invalid rental identifier or request body (INVALID_INPUT), or the expected checkout is " +
    "not strictly after now, not on a 30-minute grid boundary, or after 23:00 Asia/Ho_Chi_Minh " +
    "on the rental's check-in date (INVALID_EXTENSION).",
  401: "Authentication session required or expired (SESSION_REQUIRED).",
  403:
    `Missing ${RENTALS_MANAGE_PERMISSION} permission (FORBIDDEN), or an untrusted request ` +
    "origin was rejected before authentication (ORIGIN_REJECTED).",
  404: "Study-room rental not found (RENTAL_NOT_FOUND).",
  409:
    "The rental is already checked out or completed (RENTAL_NOT_IN_USE), or the new interval " +
    "overlaps a held booking or another rental on the room (SLOT_CONFLICT).",
  500: "Internal server error (INTERNAL_ERROR).",
};

export const rentalPaths = {
  "/api/v1/room-rentals": {
    post: {
      tags: ["Rentals"],
      summary: "Start a walk-in study-room rental",
      description:
        `Starts a study-room stay without a booking. The server records its own check-in instant and snapshots the room's ` +
        `\`hourlyRate\`, \`minimumDurationMinutes\`, and effective rounding step; later room or policy edits never change this stay. ` +
        `The contact name and phone are required, the guest count must fit the room capacity, and \`expectedCheckoutAt\` must be ` +
        `strictly after now, on the 30-minute grid, and no later than today's 23:00 Asia/Ho_Chi_Minh closing time while the cafe is open. ` +
        `The room must be \`ACTIVE\` with no active or unready stay and a free schedule over \`[now, expectedCheckoutAt)\`; the same-guest ` +
        `booking rule does not apply. Requires an open cashier shift and ${RENTALS_MANAGE_PERMISSION}. No order is created at check-in; ` +
        `ordering, transfer, and checkout open the room-charge order later. A foreign origin is rejected with 403 ORIGIN_REJECTED.`,
      security: [{ staffCookie: [] }],
      requestBody: {
        required: true,
        content: jsonContent(walkInCheckIn, "input"),
      },
      responses: {
        "201": {
          description:
            "The created IN_USE rental with its snapshot and server-computed check-in instant.",
          content: jsonContent(roomRentalOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 422, 500], walkInErrorDescriptions),
      },
    },
  },
  "/api/v1/room-rentals/{id}": {
    get: {
      tags: ["Rentals"],
      summary: "Get study-room rental detail",
      description:
        `Returns one study-room rental with its check-in price snapshot, derived lifecycle status ` +
        `(\`IN_USE\`, \`CHECKED_OUT\`, or \`COMPLETED\`), end reason (\`CHECKED_OUT\`, \`MOVED\`, or \`null\`), ` +
        `transfer chain links (\`movedFromRentalId\`, \`movedToRentalId\`), overstay flag, estimated or final billing, ` +
        `linked room-charge order summary, readiness blockers (\`ORDER_UNPAID\`, \`ITEMS_PENDING\`; empty for \`MOVED\` rentals), ` +
        `and server-computed \`allowedActions\`. Requires ${RENTALS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [rentalIdParameter],
      responses: {
        "200": {
          description: "Study-room rental detail.",
          content: jsonContent(roomRentalOutput),
        },
        ...errorResponses([400, 401, 403, 404, 500], rentalDetailErrorDescriptions),
      },
    },
  },
  "/api/v1/room-rentals/{id}/extend": {
    post: {
      tags: ["Rentals"],
      summary: "Adjust an active study-room rental's expected checkout",
      description:
        "Extends or shortens an `IN_USE` study-room rental's `expectedCheckoutAt` in 30-minute " +
        "grid steps. The target must be strictly after the server time and no later than 23:00 " +
        "(`Asia/Ho_Chi_Minh`) on the rental's check-in date. Re-checks `[now, expectedCheckoutAt)` " +
        "under row locks against effective `HELD` bookings and other active or unready rentals on " +
        "the same room, excluding this rental; touching boundaries are allowed. Preserves " +
        "`checkedInAt`, the check-in price snapshot, and order totals, and writes a `ROOM_EXTENDED` " +
        `audit entry with the old and new expected checkout and optional trimmed reason. Requires ${RENTALS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [rentalIdParameter],
      requestBody: {
        required: true,
        content: jsonContent(roomRentalExtension, "input"),
      },
      responses: {
        "200": {
          description: "Updated study-room rental detail.",
          content: jsonContent(roomRentalOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], rentalExtensionErrorDescriptions),
      },
    },
  },
};
