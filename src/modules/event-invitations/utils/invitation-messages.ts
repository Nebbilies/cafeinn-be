import type { DeliveryJournalEntry } from "../event-invitations.schema.ts";
import type { InvitationChoice } from "../constants/event-invitations.constants.ts";

const htmlEntities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => htmlEntities[character]);
}

export function invitationEmail(
  input: DeliveryJournalEntry["context"],
  links: { accept: string; decline: string },
) {
  const details = [
    ["Performance", `${input.startsAt} to ${input.endsAt}`],
    ["Content", input.content],
    ["Performance fee", `${input.fee} VND`],
    ["Respond by", input.deadline],
  ];
  const text = [
    `Hello ${input.artist},`,
    "",
    `You are invited to ${input.program}.`,
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    `ACCEPT: ${links.accept}`,
    `DECLINE: ${links.decline}`,
  ].join("\n");
  const terms = details
    .map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`)
    .join("");
  const html = `<!doctype html><html lang="en"><body><main>
<h1>Artist invitation</h1>
<p>Hello ${escapeHtml(input.artist)},</p>
<p>You are invited to ${escapeHtml(input.program)}.</p>
<dl>${terms}</dl>
<p><a href="${escapeHtml(links.accept)}" style="display:inline-block;padding:12px 20px;background:#176b43;color:#fff;text-decoration:none;border-radius:4px">Accept invitation</a></p>
<p><a href="${escapeHtml(links.decline)}" style="display:inline-block;padding:12px 20px;background:#555;color:#fff;text-decoration:none;border-radius:4px">Decline invitation</a></p>
</main></body></html>`;
  return { text, html };
}

function invitationPage(body: string) {
  return `<!doctype html><html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Invitation response</title></head>
<body><main><h1>Artist invitation</h1>${body}</main></body></html>`;
}

export function responseHtml(message: string) {
  return invitationPage(`<p>${escapeHtml(message)}</p>`);
}

export function confirmationHtml(
  id: number,
  choice: InvitationChoice,
  token: string,
) {
  const label =
    choice === "accept" ? "Accept invitation" : "Decline invitation";
  return invitationPage(`<p>Confirm your selected response.</p>
<form method="post" action="/invitation-response/${id}/${choice}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit">${label}</button>
</form>`);
}
