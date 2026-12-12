import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import test, { type TestContext } from 'node:test';
import {createApp} from '../src/app.ts';
import {pageResult} from '../src/common/pagination.ts';
import {serve} from './support/http-fixture.ts';
import { expectForeignOriginRejected, expectStaffSessionRequired } from './support/http-contract.ts';
import {createInvitation,listInvitations,type DeliveryJournalEntry} from '../src/modules/event-invitations/event-invitations.schema.ts';
import {INVITATION_DELIVERY_LEASE_MS} from '../src/modules/event-invitations/constants/event-invitations.constants.ts';
import {invitationLinks,responseToken,validResponseToken} from '../src/modules/event-invitations/utils/invitation-links.ts';
import { confirmationHtml, invitationEmail, responseHtml } from '../src/modules/event-invitations/utils/invitation-messages.ts';
import {deliveryMayBeClaimed,deliveryStatus,firstResponseDecision,responseIsAvailable} from '../src/modules/event-invitations/utils/invitation-state.ts';
import {submitInvitationEmail,type DeliveryClaim,create as createInvitationService,detail as invitationDetailService,list as listInvitationService,respond as respondToInvitation,retry as retryInvitationService,withdraw as withdrawInvitationService} from '../src/modules/event-invitations/event-invitations.service.ts';
import {sendMail} from '../src/modules/notifications/mail.service.ts';
import { confirmedMailFailure } from '../src/modules/notifications/utils/mail-outcome.ts';
import {openApiDocument} from '../src/config/openapi.ts';
import {disconnectDatabase,getPrisma} from '../src/database/prisma.ts';
import type {Prisma} from '../src/generated/prisma/client.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test('invitation validation preserves supported offset instants and rejects invalid interval values',()=>{
  const valid = {artistId:2,startsAt:'2026-12-20T19:00:00.123+07:00',endsAt:'2026-12-20T20:00:00+07:00',content:'Acoustic set',fee:0,responseDeadline:'2026-12-20T18:00:00+07:00'};
  assert.equal(createInvitation.safeParse(valid).success, true);
  const reversed = createInvitation.safeParse({ ...valid, endsAt: '2026-12-20T18:30:00+07:00' });
  assert.equal(reversed.success, false);
  assert.deepEqual(reversed.error?.issues.map((issue) => issue.path), [['endsAt']]);
  assert.equal(createInvitation.safeParse({artistId:2,startsAt:'2026-12-20T19:00:00.1234+07:00',endsAt:'2026-12-20T20:00:00+07:00',content:'Set',fee:10,responseDeadline:'2026-12-20T18:00:00+07:00'}).success,false);
});

test('effective status filters and beyond-end pagination keep actual totals',()=>{
  const q=listInvitations.parse({page:'4',pageSize:'10',status:'EXPIRED',artistId:'2'});
  assert.deepEqual(pageResult([],q,25),{items:[],pagination:{page:4,pageSize:10,totalItems:25,totalPages:3}});
  assert.equal(listInvitations.safeParse({page:'0'}).success,false);
  assert.equal(listInvitations.safeParse({pageSize:'51'}).success,false);
});

test('response links are action-specific, constant-time checked, and seeded placeholders do not authorize',()=>{
  const secret='f'.repeat(64),acceptSeed='1'.repeat(64),declineSeed='2'.repeat(64);
  const accept=responseToken(42,'accept',acceptSeed,secret),decline=responseToken(42,'decline',declineSeed,secret);
  assert.notEqual(accept,decline);
  assert.equal(validResponseToken(42,'accept',acceptSeed,accept,secret),true);
  assert.equal(validResponseToken(42,'decline',declineSeed,decline,secret),true);
  assert.equal(validResponseToken(42,'decline',declineSeed,accept,secret),false);
  const demoSeed = '0'.repeat(63) + '1';
  const demoToken = responseToken(42, 'accept', demoSeed, secret);
  assert.equal(validResponseToken(42, 'accept', demoSeed, demoToken, secret), false);
});

test('delivery retries reuse frozen context and links, recording failure without changing response state',async()=>{
  process.env.EVENT_INVITATION_SECRET='f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN='https://events.example/';
  const claim:DeliveryClaim={id:42,artistId:7,claimId:'claim-1',attempt:1,recipient:'artist@example.com',subject:'Artist invitation: Acoustic night',context:{artist:'A & B',program:'Acoustic night',startsAt:'2026-12-20T12:00:00.000Z',endsAt:'2026-12-20T13:00:00.000Z',content:'Songs <and> stories',fee:0,deadline:'2026-12-20T11:00:00.000Z'},links:invitationLinks(42,'1'.repeat(64),'2'.repeat(64))};
  const sent:Parameters<typeof sendMail>[0][]=[];
  let calls=0;
  const mailer:typeof sendMail=async(message)=>{sent.push(message);calls++;if(calls===1)throw Object.assign(new Error('test SMTP rejection'), { responseCode: 451 });};
  assert.equal(await submitInvitationEmail(claim, mailer), 'FAILED');
  assert.equal(await submitInvitationEmail({...claim,attempt:2,claimId:'claim-2'}, mailer), 'SENT');
  assert.equal(sent[0]?.to,claim.recipient);
  assert.equal(sent[0]?.text,sent[1]?.text);
  assert.equal(sent[0]?.html,sent[1]?.html);
  assert.match(sent[0]?.html??'',/Accept invitation/);
  assert.match(sent[0]?.html??'',/Decline invitation/);
  assert.match(sent[0]?.html??'',/Songs &lt;and&gt; stories/);
  assert.match(sent[0]?.text ?? '', /Performance fee: 0 VND/);
  assert.match(sent[0]?.text ?? '', /Performance: .*19:00.*20:00/);
  assert.match(sent[0]?.text ?? '', /Respond by: .*18:00/);
  assert.match(sent[0]?.html ?? '', /<dt>Performance fee<\/dt><dd>0 VND<\/dd>/);
  const acceptLink=/ACCEPT: (https:\/\/\S+)/.exec(sent[0]?.text??'')?.[1];
  const declineLink=/DECLINE: (https:\/\/\S+)/.exec(sent[0]?.text??'')?.[1];
  assert.ok(acceptLink?.startsWith('https://events.example/invitation-response/42/accept?token='));
  assert.ok(declineLink?.startsWith('https://events.example/invitation-response/42/decline?token='));
  assert.notEqual(acceptLink,declineLink);
  const uncertain = await submitInvitationEmail(claim, async () => {
    throw Object.assign(new Error('Timed out waiting for SMTP to acknowledge the message'), { command: 'DATA', code: 'ETIMEDOUT' });
  });
  assert.equal(uncertain, 'UNKNOWN');
});

