import { z } from "zod";
import { EVENTS_MANAGE_PERMISSION } from "../common/constants/permissions.constants.ts";
import { paginationParameters } from "../common/pagination.ts";
import {
  choice,
  createInvitation,
  invitationDtoSchema,
  invitationId,
  invitationListParameters,
  invitationPageSchema,
  invitationResponseSubmission,
  programId,
  responseBearer,
  retryInvitationEmail,
  withdrawInvitation,
} from "../modules/event-invitations/event-invitations.schema.ts";

const tags = ["Event invitations"];
const error = z.object({
  error: z.object({ code: z.string(), message: z.string().min(1) }),
});
const staffErrors = {
  400: "Invalid input or query parameters.",
  401: "Staff session required or expired.",
  403: "Origin rejected or missing event management permission.",
  404: "Program or invitation not found.",
  409: "The invitation or program state conflicts with this operation.",
  422: "The artist, venue area, or performance interval is ineligible.",
  500: "Unexpected application error.",
  503: "Invitation link configuration is unavailable. PUBLIC_ORIGIN_UNAVAILABLE indicates a missing public origin. INVITATION_LINKS_UNAVAILABLE indicates a missing or placeholder signing secret.",
};

function schemaFor(schema: z.ZodType, io: "input" | "output") {
  return z.toJSONSchema(schema, { target: "openapi-3.0", io });
}

function content(schema: z.ZodType, io: "input" | "output" = "output") {
  return { "application/json": { schema: schemaFor(schema, io) } };
}

function pathParameter(name: string, schema: z.ZodType) {
  return {
    name,
    in: "path",
    required: true,
    schema: schemaFor(schema, "input"),
  };
}

const programParam = pathParameter("programId", programId);
const invitationParam = pathParameter("invitationId", invitationId);
const responseParams = [invitationParam, pathParameter("choice", choice)];

function operation(
  summary: string,
  options: {
    operationId: string;
    description?: string;
    invitation?: boolean;
    query?: Record<string, z.ZodType>;
    input?: z.ZodType;
    bodyRequired?: boolean;
    output?: z.ZodType;
    status?: number;
    errors?: (keyof typeof staffErrors)[];
  },
) {
  const parameters = [programParam];
  if (options.invitation) parameters.push(invitationParam);
  for (const [name, schema] of Object.entries(options.query ?? {})) {
    parameters.push({
      name,
      in: "query",
      required: false,
      schema: schemaFor(schema, "input"),
    });
  }
  const responses: Record<number, unknown> = {
    [options.status ?? 200]: {
      description: summary,
      content: content(options.output ?? invitationDtoSchema),
    },
  };
  for (const status of [
    400,
    401,
    403,
    404,
    500,
    ...(options.errors ?? []),
  ] as const) {
    responses[status] = {
      description: staffErrors[status],
      content: content(error),
    };
  }
  return {
    tags,
    summary,
    operationId: options.operationId,
    description: [`Requires ${EVENTS_MANAGE_PERMISSION}.`, options.description]
      .filter(Boolean)
      .join(" "),
    security: [{ staffCookie: [] }],
    parameters,
    ...(options.input && {
      requestBody: {
        required: options.bodyRequired ?? true,
        content: content(options.input, "input"),
      },
    }),
    responses,
  };
}

function htmlResponse(description: string) {
  return {
    description,
    content: { "text/html": { schema: { type: "string" } } },
  };
}

const invitationLinkErrors = {
  400: htmlResponse("Malformed invitation link or confirmation form."),
  404: htmlResponse("Invalid invitation link or program not found."),
  410: htmlResponse(
    "The invitation has expired, been withdrawn, or is unavailable.",
  ),
  429: htmlResponse("Link visit rate limit reached."),
  500: htmlResponse("Unexpected application error."),
  503: htmlResponse("Invitation link configuration is unavailable."),
};

export const eventInvitationPaths = {
  "/api/v1/programs/{programId}/invitations": {
    get: operation("List program invitations", {
      operationId: "listProgramInvitations",
      query: { ...paginationParameters, ...invitationListParameters },
      output: invitationPageSchema,
    }),
    post: operation("Create an invitation and attempt email delivery", {
      operationId: "createProgramInvitation",
      input: createInvitation,
      status: 201,
      errors: [409, 422, 503],
    }),
  },
  "/api/v1/programs/{programId}/invitations/{invitationId}": {
    get: operation("View the invitation and its delivery status", {
      operationId: "getProgramInvitation",
      invitation: true,
    }),
  },
  "/api/v1/programs/{programId}/invitations/{invitationId}/withdraw": {
    post: operation("Withdraw an unanswered invitation", {
      operationId: "withdrawProgramInvitation",
      invitation: true,
      description:
        "An expired or answered invitation returns 409 INVITATION_NOT_PENDING. A repeated withdrawal returns the existing SUPERSEDED invitation.",
      input: withdrawInvitation,
      errors: [409],
    }),
  },
  "/api/v1/programs/{programId}/invitations/{invitationId}/retry-email": {
    post: operation("Retry email delivery for the same invitation", {
      operationId: "retryProgramInvitationEmail",
      invitation: true,
      description:
        "A delivery already accepted by the SMTP relay returns 409 DELIVERY_ALREADY_SUCCEEDED, including after the artist responds. If the artist's email changed, withdraw the invitation only if it is still unanswered. Check that the withdrawal response has status SUPERSEDED before issuing a new invitation to the current address.",
      input: retryInvitationEmail,
      bodyRequired: false,
      errors: [409, 503],
    }),
  },
  "/invitation-response/{invitationId}/{choice}": {
    get: {
      tags,
      operationId: "previewArtistInvitationResponse",
      summary: "Preview an artist's selected response",
      description:
        "Displays the invitation terms and a confirmation form for a pending invitation, or the first recorded decision. This operation is read-only.",
      parameters: [
        ...responseParams,
        {
          name: "token",
          in: "query",
          required: true,
          schema: schemaFor(responseBearer, "input"),
        },
      ],
      responses: {
        200: htmlResponse("Confirmation form or previously recorded decision."),
        ...invitationLinkErrors,
      },
    },
    post: {
      tags,
      operationId: "respondToArtistInvitation",
      summary: "Record the artist's confirmed response",
      description:
        "Records the first valid decision. Later submissions through either valid link show the recorded decision.",
      parameters: responseParams,
      requestBody: {
        required: true,
        content: {
          "application/x-www-form-urlencoded": {
            schema: schemaFor(invitationResponseSubmission, "input"),
          },
        },
      },
      responses: {
        200: htmlResponse("The recorded invitation decision."),
        ...invitationLinkErrors,
        409: htmlResponse(
          "The artist has a conflicting commitment or the program changed.",
        ),
        413: htmlResponse("The confirmation form is too large."),
        415: htmlResponse(
          "Submit the confirmation as a URL-encoded form with a supported character encoding.",
        ),
      },
    },
    head: {
      tags,
      operationId: "headArtistInvitationResponse",
      summary: "Probe an invitation response URL",
      parameters: responseParams,
      responses: {
        200: {
          description:
            "A probe does not validate the token or record an invitation response.",
        },
      },
    },
  },
};
