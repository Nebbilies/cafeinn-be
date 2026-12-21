import { z } from "zod";
import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import {
  RENTAL_READY_BLOCKERS,
  RENTALS_MANAGE_PERMISSION,
} from "../modules/rentals/rentals.constants.ts";
import { walkInCheckIn } from "../modules/rentals/rentals.check-in.schema.ts";
import { checkoutPreviewDto } from "../modules/rentals/rentals.checkout.schema.ts";
import { roomRentalExtension } from "../modules/rentals/rentals.extend.schema.ts";
import {
  MOVE_TARGET_REASONS,
  moveOptionsDto,
  moveRentalInput,
  moveRentalResultDto,
} from "../modules/rentals/rentals.move.schema.ts";
import { roomRentalDto } from "../modules/rentals/rentals.schema.ts";
import { errorResponse, errorResponses, jsonContent } from "./openapi-helpers.ts";

export const roomRentalOutput = roomRentalDto;

const moveTargetErrorResponse = z.object({
  error: errorResponse.shape.error.extend({
    reason: z.enum(MOVE_TARGET_REASONS).optional(),
  }),
});

const roomNotReadyErrorResponse = z.object({
  error: errorResponse.shape.error.extend({
    readyBlockers: z.array(z.enum(RENTAL_READY_BLOCKERS)).optional(),
  }),
});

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

const moveOptionsErrorDescriptions: Readonly<Record<number, string>> = {
  ...rentalDetailErrorDescriptions,
  409: "Rental is not in use (RENTAL_NOT_IN_USE).",
};