test('email and confirmation retain sub-minute Vietnam times in invitation terms', () => {
  const terms = {
    artist: 'A & B', program: 'Acoustic night', content: 'Acoustic set', fee: 0,
    startsAt: '2026-12-20T12:00:00.100Z',
    endsAt: '2026-12-20T12:00:30.200Z',
    deadline: '2026-12-20T11:45:15.000Z',
  };
  const email = invitationEmail(terms, { accept: 'https://events.example/accept', decline: 'https://events.example/decline' });
  for (const message of [email.text, email.html, confirmationHtml(42, 'accept', 'token', terms)]) {
    assert.match(message, /19:00:00,100/);
    assert.match(message, /19:00:30,200/);
    assert.match(message, /18:45:15/);
  }
});

test('the SMTP send deadline closes the connection while waiting for the final DATA reply', { timeout: 5_000 }, async (context) => {
  const deadline = new AbortController();
  context.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    assert.equal(milliseconds, 30_000);
    return deadline.signal;
  });
  const disconnected = deferred();
  let connection: Socket | undefined;
  const server = createServer((socket) => {
    connection = socket;
    socket.once('close', disconnected.resolve);
    socket.setEncoding('utf8');
    socket.write('220 localhost ESMTP\r\n');
    let buffer = '';
    let receivingMessage = false;
    socket.on('data', (chunk: string) => {
      const lines = (buffer + chunk).split('\r\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (receivingMessage) {
          if (line === '.') deadline.abort();
        } else if (line === 'DATA') {
          receivingMessage = true;
          socket.write('354 End with a dot\r\n');
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  }).listen(0, '127.0.0.1');
  context.after(() => {
    connection?.destroy();
    server.close();
  });
  await once(server, 'listening');
  const previousHost = process.env.SMTP_HOST;
  const previousPort = process.env.SMTP_PORT;
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String((server.address() as AddressInfo).port);
  context.after(() => {
    if (previousHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = previousHost;
    if (previousPort === undefined) delete process.env.SMTP_PORT;
    else process.env.SMTP_PORT = previousPort;
  });

  await assert.rejects(sendMail({ to: 'artist@example.com', subject: 'Invitation', text: 'Acoustic set' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'EABORT');
    assert.equal(confirmedMailFailure(error), false);
    return true;
  });
  await disconnected.promise;
});

test('expired links are unavailable without a response write and the first response remains authoritative',()=>{
  const now=new Date('2026-12-20T12:00:00.000Z');
  const expired={status:'PENDING',deadline:now,programStatus:'PUBLISHED',performanceEndsAt:new Date('2026-12-20T13:00:00.000Z'),artistStatus:'ACTIVE',artistDeletedAt:null};
  assert.equal(responseIsAvailable(expired,now),false);
  const accepted=firstResponseDecision('PENDING','accept');
  assert.deepEqual(accepted,{status:'ACCEPTED',write:true});
  assert.deepEqual(firstResponseDecision(accepted.status,'decline'),{status:'ACCEPTED',write:false});
  assert.deepEqual(firstResponseDecision(accepted.status,'accept'),{status:'ACCEPTED',write:false});
});

test('delivery recovery requires confirmation for an expired claim',()=>{
  const now=new Date('2026-12-20T12:00:00.000Z');
  assert.equal(deliveryMayBeClaimed('FAILED', false), true);
  assert.equal(deliveryMayBeClaimed('SENT', true), false);
  const current = deliveryStatus({state:'CLAIMED',leaseExpiresAt:'2026-12-20T12:01:00.000Z'},now);
  assert.equal(current, 'CLAIMED');
  assert.equal(deliveryMayBeClaimed(current, true), false);
  const abandoned = deliveryStatus({state:'CLAIMED',leaseExpiresAt:'2026-12-20T11:59:00.000Z'},now);
  assert.equal(abandoned, 'UNKNOWN');
  assert.equal(deliveryMayBeClaimed(abandoned, false), false);
  assert.equal(deliveryMayBeClaimed(abandoned, true), true);
});

test('public result HTML escapes messages; HEAD and malformed links stay database-free',async(context)=>{
  assert.match(responseHtml('<script>alert(1)</script>'),/&lt;script&gt;/);
  const base=await serve(createApp(),context);
  const head=await fetch(`${base}/invitation-response/1/accept?token=${'a'.repeat(64)}`,{method:'HEAD'});
  assert.equal(head.status,200);
  assert.equal(head.headers.get('cache-control'),'no-store');
  assert.equal(head.headers.get('referrer-policy'),'no-referrer');
  const staffPath = '/api/v1/programs/5/invitations';
  await expectStaffSessionRequired(base, [['GET', staffPath]]);
  const invalid=await fetch(`${base}/invitation-response/1/accept?token=bad`);
  assert.equal(invalid.status,400);
  assert.ok(invalid.headers.get('content-type')?.includes('text/html'));
  assert.equal(invalid.headers.get('cache-control'),'no-store');
  assert.match(await invalid.text(),/malformed/i);
  const malformedBody=await fetch(`${base}/api/v1/programs/5/invitations`,{method:'POST',headers:{'content-type':'application/json'},body:'{' });
  assert.equal(malformedBody.status,400);
  const body=await malformedBody.json() as {error:{code:string;message:string}};
  assert.equal(body.error.code,'INVALID_INPUT');
  assert.ok(body.error.message.length>0);
  assert.notEqual(body.error.message,body.error.code);
  await expectForeignOriginRejected(base, [['POST', staffPath]]);
  const legacy = await fetch(`${base}/api/v1/programs/5`);
  assert.equal(legacy.status, 401);
  assert.deepEqual(await legacy.json(), {
    error: { code: 'SESSION_REQUIRED', message: 'SESSION_REQUIRED' },
  });
  const spec=await fetch(`${base}/api-docs.json`);
  assert.equal(spec.status,200);
  assert.ok((await spec.json()).paths['/invitation-response/{invitationId}/{choice}']);
  const swagger=await fetch(`${base}/api-docs/`);
  assert.equal(swagger.status,200);
});

for (const [type, body] of [
  ['application/json', '{'],
  ['application/x-www-form-urlencoded; charset=utf-16', 'token=invalid'],
]) {
  test(`public confirmation returns a private 415 HTML response for ${type}`, async (context) => {
    const base = await serve(createApp(), context);
    const result = await fetch(`${base}/invitation-response/1/accept`, {
      method: 'POST', headers: { 'content-type': type }, body,
    });
    assert.equal(result.status, 415);
    assert.match(result.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
  });
}

function useInvitationClock(context: TestContext, now = '2029-12-31T12:00:00Z') {
  context.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
}

const staffToken = 'a'.repeat(64);
const staffTokenDigest = createHash('sha256').update(staffToken).digest('hex');

function mockInvitationDatabase(context: TestContext,initialStatus:'PENDING'|'ACCEPTED'|'DECLINED'='PENDING',deadline='2030-01-01T11:00:00.000Z',seedInvitation=false,rawRows:unknown[]=[]){
  const start=new Date('2030-01-01T12:00:00.000Z');
  const program={id:2,areaId:3,name:'Acoustic night',description:null,coverImageUrl:null,revision:1,kind:'SPECIAL' as const,startsAt:start,endsAt:new Date('2030-01-01T14:00:00.000Z'),status:'PUBLISHED' as const,recurringBatchId:null,publishedScheduleVersionId:null,createdAt:new Date('2029-01-01T00:00:00Z'),updatedAt:new Date('2029-01-01T00:00:00Z'),specialEvent:null};
  const artist={id:7,stageName:'A & B',kind:'SOLO' as const,email:'artist@example.com',phone:null,genre:null,notes:null,status:'ACTIVE' as const,deletedAt:null,createdAt:new Date('2028-01-01T00:00:00Z'),updatedAt:new Date('2028-01-01T00:00:00Z')};
  const state:{invitation:null|Record<string,unknown>;audit:Record<string,unknown>[]}={invitation:null,audit:[]};
  const controls: {
    failClaim?: boolean;
    failAcceptedOutcome?: boolean;
    failDetail?: boolean;
    failNextCommit?: boolean;
    databaseResponseNow?: Date;
    onAuthorize?: () => void;
    onInvitationPage?: (filter: Prisma.Sql) => void;
    onArtistLock?: () => void;
    onInvitationLock?: () => void;
    onAssignmentConflictQuery?: () => void;
    afterClaimCommit?: (claim: DeliveryJournalEntry) => Promise<void>;
  } = {};
  if(seedInvitation||initialStatus!=='PENDING'||deadline!=='2030-01-01T11:00:00.000Z')state.invitation={id:42,programId:2,artistId:7,startsAt:new Date('2030-01-01T12:30:00.000Z'),endsAt:new Date('2030-01-01T13:30:00.000Z'),content:'Acoustic set',fee:0,responseDeadline:new Date(deadline),acceptToken:'1'.repeat(64),declineToken:'2'.repeat(64),status:initialStatus,createdAt:new Date('2029-01-01T00:00:00Z'),updatedAt:new Date('2029-01-01T00:00:00Z')};
  const employee={id:1,fullName:'Event staff',status:'ACTIVE',deletedAt:null,employeeRoles:[{role:{name:'EVENT_STAFF',rolePermissions:[{permission:{code:'events.manage'}}]}}]};
  const session={employeeId:employee.id,expiresAt:new Date(Date.now()+3_600_000),updatedAt:new Date(),employee};
  const fullInvitation=()=>state.invitation?{...state.invitation,artist,program}:null;
  let rawQueryCount=0;
  const fakeTx={
    $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
      const sql = query.join('');
      if (sql.includes('FROM auth_sessions') && sql.includes('FOR UPDATE')) {
        controls.onAuthorize?.();
        return values[0] === staffTokenDigest ? [{ id: session.employeeId }] : [];
      }
      if (sql.includes('WITH filtered')) {
        rawQueryCount++;
        controls.onInvitationPage?.(values[0] as Prisma.Sql);
        return rawRows;
      }
      if (sql.includes('FROM artists') && sql.includes('FOR UPDATE')) controls.onArtistLock?.();
      if (sql.includes('FROM artist_invitations') && sql.includes('FOR UPDATE')) controls.onInvitationLock?.();
      return [];
    },
    $executeRaw: async (query: TemplateStringsArray, status: string, id: number) => {
      assert.match(query.join(''), /response_deadline > CURRENT_TIMESTAMP\(3\)/);
      const row = state.invitation;
      if (row?.id !== id || row.status !== 'PENDING' ||
          (row.responseDeadline as Date) <= (controls.databaseResponseNow ?? new Date())) return 0;
      row.status = status;
      return 1;
    },
    authSession: {
      findUnique: async ({ where }: { where: { tokenDigest: string } }) =>
        where.tokenDigest === staffTokenDigest ? session : null,
      update: async () => session,
    },
    program:{findUnique:async()=>program},
    serviceArea:{findUnique:async()=>({id:3,name:'Acoustic',kind:'ACOUSTIC',status:'ACTIVE',deletedAt:null})},
    artist:{findUnique:async()=>artist},
    artistInvitation:{
      findUnique:async()=>fullInvitation(),
      findFirst: async (args: { where?: { artistId?: unknown; id?: unknown; programId?: unknown }; include?: unknown }) => {
        if (args.where?.artistId !== undefined) return null;
        if (controls.failDetail && args.include) throw new Error('Cannot load invitation details');
        return fullInvitation();
      },
      create:async(args:{data:Record<string,unknown>})=>{state.invitation={...args.data,id:42,createdAt:new Date(),updatedAt:new Date()};return state.invitation;},
      updateMany:async(args:{where:{status?:string};data:{status:string}})=>{if(state.invitation&&(!args.where.status||state.invitation.status===args.where.status)){state.invitation.status=args.data.status;return {count:1};}return {count:0};},
    },
    artistAssignment: {
      findFirst: async () => {
        controls.onAssignmentConflictQuery?.();
        return null;
      },
    },
    auditLog:{
      findMany: async () => state.audit.filter((row) => row.entityType === 'ArtistInvitationDelivery'),
      findFirst:async(args:{where?:{entityType?:string;action?:string}})=>{
        const matches=state.audit.filter((row)=>row.entityType===args.where?.entityType&&(!args.where?.action||row.action===args.where.action));
        return matches.at(-1)??null;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const details = data.details as { state?: string } | undefined;
        if (data.entityType === 'ArtistInvitationDelivery' &&
          ((controls.failClaim && details?.state === 'CLAIMED') ||
          (controls.failAcceptedOutcome && details?.state === 'SENT'))) {
          throw new Error('Cannot persist invitation delivery journal');
        }
        const row = { ...data, id: BigInt(state.audit.length + 1), createdAt: new Date() };
        state.audit.push(row);
        return row;
      },
    },
  };
  const client=getPrisma('mysql://user:password@127.0.0.1:3306/unused');
  const transaction = context.mock.fn(async (work: (tx: Prisma.TransactionClient) => Promise<unknown>, _options: { isolationLevel: Prisma.TransactionIsolationLevel }) => {
    const auditCount = state.audit.length;
    const invitation = state.invitation && { ...state.invitation };
    let result: unknown;
    try {
      result = await work(fakeTx as unknown as Prisma.TransactionClient);
      if (controls.failNextCommit) {
        controls.failNextCommit = false;
        throw new Error('Cannot commit the SMTP preflight transaction');
      }
    } catch (error) {
      state.invitation = invitation;
      state.audit.length = auditCount;
      throw error;
    }
    const claim = state.audit.slice(auditCount)
      .filter((entry) => entry.entityType === 'ArtistInvitationDelivery')
      .map((entry) => entry.details as DeliveryJournalEntry)
      .find((entry) => entry.state === 'CLAIMED');
    if (claim) await controls.afterClaimCommit?.(claim);
    return result;
  });
  Object.defineProperty(client,'$transaction',{value:transaction,configurable:true});
  return {state,artist,controls,transaction,get rawQueryCount(){return rawQueryCount;}};
}

test('invitation listing returns filtered totals and empty beyond-end items from one page query',async(context)=>{
  useInvitationClock(context);
  const countRow={totalItems:27n,id:null,programId:null,artistId:null,startsAt:null,endsAt:null,content:null,fee:null,responseDeadline:null,status:null,createdAt:null,updatedAt:null,artistName:null,artistEmail:null,delivery:null,response:null,respondedAt:null};
  const db=mockInvitationDatabase(context,'PENDING','2030-01-01T11:00:00.000Z',false,[countRow]);
  context.after(disconnectDatabase);
  const result=await listInvitationService(staffToken,2,listInvitations.parse({page:'4',pageSize:'10',status:'EXPIRED'}));
  assert.deepEqual(result,{items:[],pagination:{page:4,pageSize:10,totalItems:27,totalPages:3}});
  assert.equal(db.rawQueryCount,1);
  assert.equal(db.transaction.mock.calls[0]?.arguments[1].isolationLevel, 'RepeatableRead');
});

test('listing uses the same post-authorization time for its expiry filter and DTO', async (context) => {
  const deadline = new Date('2030-01-01T11:00:00Z');
  const beforeDeadline = new Date('2030-01-01T10:59:59Z');
  useInvitationClock(context, beforeDeadline.toISOString());
  const row = {
    totalItems: 1n, id: 42, programId: 2, artistId: 7, startsAt: deadline, endsAt: deadline,
    content: 'Set', fee: 0, responseDeadline: deadline, status: 'PENDING', createdAt: beforeDeadline, updatedAt: deadline,
  };
  const { controls } = mockInvitationDatabase(context, 'PENDING', deadline.toISOString(), true, [row]);
  context.after(disconnectDatabase);
  controls.onAuthorize = () => context.mock.timers.setTime(deadline.getTime());
  controls.onInvitationPage = (filter) => assert.deepEqual(filter.values, [2, deadline]);

  const result = await listInvitationService(staffToken, 2, listInvitations.parse({ status: 'EXPIRED' }));
  assert.equal(result.items[0]?.status, 'EXPIRED');
  assert.equal(result.items[0]?.title, 'Artist invitation: Acoustic night');
  assert.equal(result.items[0]?.updatedAt, deadline.toISOString());
  assert.equal(result.pagination.totalItems, 1);

  context.mock.timers.setTime(beforeDeadline.getTime());
  controls.onAuthorize = undefined;
  controls.onInvitationPage = (filter) => {
    assert.deepEqual(filter.values, [2, beforeDeadline]);
    context.mock.timers.setTime(deadline.getTime() + 1);
  };
  const pending = await listInvitationService(staffToken, 2, listInvitations.parse({ status: 'PENDING' }));
  assert.equal(pending.items[0]?.status, 'PENDING');
  assert.equal(pending.pagination.totalItems, 1);
});

const performance = {
  artistId: 7,
  startsAt: '2030-01-01T12:30:00Z',
  endsAt: '2030-01-01T13:30:00Z',
  content: 'Acoustic set',
  fee: 0,
  responseDeadline: '2030-01-01T12:15:00Z',
};

const beforeResponseDeadline = '2030-01-01T12:14:30Z';

test('actual invitation service preserves PENDING after SMTP failure and retries the same offer and links',async(context)=>{
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET='f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN='https://events.example';
  const {state}=mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const messages:Parameters<typeof sendMail>[0][]=[];
  let attempt=0;
  const mailer:typeof sendMail=async(message)=>{messages.push(message);attempt++;if(attempt===1)throw Object.assign(new Error('SMTP rejected the message'), { responseCode: 451 });};
  const created=await createInvitationService(staffToken,2,performance,mailer);
  assert.equal(state.invitation?.status,'PENDING');
  assert.equal(created.status,'PENDING');
  assert.equal(created.delivery.status,'FAILED');
  assert.equal(created.delivery.attempts,1);
  assert.equal(created.title, messages[0]?.subject);
  assert.equal(created.updatedAt, (state.invitation?.updatedAt as Date).toISOString());
  assert.ok(!JSON.stringify(state.audit.map((entry)=>entry.details)).includes('token='));
  const retried=await retryInvitationService(staffToken,2,42,{ mailer });
  assert.equal(retried.status,'PENDING');
  assert.equal(retried.delivery.status,'SENT');
  assert.equal(retried.delivery.attempts,2);
  assert.equal(messages[0]?.text,messages[1]?.text);
  assert.equal(messages[0]?.html,messages[1]?.html);
  assert.equal(state.audit.filter((entry)=>entry.action==='INVITATION_SENT').length,1);
});

test('creation returns the committed ID and journal state when the delivery claim fails', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  controls.failClaim = true;
  const mailer = context.mock.fn<typeof sendMail>(async () => {});
  const created = await createInvitationService(staffToken, 2, performance, mailer);

  assert.equal(created.id, 42);
  assert.equal(state.invitation?.id, created.id);
  assert.equal(created.delivery.status, 'PENDING');
  assert.equal(created.delivery.attempts, 0);
  assert.equal(created.deliveryWarning?.code, 'DELIVERY_ATTEMPT_UNAVAILABLE');
  assert.equal(mailer.mock.callCount(), 0);
});

test('retry returns a missing public origin error before claiming a delivery attempt', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  const publicOrigin = 'https://events.example';
  process.env.PUBLIC_APP_ORIGIN = publicOrigin;
  const { state } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const created = await createInvitationService(staffToken, 2, performance, async () => {
    throw Object.assign(new Error('SMTP rejected the message'), { responseCode: 451 });
  });
  assert.equal(created.delivery.status, 'FAILED');
  const auditCount = state.audit.length;
  const base = await serve(createApp(), context);

  delete process.env.PUBLIC_APP_ORIGIN;
  try {
    const response = await fetch(`${base}/api/v1/programs/2/invitations/${created.id}/retry-email`, {
      method: 'POST', headers: { cookie: `cafeinn_session=${staffToken}` },
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: {
        code: 'PUBLIC_ORIGIN_UNAVAILABLE',
        message: 'Set PUBLIC_APP_ORIGIN to the trusted public backend origin before sending invitations.',
      },
    });
    assert.equal(state.audit.length, auditCount);
    assert.deepEqual((await invitationDetailService(staffToken, 2, created.id)).delivery, created.delivery);
  } finally {
    process.env.PUBLIC_APP_ORIGIN = publicOrigin;
  }

  const mailer = context.mock.fn<typeof sendMail>(async () => {});
  const retried = await retryInvitationService(staffToken, 2, created.id, { mailer });
  assert.equal(retried.delivery.status, 'SENT');
  assert.equal(retried.delivery.attempts, 2);
  assert.equal(mailer.mock.callCount(), 1);
});

