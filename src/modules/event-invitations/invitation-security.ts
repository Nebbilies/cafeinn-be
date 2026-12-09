import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../../common/api-error.ts';
import { readEnvironment } from '../../config/env.ts';
import { z } from 'zod';

function credentials() {
  const env=readEnvironment();
  const secret=env.EVENT_INVITATION_SECRET;
  const origin=env.PUBLIC_APP_ORIGIN;
  if(!secret || secret.length<32 || /^(?:placeholder|change.?me|replace-with|example|0{32,})/i.test(secret))
    throw new ApiError(503,'INVITATION_LINKS_UNAVAILABLE','Artist response links are not configured. Set a unique EVENT_INVITATION_SECRET of at least 32 characters.');
  if(!origin)
    throw new ApiError(503,'PUBLIC_ORIGIN_UNAVAILABLE','Set PUBLIC_APP_ORIGIN to the trusted public HTTPS origin before sending invitations.');
  return {secret,origin:new URL(origin).origin};
}
export function assertInvitationConfiguration(){credentials();}

export function createTokenSeed() { return randomBytes(32).toString('hex'); }
export function responseToken(id:number, action:'accept'|'decline', seed:string, secret=credentials().secret) {
  return createHmac('sha256',secret).update(`${id}:${action}:${seed}`).digest('hex');
}
export function validResponseToken(id:number,action:'accept'|'decline',seed:string,supplied:string,secret=credentials().secret) {
  if(!/^[a-f0-9]{64}$/.test(supplied) || !/^[a-f0-9]{64}$/.test(seed) || /^0{16,}/.test(seed)) return false;
  const actual=Buffer.from(responseToken(id,action,seed,secret),'hex');
  const expected=Buffer.from(supplied,'hex');
  return timingSafeEqual(actual,expected);
}
export function invitationLinks(id:number,acceptSeed:string,declineSeed:string) {
  const {secret,origin}=credentials();
  const root=`${origin}/invitation-response/${id}`;
  return {
    accept:`${root}/accept?token=${responseToken(id,'accept',acceptSeed,secret)}`,
    decline:`${root}/decline?token=${responseToken(id,'decline',declineSeed,secret)}`,
  };
}
export function escapeHtml(value:string) {
  return value.replace(/[&<>"']/g,(char)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
}
export function invitationEmail(input:{artist:string;program:string;startsAt:string;endsAt:string;content:string;fee:number;deadline:string},links:{accept:string;decline:string}) {
  const fields=[`Hello ${input.artist},`,``,`You are invited to ${input.program}.`,`Performance: ${input.startsAt} to ${input.endsAt}`,`Content: ${input.content}`,`Fee: ${input.fee} VND`,`Respond by: ${input.deadline}`,``,`ACCEPT: ${links.accept}`,`DECLINE: ${links.decline}`];
  const esc=(v:string)=>escapeHtml(v);
  const html=`<!doctype html><html><body><main><h1>Artist invitation</h1><p>Hello ${esc(input.artist)},</p><p>You are invited to ${esc(input.program)}.</p><dl><dt>Performance</dt><dd>${esc(input.startsAt)} to ${esc(input.endsAt)}</dd><dt>Content</dt><dd>${esc(input.content)}</dd><dt>Fee</dt><dd>${input.fee} VND</dd><dt>Respond by</dt><dd>${esc(input.deadline)}</dd></dl><p><a href="${esc(links.accept)}" style="display:inline-block;padding:12px 20px;background:#176b43;color:#fff;text-decoration:none;border-radius:4px">Accept invitation</a></p><p><a href="${esc(links.decline)}" style="display:inline-block;padding:12px 20px;background:#555;color:#fff;text-decoration:none;border-radius:4px">Decline invitation</a></p></main></body></html>`;
  return {text:fields.join('\n'),html};
}

export type InvitationDeliveryState='PENDING'|'CLAIMED'|'SENT'|'FAILED';
export type DeliveryJournalEntry={schema:'artist-invitation-delivery/v1';state:InvitationDeliveryState;attempt:number;claimId?:string;leaseExpiresAt?:string;recipient:string;subject:string;context:{artist:string;program:string;startsAt:string;endsAt:string;content:string;fee:number;deadline:string};changedAt:string};
export const deliveryJournalSchema=z.object({
  schema:z.literal('artist-invitation-delivery/v1'),state:z.enum(['PENDING','CLAIMED','SENT','FAILED']),attempt:z.number().int().nonnegative(),
  claimId:z.string().uuid().optional(),leaseExpiresAt:z.string().datetime({offset:true}).optional(),recipient:z.email(),subject:z.string().min(1).max(255),
  context:z.object({artist:z.string(),program:z.string(),startsAt:z.string(),endsAt:z.string(),content:z.string(),fee:z.number().int().nonnegative(),deadline:z.string()}),
  changedAt:z.string().datetime({offset:true}),
}).strict();
export function deliveryMayBeClaimed(last:DeliveryJournalEntry|undefined,now:Date) {
  return !last || last.state==='PENDING' || last.state==='FAILED' ||
    (last.state==='CLAIMED' && Date.parse(last.leaseExpiresAt??'')<=now.getTime());
}
export function deliveryOutcomeMatches(last:DeliveryJournalEntry|undefined,claimId:string) {
  return last?.state==='CLAIMED' && last.claimId===claimId;
}
export function firstResponseDecision(current:'PENDING'|'ACCEPTED'|'DECLINED',choice:'accept'|'decline') {
  if(current!=='PENDING')return {status:current,write:false} as const;
  return {status:choice==='accept'?'ACCEPTED':'DECLINED',write:true} as const;
}
export function responseIsAvailable(input:{status:string;deadline:Date;programStatus:string;programEndsAt:Date;artistStatus:string;artistDeletedAt:Date|null},now:Date) {
  return input.status==='PENDING'&&input.deadline>now&&input.programStatus!=='CANCELLED'&&input.programEndsAt>now&&input.artistStatus==='ACTIVE'&&input.artistDeletedAt===null;
}
