import { z } from "zod";
import {
  errorResponses,
  jsonContent,
  queryParameters,
} from "./openapi-helpers.ts";
import { paginationParameters } from "../common/pagination.ts";
import {
  CHARGE_ADJUSTMENTS_DECIDE_PERMISSION,
  CHARGE_ADJUSTMENTS_REQUEST_PERMISSION,
} from "../modules/charge-adjustments/charge-adjustments.constants.ts";
import {
  chargeAdjustmentCreationOutput,
  chargeAdjustmentDecisionInput,
  chargeAdjustmentIdValue,
  chargeAdjustmentListOutput,
  chargeAdjustmentOutput,
  chargeAdjustmentRequestInput,
} from "../modules/charge-adjustments/charge-adjustments.schema.ts";

const tag = "Charge adjustments";

const errors: Parameters<typeof errorResponses>[1] = {
  400: "INVALID_INPUT. Invalid identifiers, amounts, reasons, or a target that is not exactly one source.",
  401: "SESSION_REQUIRED. Missing or expired staff session.",
  403: `FORBIDDEN when the staff member lacks the required permission. ORIGIN_REJECTED rejects foreign-origin writes.`,
  404: "CHARGE_ADJUSTMENT_NOT_FOUND, EVENT_SURCHARGE_NOT_FOUND, RENTAL_NOT_FOUND, or ORDER_NOT_FOUND.",
  409: "ORDER_CANCELLED, CHARGE_ADJUSTMENT_NOT_AVAILABLE, CHARGE_ADJUSTMENT_EXCEEDS_UNCOLLECTED, CHARGE_ADJUSTMENT_NOT_PENDING, or CHARGE_ADJUSTMENT_REQUEST_CONFLICT.",
  500: "INTERNAL_ERROR. Details are withheld.",
};

const idParameter = [
  {
    in: "path",
    name: "id",
    required: true,
    description: "Charge-adjustment request ID.",
    schema: z.toJSONSchema(chargeAdjustmentIdValue, {
      target: "openapi-3.0",
      io: "input",
    }),
  },
];

function operation(input: {
  summary: string;
  description: string;
  status?: 200 | 201;
  output: z.ZodType;
  parameters?: unknown[];
  body?: { schema: z.ZodType; description: string };
  replayed?: boolean;
}) {
  const status = input.status ?? 200;
  return {
    tags: [tag],
    summary: input.summary,
    description: input.description,
    security: [{ staffCookie: [] }],
    ...(input.parameters === undefined
      ? {}
      : { parameters: input.parameters }),
    ...(input.body === undefined
      ? {}
      : {
          requestBody: {
            required: true,
            description: input.body.description,
            content: jsonContent(input.body.schema, "input"),
          },
        }),
    responses: {
      ...(input.replayed === true
        ? {
            200: {
              description: `Replayed for an existing request key and identical payload. Returns the committed adjustment request with \`replayed\` set to true and writes nothing.`,
              content: jsonContent(input.output),
            },
          }
        : {}),
      [status]: {
        description: input.summary,
        content: jsonContent(input.output),
      },
      ...errorResponses([400, 401, 403, 404, 409, 500], errors),
    },
  };
}

const readPermissionNote = `Requires ${CHARGE_ADJUSTMENTS_REQUEST_PERMISSION} or ${CHARGE_ADJUSTMENTS_DECIDE_PERMISSION}.`;

export const chargeAdjustmentPaths = {
  "/api/v1/charge-adjustments": {
    get: operation({
      summary: "List charge-adjustment requests",
      description:
        `Newest first by request time with the request ID as the tie-breaker, read from one snapshot. ` +
        `Each row carries the target source, the amount it bills, confirmed collections on it, the requested reduction, the requester, reason, status, reviewer, and approval basis. ${readPermissionNote}`,
      output: chargeAdjustmentListOutput,
      parameters: queryParameters(
        paginationParameters,
        {
          page: "One-based page number.",
          pageSize: "Adjustment requests per page, at most 50.",
        },
      ),
    }),
    post: operation({
      summary: "Request a surcharge waiver or room-charge reduction",
      description:
        `Targets exactly one payable source: an \`eventSurchargeId\` or a \`roomRentalId\` whose amount is already finalized by check-out. ` +
        `The reduction must be a positive integer no greater than the source's remaining uncollected due after other pending requests on the same source, and the reason is mandatory. ` +
        `Repeating the same \`requestKey\` with the same payload replays the committed request; the same key with a different payload answers 409 CHARGE_ADJUSTMENT_REQUEST_CONFLICT. ` +
        `Requires ${CHARGE_ADJUSTMENTS_REQUEST_PERMISSION}. The request starts PENDING_APPROVAL and changes no amount until an approver decides it.`,
      status: 201,
      output: chargeAdjustmentCreationOutput,
      replayed: true,
      body: {
        schema: chargeAdjustmentRequestInput,
        description:
          "One payable source, a positive integer reduction in VND, a reason, and an optional idempotency key.",
      },
    }),
  },
  "/api/v1/charge-adjustments/{id}": {
    get: operation({
      summary: "Read one charge-adjustment request",
      description: `Returns the target source, its billed amount, confirmed collections, requested reduction, requester, reason, status, reviewer, and approval basis. ${readPermissionNote}`,
      output: chargeAdjustmentOutput,
      parameters: idParameter,
    }),
  },
  "/api/v1/charge-adjustments/{id}/approve": {
    post: operation({
      summary: "Approve a charge adjustment",
      description:
        `Locks the order and the target source, re-verifies that the adjusted amount still covers every confirmed collection, then rewrites the surcharge or room charge and recalculates the order total through the orders seam. ` +
        `A full waiver may reduce the source to 0. When nothing remains due and collections already exist, the order moves to PAID. The decision is final, records the approver, basis, and time, and audits RECORD_UPDATED with before and after amounts, the reason, and the approval basis. ` +
        `Event attendance and room check-in, check-out, and readiness state are never changed. Requires ${CHARGE_ADJUSTMENTS_DECIDE_PERMISSION}.`,
      output: chargeAdjustmentOutput,
      parameters: idParameter,
      body: {
        schema: chargeAdjustmentDecisionInput,
        description: "The mandatory basis of the approval decision.",
      },
    }),
  },
  "/api/v1/charge-adjustments/{id}/reject": {
    post: operation({
      summary: "Reject a charge adjustment",
      description:
        `Records the final rejection with a mandatory basis and leaves the source amount unchanged. Rejecting releases the reduction reserved by the pending request. ` +
        `A decided request cannot be decided again. Requires ${CHARGE_ADJUSTMENTS_DECIDE_PERMISSION}.`,
      output: chargeAdjustmentOutput,
      parameters: idParameter,
      body: {
        schema: chargeAdjustmentDecisionInput,
        description: "The mandatory basis of the rejection decision.",
      },
    }),
  },
};