test('an accepted email without saved bookkeeping requires confirmation of the current attempt', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  controls.failAcceptedOutcome = true;
  const mailer = context.mock.fn<typeof sendMail>(async () => {});
  const created = await createInvitationService(staffToken, 2, performance, mailer);
  assert.equal(created.id, 42);
  assert.equal(created.delivery.status, 'CLAIMED');
  assert.equal(created.deliveryWarning?.code, 'DELIVERY_OUTCOME_UNRECORDED');
  assert.equal(mailer.mock.callCount(), 1);

  const claim = state.audit.at(-1)?.details as { state: string; leaseExpiresAt: string };
  assert.equal(claim.state, 'CLAIMED');
  claim.leaseExpiresAt = '2020-01-01T00:00:00Z';
  const unknown = await invitationDetailService(staffToken, 2, created.id);
  assert.equal(unknown.delivery.status, 'UNKNOWN');
  await assert.rejects(retryInvitationService(staffToken, 2, created.id, { mailer }), {
    code: 'DELIVERY_CONFIRMATION_REQUIRED',
  });
  await assert.rejects(retryInvitationService(staffToken, 2, created.id, { mailer, confirmUncertainAttempt: 2 }), {
    code: 'DELIVERY_ATTEMPT_CHANGED',
  });
  assert.equal(mailer.mock.callCount(), 1);

  controls.failAcceptedOutcome = false;
  const retried = await retryInvitationService(staffToken, 2, created.id, {
    mailer, confirmUncertainAttempt: unknown.delivery.attempts,
  });
  assert.equal(retried.delivery.status, 'SENT');
  assert.equal(retried.delivery.attempts, 2);
  assert.equal(mailer.mock.callCount(), 2);
  assert.deepEqual(mailer.mock.calls[0]?.arguments, mailer.mock.calls[1]?.arguments);
});

