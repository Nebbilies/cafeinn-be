import type { Request, Response } from "express";
import { ZodError } from "zod";
import { ApiError } from "../../common/api-error.ts";
import * as service from "./event-invitations.service.ts";
import {
  choice,
  createInvitation,
  invitationId,
  invitationResponseSubmission,
  listInvitations,
  programId,
  responseBearer,
  retryInvitationEmail,
  withdrawInvitation,
} from "./event-invitations.schema.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import { confirmationHtml, responseHtml } from "./utils/invitation-messages.ts";

export async function list(req: Request, res: Response) {
  res.json(
    await service.list(
      requireToken(req),
      programId.parse(req.params.programId),
      listInvitations.parse(req.query),
    ),
  );
}
export async function create(req: Request, res: Response) {
  res
    .status(201)
    .json(
      await service.create(
        requireToken(req),
        programId.parse(req.params.programId),
        createInvitation.parse(req.body),
      ),
    );
}
export async function detail(req: Request, res: Response) {
  res.json(
    await service.detail(
      requireToken(req),
      programId.parse(req.params.programId),
      invitationId.parse(req.params.invitationId),
    ),
  );
}
export async function withdraw(req: Request, res: Response) {
  const input = withdrawInvitation.parse(req.body);
  res.json(
    await service.withdraw(
      requireToken(req),
      programId.parse(req.params.programId),
      invitationId.parse(req.params.invitationId),
      input.reason,
    ),
  );
}
export async function retry(req: Request, res: Response) {
  const token = requireToken(req);
  const input = retryInvitationEmail.parse(req.body ?? {});
  res.json(
    await service.retry(
      token,
      programId.parse(req.params.programId),
      invitationId.parse(req.params.invitationId),
      input,
    ),
  );
}
export async function previewResponse(req: Request, res: Response) {
  const id = invitationId.parse(req.params.invitationId);
  const action = choice.parse(req.params.choice);
  const token = responseBearer.parse(req.query.token);
  const preview = await service.previewResponse(id, action, token);
  const html =
    preview.kind === "confirmation"
      ? confirmationHtml(id, action, token, preview.context)
      : responseHtml(preview.message);
  res.status(200).type("html").send(html);
}

export async function respond(req: Request, res: Response) {
  const id = invitationId.parse(req.params.invitationId);
  const action = choice.parse(req.params.choice);
  if (!req.is("application/x-www-form-urlencoded")) {
    throw new ApiError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Submit the response from the invitation confirmation form.",
    );
  }
  const { token } = invitationResponseSubmission.parse(req.body);
  const result = await service.respond(id, action, token);
  res.status(200).type("html").send(responseHtml(result.message));
}
export function publicError(
  error: unknown,
  _req: Request,
  res: Response,
  next: (error?: unknown) => void,
) {
  if (res.headersSent) {
    next(error);
    return;
  }
  let status = 500;
  let message = "The response could not be processed. Please try again later.";
  if (error instanceof ApiError) {
    status = error.status;
    message = error.message;
    if (error.code === "RATE_LIMITED")
      message = "Too many link visits. Wait a minute and try again.";
    if (error.code === "STALE_PROGRAM")
      message = "The program changed. Open the invitation link again.";
    if (error.code === "PROGRAM_NOT_FOUND")
      message = "The program for this invitation was not found.";
  } else if (error instanceof ZodError) {
    status = 400;
    message = "The invitation link is incomplete or malformed.";
  } else if (typeof error === "object" && error !== null && "type" in error) {
    if (error.type === "charset.unsupported") {
      status = 415;
      message =
        "The invitation response form uses an unsupported character encoding. Reopen the invitation link and try again.";
    } else if (
      error.type === "entity.too.large" ||
      error.type === "parameters.too.many"
    ) {
      status = 413;
      message =
        "The invitation response form is too large. Reopen the invitation link and try again.";
    }
  }
  res.status(status).type("html").send(responseHtml(message));
}