const moveRentalErrorDescriptions: Readonly<Record<number, string>> = {
  400: "Invalid rental identifier, invalid body, same-room target, rental charge or order total above the supported limit (INVALID_INPUT), or new expected checkout past 23:00 closing time (INVALID_TIME_RANGE).",
  401: "Authentication session required or expired (SESSION_REQUIRED).",
  403: `Foreign write origin (ORIGIN_REJECTED) or missing ${RENTALS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: "Study-room rental not found (RENTAL_NOT_FOUND).",
  409: "Rental is not in use (RENTAL_NOT_IN_USE), transfer target is unavailable (MOVE_TARGET_UNAVAILABLE with error.reason), transfer timestamp is not after check-in (CHECKOUT_FAILED), no cashier shift is open when creating a new order (SHIFT_NOT_OPEN), or concurrent transfer chain changed repeatedly (RENTAL_TRANSFER_CHANGED).",
  500: "Internal server error (INTERNAL_ERROR).",
};

const checkoutPreviewErrorDescriptions: Readonly<Record<number, string>> = {
  400: "Invalid rental identifier (INVALID_INPUT).",
  401: "Authentication session required or expired (SESSION_REQUIRED).",
  403: `Missing ${RENTALS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: "Study-room rental not found (RENTAL_NOT_FOUND).",
  409:
    "The rental is not in use (RENTAL_NOT_IN_USE), or the preview instant is not later " +
    "than the rental's check-in (CHECKOUT_FAILED).",
  500: "Internal server error (INTERNAL_ERROR).",
};

const checkOutErrorDescriptions: Readonly<Record<number, string>> = {
  400: "Invalid rental identifier, or rental charge or order total above the supported limit (INVALID_INPUT).",
  401: "Authentication session required or expired (SESSION_REQUIRED).",
  403:
    `Foreign write origin (ORIGIN_REJECTED) or missing ${RENTALS_MANAGE_PERMISSION} ` +
    "permission (FORBIDDEN).",
  404: "Study-room rental not found (RENTAL_NOT_FOUND).",
  409:
    "The checkout instant is not later than the rental's check-in (CHECKOUT_FAILED), no " +
    "cashier shift is open when a new room-charge order must be created (SHIFT_NOT_OPEN), or " +
    "the transfer chain kept changing past the bounded lock attempts (RENTAL_TRANSFER_CHANGED).",
  500: "Internal server error (INTERNAL_ERROR).",
};

const roomReadyErrorDescriptions: Readonly<Record<number, string>> = {
  400: "Invalid rental identifier (INVALID_INPUT).",
  401: "Authentication session required or expired (SESSION_REQUIRED).",
  403: `Foreign write origin (ORIGIN_REJECTED), or missing ${RENTALS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: "Study-room rental not found (RENTAL_NOT_FOUND).",
  409:
    "The rental is still in use, or the checked-out stay has readiness blockers " +
    "(ROOM_NOT_READY_TO_CONFIRM with error.readyBlockers), or the transfer chain " +
    "changed repeatedly during locking (RENTAL_TRANSFER_CHANGED).",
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
  "/api/v1/room-rentals/{id}/move-options": {
    get: {
      tags: ["Rentals"],
      summary: "List room transfer options",
      description:
        `Lists every other non-deleted study room with availability and blocker reason ` +
        `(\`ROOM_UNAVAILABLE\`, \`ROOM_OCCUPIED\`, \`ROOM_NOT_READY\`, \`CAPACITY_EXCEEDED\`, \`SLOT_CONFLICT\`, or \`null\`) ` +
        `plus \`currentCharge\` (the current rental's no-minimum transfer charge at server time, or \`0\` if \`now <= checkedInAt\`). ` +
        `Requires ${RENTALS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [rentalIdParameter],
      responses: {
        "200": {
          description: "Transfer candidate rooms and current transfer charge.",
          content: jsonContent(moveOptionsDto),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], moveOptionsErrorDescriptions),
      },
    },
  },
  "/api/v1/room-rentals/{id}/move": {
    post: {
      tags: ["Rentals"],
      summary: "Transfer an active study-room rental",
      description:
        `Atomically ends an \`IN_USE\` rental at server time \`t\` without applying the minimum duration, ` +
        `attaches/recalculates the shared room-charge order (requiring an open cashier shift only when creating a new order), ` +
        `starts a replacement \`IN_USE\` rental in the target room with carried-over pricing and remaining minimum, ` +
        `and records \`ROOM_MOVED\`. The old rental returns as \`CHECKED_OUT\` with \`endReason: MOVED\`, empty \`readyBlockers\`, ` +
        `and \`CONFIRM_READY\` allowed immediately. Requires ${RENTALS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [rentalIdParameter],
      requestBody: {
        required: true,
        content: jsonContent(moveRentalInput, "input"),
      },
      responses: {
        "200": {
          description: "Ended source rental and newly started target rental.",
          content: jsonContent(moveRentalResultDto),
        },
        ...errorResponses([400, 401, 403, 404, 500], moveRentalErrorDescriptions),
        "409": {
          description: moveRentalErrorDescriptions[409],
          content: jsonContent(moveTargetErrorResponse),
        },
      },
    },
  },
  "/api/v1/room-rentals/{id}/checkout-preview": {
    get: {
      tags: ["Rentals"],
      summary: "Preview a study-room checkout",
      description:
        `Read-only, informative breakdown of one \`IN_USE\` rental priced at the server clock: ` +
        `\`at\`, this rental's \`actualMinutes\` and \`billableMinutes\` (minimum duration and rounding ` +
        `step applied), \`roomCharge\`, \`itemsAmount\`, and \`total\`. Earlier transfer charges and items ` +
        `are included only from the reused open room-charge order. If a new order is needed, the preview ` +
        `includes only this rental's charge. Nothing is locked, written, paid, or confirmed ready; the ` +
        `confirming check-out always prices its own server instant, so the preview may differ across a ` +
        `rounding boundary. Requires ${RENTALS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [rentalIdParameter],
      responses: {
        "200": {
          description: "Server-time checkout breakdown for one active rental.",
          content: jsonContent(checkoutPreviewDto),
        },
        ...errorResponses(
          [400, 401, 403, 404, 409, 500],
          checkoutPreviewErrorDescriptions,
        ),
      },
    },
  },
  "/api/v1/room-rentals/{id}/check-out": {
    post: {
      tags: ["Rentals"],
      summary: "Check out a study-room rental",
      description:
        `Records the server's own checkout instant and computes the room charge once from the check-in ` +
        `snapshot (minimum duration and rounding step applied), writes \`checkedOutAt\` and \`amount\`, links ` +
        `and recalculates the shared room-charge order (reusing an open order across a shift boundary, or ` +
        `opening one on the active shift), audits \`ROOM_CHECKED_OUT\` with \`amount\` and \`orderId\`, and ` +
        `returns the rental as \`CHECKED_OUT\`. The order is never marked paid and the room is never ` +
        `confirmed ready. Idempotent: a rental already ended by checkout or transfer returns \`200\` with ` +
        `its stored result without recomputing, changing timestamps or amounts, or writing an order or ` +
        `audit row; a checkout instant not later than check-in answers \`409 CHECKOUT_FAILED\`. Requires ` +
        `${RENTALS_MANAGE_PERMISSION}; a foreign write origin is rejected with 403 ORIGIN_REJECTED before ` +
        `authentication.`,
      security: [{ staffCookie: [] }],
      parameters: [rentalIdParameter],
      responses: {
        "200": {
          description:
            "The checked-out rental with its final billing, or the stored result of an earlier checkout.",
          content: jsonContent(roomRentalOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], checkOutErrorDescriptions),
      },
    },
  },
  "/api/v1/room-rentals/{id}/ready": {
    post: {
      tags: ["Rentals"],
      summary: "Confirm a checked-out study-room stay as ready",
      description:
        `Idempotently confirms that a checked-out or transferred study-room stay is ready for the next guest. ` +
        `Locks the rental transfer chain in one transaction. A rental that is already \`COMPLETED\` returns \`200\` with no extra audit row. ` +
        `An \`IN_USE\` rental, or a \`CHECKED_OUT\` rental ended by checkout whose \`readyBlockers\` are non-empty ` +
        `(\`ORDER_UNPAID\` when no non-cancelled chain order exists or any order has an unpaid due amount; \`ITEMS_PENDING\` when any item has \`quantity > preparedQuantity + cancelledQuantity\`), ` +
        `is refused with \`409 ROOM_NOT_READY_TO_CONFIRM\` carrying \`error.readyBlockers\`. A rental ended by transfer (\`endReason: MOVED\`) never has order blockers, ` +
        `so the vacated source room can be confirmed immediately while the destination rental stays active on the transfer chain. ` +
        `On success stamps \`readyConfirmedAt\` to the server time, writes \`ROOM_READY_CONFIRMED\`, and returns the \`COMPLETED\` \`RoomRental\`; ` +
        `the \`AWAITING_READY\` schedule block disappears and the room accepts the next check-in. ` +
        `Requires ${RENTALS_MANAGE_PERMISSION}. A foreign origin is rejected with 403 ORIGIN_REJECTED.`,
      security: [{ staffCookie: [] }],
      parameters: [rentalIdParameter],
      responses: {
        "200": {
          description: "The confirmed COMPLETED study-room rental detail.",
          content: jsonContent(roomRentalOutput),
        },
        ...errorResponses([400, 401, 403, 404, 500], roomReadyErrorDescriptions),
        "409": {
          description: roomReadyErrorDescriptions[409],
          content: jsonContent(roomNotReadyErrorResponse),
        },
      },
    },
  },
};