test('a replaced delivery claim cannot start SMTP', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const claimed = deferred();
  const resume = deferred();
  controls.afterClaimCommit = async (claim) => {
    if (claim.attempt === 1) {
      claimed.resolve();
      await resume.promise;
    }
  };
  const originalMailer = context.mock.fn<typeof sendMail>(async () => {});
  const replacementMailer = context.mock.fn<typeof sendMail>(async () => {});
  const first = createInvitationService(staffToken, 2, performance, originalMailer);

  try {
    await Promise.race([
      claimed.promise,
      first.then(() => { throw new Error('The original send finished before the claim pause'); }),
    ]);
    context.mock.timers.setTime(Date.now() + INVITATION_DELIVERY_LEASE_MS + 1);
    const retried = await retryInvitationService(staffToken, 2, 42, {
      mailer: replacementMailer, confirmUncertainAttempt: 1,
    });
    assert.equal(retried.delivery.status, 'SENT');
    assert.equal(retried.delivery.attempts, 2);
    assert.equal(replacementMailer.mock.callCount(), 1);
  } finally {
    resume.resolve();
    await first;
  }

  const created = await first;
  assert.equal(created.delivery.status, 'SENT');
  assert.equal(created.delivery.attempts, 2);
  assert.equal(originalMailer.mock.callCount(), 0);
  assert.equal(state.audit.filter((entry) => entry.action === 'INVITATION_SENT').length, 1);
});

