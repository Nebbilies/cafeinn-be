import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { RENTALS_MANAGE_PERMISSION } from "../modules/rentals/rentals.constants.ts";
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

export const rentalPaths = {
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
};
