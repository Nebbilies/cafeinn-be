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

const vietnamTime = new Intl.DateTimeFormat("vi-VN", {
  timeZone: "Asia/Ho_Chi_Minh",
  dateStyle: "short",
  timeStyle: "short",
});
const vietnamTimeWithSeconds = new Intl.DateTimeFormat("vi-VN", {
  timeZone: "Asia/Ho_Chi_Minh",
  dateStyle: "short",
  timeStyle: "medium",
});
const vietnamTimeWithMilliseconds = new Intl.DateTimeFormat("vi-VN", {
  timeZone: "Asia/Ho_Chi_Minh",
  day: "numeric",
  month: "numeric",
  year: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
});

function formatVietnamTime(isoTime: string) {
  const time = new Date(isoTime);
  if (time.getUTCMilliseconds())
    return vietnamTimeWithMilliseconds.format(time);
  if (time.getUTCSeconds()) return vietnamTimeWithSeconds.format(time);
  return vietnamTime.format(time);
}

export function invitationTitle(programName: string) {
  return `Artist invitation: ${programName}`;
}

function invitationDetails(input: DeliveryJournalEntry["context"]) {
  const starts = formatVietnamTime(input.startsAt);
  const ends = formatVietnamTime(input.endsAt);
  const deadline = formatVietnamTime(input.deadline);
  return [
    ["Program", input.program],
    ["Performance", `${starts} to ${ends} (Vietnam time)`],
    ["Content", input.content],
    ["Performance fee", `${input.fee} VND`],
    ["Respond by", `${deadline} (Vietnam time)`],
  ] as const;
}

function detailsHtml(details: ReturnType<typeof invitationDetails>) {
  return details
    .map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`)
    .join("");
}

export function invitationEmail(
  input: DeliveryJournalEntry["context"],
  links: { accept: string; decline: string },
) {
  const details = invitationDetails(input);
  const text = [
    `Hello ${input.artist},`,
    "",
    `You are invited to ${input.program}.`,
    ...details.map(([label, value]) => `${label}: ${value}`),
    "",
    `ACCEPT: ${links.accept}`,
    `DECLINE: ${links.decline}`,
  ].join("\n");
  const html = `<!doctype html><html lang="en"><body><main>
<h1>${escapeHtml(invitationTitle(input.program))}</h1>
<p>Hello ${escapeHtml(input.artist)},</p>
<p>You are invited to ${escapeHtml(input.program)}.</p>
<dl>${detailsHtml(details)}</dl>
<p><a href="${escapeHtml(links.accept)}" style="display:inline-block;padding:12px 20px;background:#176b43;color:#fff;text-decoration:none;border-radius:4px">Accept invitation</a></p>
<p><a href="${escapeHtml(links.decline)}" style="display:inline-block;padding:12px 20px;background:#555;color:#fff;text-decoration:none;border-radius:4px">Decline invitation</a></p>
</main></body></html>`;
  return { text, html };
}

function invitationPage(body: string, title = "Artist invitation") {
  const heading = escapeHtml(title);
  return `<!doctype html><html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${heading}</title></head>
<body><main><h1>${heading}</h1>${body}</main></body></html>`;
}

export function responseHtml(message: string) {
  return invitationPage(`<p>${escapeHtml(message)}</p>`);
}

export function confirmationHtml(
  id: number,
  choice: InvitationChoice,
  token: string,
  input: DeliveryJournalEntry["context"],
) {
  const label =
    choice === "accept" ? "Accept invitation" : "Decline invitation";
  return invitationPage(
    `<p>Confirm your selected response.</p>
<dl>${detailsHtml(invitationDetails(input))}</dl>
<form method="post" action="/invitation-response/${id}/${choice}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit">${label}</button>
</form>`,
    invitationTitle(input.program),
  );
}