test('an unresolved older send requires confirmation and its late acceptance blocks another resend', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const started = deferred();
  const accepted = deferred();
  const first = createInvitationService(staffToken, 2, performance, async () => {
    started.resolve();
    return accepted.promise;
  });
  const mailer = context.mock.fn<typeof sendMail>(async () => {
    throw Object.assign(new Error('SMTP rejected the replacement'), { responseCode: 451 });
  });

  try {
    await Promise.race([started.promise, first.then(() => assert.fail('The first SMTP attempt did not start'))]);
    context.mock.timers.setTime(Date.now() + INVITATION_DELIVERY_LEASE_MS + 1);
    const replaced = await retryInvitationService(staffToken, 2, 42, { mailer, confirmUncertainAttempt: 1 });
    assert.equal(replaced.delivery.status, 'UNKNOWN');
    assert.equal(replaced.delivery.attempts, 2);
    await assert.rejects(retryInvitationService(staffToken, 2, 42, { mailer }), {
      code: 'DELIVERY_CONFIRMATION_REQUIRED',
    });
  } finally {
    accepted.resolve();
    await first;
  }
  const created = await first;
  assert.equal(created.delivery.status, 'SENT');
  assert.equal(created.delivery.attempts, 2);
  assert.deepEqual(state.audit.filter((entry) => entry.action === 'INVITATION_SENT').map((entry) => entry.details), [
    { programId: 2, deliveryStatus: 'SENT', attempt: 1 },
  ]);
  await assert.rejects(retryInvitationService(staffToken, 2, 42, { mailer, confirmUncertainAttempt: 2 }), {
    code: 'DELIVERY_ALREADY_SUCCEEDED',
  });
  assert.equal(mailer.mock.callCount(), 1);
});

test('retry blocks stale recipients before claiming and checks for changes before SMTP', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { artist, state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const { id } = await createInvitationService(staffToken, 2, performance, async () => {
    throw Object.assign(new Error('SMTP rejected the message'), { responseCode: 451 });
  });
  const mailer = context.mock.fn<typeof sendMail>(async () => {});
  const original = artist.email;
  const updated = 'new-artist@example.com';
  const expectedError = { code: 'DELIVERY_RECIPIENT_CHANGED', message: /Withdraw this invitation/ };
  artist.email = updated;
  await assert.rejects(retryInvitationService(staffToken, 2, id, { mailer }), expectedError);
  assert.equal((await invitationDetailService(staffToken, 2, id)).delivery.attempts, 1);

  artist.email = original;
  controls.afterClaimCommit = async () => { artist.email = updated; };
  await assert.rejects(retryInvitationService(staffToken, 2, id, { mailer }), expectedError);
  assert.equal(mailer.mock.callCount(), 0);
  const journals = state.audit.filter((entry) => entry.entityType === 'ArtistInvitationDelivery');
  assert.ok(journals.every((entry) => (entry.details as DeliveryJournalEntry).recipient === original));
});

test('retry preserves the delivery outcome and marks the earlier invitation snapshot when readback fails', async (context) => {
  useInvitationClock(context, beforeResponseDeadline);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const created = await createInvitationService(staffToken, 2, performance, async () => {
    throw Object.assign(new Error('SMTP rejected the message'), { responseCode: 451 });
  });
  assert.equal(created.delivery.status, 'FAILED');

  let respondedAt: string | null = null;
  const mailer = context.mock.fn<typeof sendMail>(async () => {
    const token = responseToken(created.id, 'accept', state.invitation!.acceptToken as string);
    const response = await respondToInvitation(created.id, 'accept', token);
    assert.equal(response.status, 'ACCEPTED');
    respondedAt = response.respondedAt;
    context.mock.timers.setTime(Date.parse(performance.responseDeadline));
    controls.failDetail = true;
  });
  controls.failClaim = true;
  await assert.rejects(retryInvitationService(staffToken, 2, created.id, { mailer }), /Cannot persist invitation delivery journal/);
  assert.equal(mailer.mock.callCount(), 0);

  controls.failClaim = false;
  const retried = await retryInvitationService(staffToken, 2, created.id, { mailer });
  assert.equal(retried.id, created.id);
  assert.equal(retried.status, 'PENDING');
  assert.equal(retried.respondedAt, null);
  assert.equal(retried.snapshotStale, true);
  assert.equal(retried.delivery.status, 'SENT');
  assert.equal(retried.delivery.attempts, 2);
  assert.equal(retried.deliveryWarning?.code, 'DELIVERY_STATE_UNAVAILABLE');
  assert.ok(retried.deliveryWarning?.message);
  assert.equal(mailer.mock.callCount(), 1);
  assert.equal(state.audit.filter((entry) => entry.action === 'INVITATION_SENT').length, 1);

  controls.failDetail = false;
  const current = await invitationDetailService(staffToken, 2, created.id);
  assert.equal(current.status, 'ACCEPTED');
  assert.ok(respondedAt);
  assert.equal(current.respondedAt, respondedAt);
  assert.equal('snapshotStale' in current, false);
});

test('delivery fallback preserves the committed attempt when both journal update and detail read fail', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  controls.failAcceptedOutcome = true;
  const mailer = context.mock.fn<typeof sendMail>(async () => { controls.failDetail = true; });

  const created = await createInvitationService(staffToken, 2, performance, mailer);
  const journal = state.audit.at(-1)?.details as DeliveryJournalEntry;
  assert.equal(mailer.mock.callCount(), 1);
  assert.equal(journal.state, 'CLAIMED');
  assert.equal(journal.attempt, 1);
  assert.equal(created.snapshotStale, true);
  assert.equal(created.delivery.status, 'CLAIMED');
  assert.equal(created.deliveryWarning?.code, 'DELIVERY_OUTCOME_UNRECORDED');
  assert.ok(created.deliveryWarning?.message);
  assert.equal(created.delivery.attempts, journal.attempt);
});

test('an accepted invitation still returns a delivery conflict when its email was already sent', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const mailer = context.mock.fn<typeof sendMail>(async () => {});
  const created = await createInvitationService(staffToken, 2, performance, mailer);
  assert.equal(created.delivery.status, 'SENT');
  assert.ok(state.invitation);
  state.invitation.status = 'ACCEPTED';

  await assert.rejects(retryInvitationService(staffToken, 2, created.id, { mailer }), {
    status: 409, code: 'DELIVERY_ALREADY_SUCCEEDED',
  });
  assert.equal(mailer.mock.callCount(), 1);
});

test('retry fallback keeps the previous delivery fields when no claim starts', async (context) => {
  useInvitationClock(context, beforeResponseDeadline);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const mailer = context.mock.fn<typeof sendMail>(async () => {
    throw Object.assign(new Error('SMTP rejected the email'), { responseCode: 451 });
  });
  const created = await createInvitationService(staffToken, 2, performance, mailer);
  assert.equal(created.delivery.status, 'FAILED');
  controls.onInvitationLock = () => {
    context.mock.timers.setTime(Date.parse(performance.responseDeadline));
    controls.failDetail = true;
  };

  const retried = await retryInvitationService(staffToken, 2, created.id, { mailer });
  assert.equal(retried.snapshotStale, true);
  assert.deepEqual(retried.delivery, created.delivery);
  assert.equal(mailer.mock.callCount(), 1);
});

test('withdrawal rolls back its status change and audit if the response cannot be read', async (context) => {
  useInvitationClock(context);
  const { state, controls, transaction } = mockInvitationDatabase(context, 'PENDING', undefined, true);
  context.after(disconnectDatabase);
  controls.failDetail = true;

  await assert.rejects(withdrawInvitationService(staffToken, 2, 42, 'Lineup changed'), /Cannot load invitation details/);
  assert.equal(transaction.mock.callCount(), 1);
  assert.equal(state.invitation?.status, 'PENDING');
  assert.equal(state.audit.length, 0);

  controls.failDetail = false;
  const withdrawn = await withdrawInvitationService(staffToken, 2, 42, 'Lineup changed');
  assert.equal(withdrawn.status, 'SUPERSEDED');
  assert.equal(transaction.mock.callCount(), 2);
  assert.equal(state.audit.length, 1);
  const repeated = await withdrawInvitationService(staffToken, 2, 42, 'Lineup changed');
  assert.equal(repeated.status, 'SUPERSEDED');
  assert.equal(state.audit.length, 1);
});

test('withdrawal at the database deadline leaves the invitation expired and writes no audit', async (context) => {
  const deadline = '2030-01-01T11:00:00.000Z';
  useInvitationClock(context, '2030-01-01T10:59:59.900Z');
  const { state, controls } = mockInvitationDatabase(context, 'PENDING', deadline, true);
  context.after(disconnectDatabase);
  controls.databaseResponseNow = new Date(deadline);
  const base = await serve(createApp(), context);

  const response = await fetch(`${base}/api/v1/programs/2/invitations/42/withdraw`, {
    method: 'POST',
    headers: { cookie: `cafeinn_session=${staffToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'Lineup changed' }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'INVITATION_NOT_PENDING');
  assert.equal(state.invitation?.status, 'PENDING');
  assert.equal(state.audit.length, 0);
});

test('SMTP outcome is recorded when the preflight commit fails after submission starts', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const mailer = context.mock.fn<typeof sendMail>(async () => {
    controls.failNextCommit = true;
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  const created = await createInvitationService(staffToken, 2, performance, mailer);
  assert.equal(controls.failNextCommit, false);
  assert.equal(mailer.mock.callCount(), 1);
  assert.equal(created.delivery.status, 'SENT');
  assert.equal(created.delivery.attempts, 1);
  assert.equal(created.deliveryWarning, undefined);
  assert.equal(state.audit.filter((entry) => entry.action === 'INVITATION_SENT').length, 1);
});

test('a database failure before calling SMTP allows retry without uncertain-send confirmation', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  controls.afterClaimCommit = async () => {
    controls.afterClaimCommit = undefined;
    controls.onInvitationLock = () => {
      controls.onInvitationLock = undefined;
      throw new Error('Cannot lock the invitation before SMTP submission');
    };
  };
  const mailer = context.mock.fn<typeof sendMail>(async () => {});

  const created = await createInvitationService(staffToken, 2, performance, mailer);
  assert.equal(mailer.mock.callCount(), 0);
  assert.equal(created.delivery.status, 'FAILED');
  assert.equal(created.deliveryWarning?.code, 'DELIVERY_ATTEMPT_UNAVAILABLE');
  assert.ok(created.deliveryWarning?.message);

  const retried = await retryInvitationService(staffToken, 2, created.id, { mailer });
  assert.equal(retried.delivery.status, 'SENT');
  assert.equal(mailer.mock.callCount(), 1);
});

test('SMTP does not start when the invitation expires after the claim commits', async (context) => {
  useInvitationClock(context, beforeResponseDeadline);
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  const deadline = Date.parse(performance.responseDeadline);
  controls.afterClaimCommit = async (claim) => {
    assert.ok(Date.parse(claim.leaseExpiresAt!) > deadline);
    context.mock.timers.setTime(deadline);
  };
  const mailer = context.mock.fn<typeof sendMail>(async () => {});

  const created = await createInvitationService(staffToken, 2, performance, mailer);
  assert.equal(created.status, 'EXPIRED');
  assert.equal(created.delivery.attempts, 1);
  assert.equal(mailer.mock.callCount(), 0);
  assert.equal(state.audit.filter((entry) => entry.action === 'INVITATION_SENT').length, 0);
});

test('creation checks the deadline after waiting for artist locks', async (context) => {
  process.env.EVENT_INVITATION_SECRET = 'f'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  useInvitationClock(context, beforeResponseDeadline);
  const { state, controls } = mockInvitationDatabase(context);
  context.after(disconnectDatabase);
  controls.onArtistLock = () => context.mock.timers.setTime(new Date('2030-01-01T12:15:00Z').getTime());
  const mailer = context.mock.fn<typeof sendMail>(async () => {});

  await assert.rejects(createInvitationService(staffToken, 2, performance, mailer), { code: 'INVALID_INVITATION_INTERVAL' });
  assert.equal(state.invitation, null);
  assert.equal(state.audit.length, 0);
  assert.equal(mailer.mock.callCount(), 0);

  const created = await createInvitationService(staffToken, 2, { ...performance, responseDeadline: '2030-01-01T12:20:00Z' }, mailer);
  assert.equal(created.id, 42);
  assert.equal(created.delivery.status, 'SENT');
  assert.equal(mailer.mock.callCount(), 1);
});

test('email link previews stay read-only and only a confirmed POST records the first choice', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'e'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state } = mockInvitationDatabase(context, 'PENDING', '2030-01-01T11:00:00.000Z', true);
  context.after(disconnectDatabase);
  const accept = responseToken(42, 'accept', '1'.repeat(64));
  const decline = responseToken(42, 'decline', '2'.repeat(64));
  const base = `${await serve(createApp(), context)}/invitation-response/42`;
  const acceptLink = `${base}/accept?token=${accept}`;
  const declineLink = `${base}/decline?token=${decline}`;
  const post = (choice: 'accept' | 'decline', token: string) => fetch(`${base}/${choice}`, {
    method: 'POST', body: new URLSearchParams({ token }),
  });

  for (const [link, choice, token] of [[declineLink, 'decline', decline], [acceptLink, 'accept', accept]]) {
    const preview = await fetch(link);
    assert.equal(preview.status, 200);
    const html = await preview.text();
    assert.ok(html.includes(`<form method="post" action="/invitation-response/42/${choice}">`));
    assert.ok(html.includes(`name="token" value="${token}"`));
    assert.match(html, /Confirm your selected response/);
    assert.match(html, /Artist invitation: Acoustic night/);
    assert.match(html, /Acoustic set/);
    assert.match(html, /19:30.*20:30/);
    assert.match(html, /Performance fee<\/dt><dd>0 VND/);
    assert.match(html, /Respond by<\/dt><dd>.*18:00/);
    assert.equal(state.invitation?.status, 'PENDING');
    assert.equal(state.audit.length, 0);
  }

  const wrongChoice = await post('decline', accept);
  assert.equal(wrongChoice.status, 404);
  assert.match(await wrongChoice.text(), /invalid/);
  const queryOnly = await fetch(acceptLink, {
    method: 'POST', body: new URLSearchParams({ unexpected: 'field' }),
  });
  assert.equal(queryOnly.status, 400);
  assert.equal(state.invitation?.status, 'PENDING');
  assert.equal(state.audit.length, 0);

  const confirmed = await post('accept', accept);
  assert.equal(confirmed.status, 200);
  assert.match(await confirmed.text(), /accepted response has been recorded/);
  for (const result of [await fetch(declineLink), await post('decline', decline)]) {
    assert.equal(result.status, 200);
    const html = await result.text();
    assert.match(html, /already recorded as accepted/);
    assert.doesNotMatch(html, /<form/);
  }
  assert.equal(state.invitation?.status, 'ACCEPTED');
  assert.equal(state.audit.filter((entry) => entry.action === 'INVITATION_RESPONDED').length, 1);
});

test('a replacement invitation can be accepted after the published program interval ends', async (context) => {
  useInvitationClock(context, '2030-01-02T10:00:00Z');
  process.env.EVENT_INVITATION_SECRET = 'e'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state } = mockInvitationDatabase(context, 'PENDING', '2030-01-02T11:00:00.000Z', true);
  context.after(disconnectDatabase);
  assert.ok(state.invitation);
  state.invitation.startsAt = new Date('2030-01-02T12:30:00Z');
  state.invitation.endsAt = new Date('2030-01-02T13:30:00Z');
  const token = responseToken(42, 'accept', '1'.repeat(64));
  const url = `${await serve(createApp(), context)}/invitation-response/42/accept`;

  assert.equal((await fetch(`${url}?token=${token}`)).status, 200);
  const response = await fetch(url, { method: 'POST', body: new URLSearchParams({ token }) });
  assert.equal(response.status, 200);
  assert.equal(state.invitation.status, 'ACCEPTED');
});

test('expired invitations reject both preview and confirmation without writing a response', async (context) => {
  useInvitationClock(context);
  process.env.EVENT_INVITATION_SECRET = 'e'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state } = mockInvitationDatabase(context, 'PENDING', '2020-01-01T11:00:00.000Z', true);
  context.after(disconnectDatabase);
  const token = responseToken(42, 'accept', '1'.repeat(64));
  const url = `${await serve(createApp(), context)}/invitation-response/42/accept`;
  const responses = [
    await fetch(`${url}?token=${token}`),
    await fetch(url, { method: 'POST', body: new URLSearchParams({ token }) }),
  ];
  for (const response of responses) {
    assert.equal(response.status, 410);
    assert.match(await response.text(), /expired/);
  }
  assert.equal(state.invitation?.status, 'PENDING');
  assert.equal(state.audit.length, 0);
});

test('an acceptance is rejected when the response deadline passes during the conflict query', async (context) => {
  const deadline = '2030-01-01T11:00:00.000Z';
  useInvitationClock(context, '2030-01-01T10:59:59.900Z');
  process.env.EVENT_INVITATION_SECRET = 'e'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context, 'PENDING', deadline, true);
  context.after(disconnectDatabase);
  const conflictQuery = context.mock.fn(() => context.mock.timers.setTime(Date.parse(deadline)));
  controls.onAssignmentConflictQuery = conflictQuery;
  const token = responseToken(42, 'accept', '1'.repeat(64));
  const base = await serve(createApp(), context);

  const response = await fetch(`${base}/invitation-response/42/accept`, {
    method: 'POST', body: new URLSearchParams({ token }),
  });
  const html = await response.text();
  assert.equal(conflictQuery.mock.callCount(), 1);
  assert.equal(response.status, 410);
  assert.match(html, /expired/i);
  assert.equal(state.invitation?.status, 'PENDING');
  assert.equal(state.audit.filter((entry) => entry.action === 'INVITATION_RESPONDED').length, 0);
});

test('a response at the database deadline returns 410 even while the application clock is earlier', async (context) => {
  const deadline = '2030-01-01T11:00:00.000Z';
  useInvitationClock(context, '2030-01-01T10:59:59.900Z');
  process.env.EVENT_INVITATION_SECRET = 'e'.repeat(64);
  process.env.PUBLIC_APP_ORIGIN = 'https://events.example';
  const { state, controls } = mockInvitationDatabase(context, 'PENDING', deadline, true);
  context.after(disconnectDatabase);
  controls.databaseResponseNow = new Date(deadline);

  const token = responseToken(42, 'decline', '2'.repeat(64));
  const base = await serve(createApp(), context);
  const response = await fetch(`${base}/invitation-response/42/decline`, {
    method: 'POST', body: new URLSearchParams({ token }),
  });
  assert.equal(response.status, 410);
  assert.match(await response.text(), /expired/i);
  assert.equal(state.invitation?.status, 'PENDING');
  assert.equal(state.audit.length, 0);
});

test('Swagger lists every invitation endpoint with declared path parameters and schemas',()=>{
  const paths=openApiDocument.paths;
  const pathNames=Object.keys(paths);
  assert.ok(pathNames.includes('/invitation-response/{invitationId}/{choice}'));
  assert.ok(pathNames.includes('/api/v1/programs/{programId}/invitations'));
  const response = paths['/invitation-response/{invitationId}/{choice}'];
  const retry = paths['/api/v1/programs/{programId}/invitations/{invitationId}/retry-email'].post;
  const created = paths['/api/v1/programs/{programId}/invitations'].post.responses[201] as {
    content: { 'application/json': { schema: { required: string[] } } };
  };
  const requiredFields = created.content['application/json'].schema.required;
  assert.ok(requiredFields.includes('title'));
  assert.ok(requiredFields.includes('updatedAt'));
  assert.ok(retry.responses[503]);
  assert.match(retry.description, /SUPERSEDED/);
  assert.match(response.get.description, /read-only/);
  assert.ok(response.post.requestBody.content['application/x-www-form-urlencoded']);
  for(const [path,methods] of Object.entries(paths)){
    if (!path.endsWith('/invitations') && !path.includes('/invitations/') && !path.includes('/invitation-response/')) continue;
    const names=[...path.matchAll(/\{([^}]+)\}/g)].map((match)=>match[1]);
    for(const operation of Object.values(methods as Record<string,{parameters?:{name:string;in:string}[]}>)){
      for(const name of names)assert.ok(operation.parameters?.some((parameter)=>parameter.in==='path'&&parameter.name===name),`${path} is missing its ${name} path parameter`);
    }
  }
});
