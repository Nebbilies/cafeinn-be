import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { VIETNAM_OFFSET } from '../../src/common/constants/time.constants.ts';
import type { getPrisma } from '../../src/database/prisma.ts';
import type { Transaction } from '../../src/database/transaction.ts';
import { ROOM_BOOKING_ACCESS_LABEL } from '../../src/modules/bookings/bookings.online.verification.ts';
import {
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from './db-integration.ts';

export type BookingDatabase = ReturnType<typeof getPrisma>;

/** Half-hour grid boundary of an Asia/Ho_Chi_Minh calendar date, as an instant. */
export function vietnamInstant(date: string, time: string) {
  return new Date(`${date}T${time}:00${VIETNAM_OFFSET}`);
}

export type SeededRoom = { id: number; code: string; name: string };

export type RoomSeed = {
  name?: string;
  capacity?: number;
  hourlyRate?: number;
  minimumDurationMinutes?: number;
};

/** Seeds one room directly, for suites that place a stay without going through the room API. */
export function seedRoom(
  db: BookingDatabase,
  code: string,
  seed: RoomSeed = {},
): Promise<SeededRoom> {
  return db.studyRoom.create({
    data: {
      code,
      name: seed.name ?? `Room ${code}`,
      capacity: seed.capacity ?? 4,
      hourlyRate: seed.hourlyRate ?? 60_000,
      minimumDurationMinutes: seed.minimumDurationMinutes ?? 30,
      status: 'ACTIVE',
    },
    select: { id: true, code: true, name: true },
  });
}

export type RoomInput = {
  code: string;
  capacity: number;
  hourlyRate: number;
  minimumDurationMinutes: number;
};

/** Creates one room through the real staff endpoint, as the counter flow does. */
export async function createRoom(
  base: string,
  cookie: string,
  room: RoomInput,
): Promise<SeededRoom> {
  const created = await requestJson(base, 'POST', '/api/v1/rooms', cookie, {
    code: room.code,
    name: `Room ${room.code}`,
    capacity: room.capacity,
    hourlyRate: room.hourlyRate,
    minimumDurationMinutes: room.minimumDurationMinutes,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body as SeededRoom;
}

/** One resolvable signal the gated concurrency tests wait on instead of a fixed sleep. */
export function gatedSignal() {
  let signal!: () => void;
  const reached = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { reached, signal };
}

/** One gate that parks a worker at its real lock query until the peer has reached it too. */
export function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
}

type IdentityLockRace = {
  lockName: string;
  matched: number;
  signalFirst: () => void;
  signalSecond: () => void;
  gate: Promise<void>;
};

/** `$queryRaw` proxy that parks the first real `GET_LOCK` call until the second reaches it. */
function armIdentityLock(race: IdentityLockRace) {
  return (tx: Transaction) =>
    new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== '$queryRaw') return Reflect.get(target, property, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const rendered = strings.join('?');
          if (!/\bGET_LOCK\b/.test(rendered) || values[0] !== race.lockName) {
            return target.$queryRaw(strings, ...values);
          }
          race.matched += 1;
          if (race.matched > 1) {
            const query = target.$queryRaw(strings, ...values);
            race.signalSecond();
            return query;
          }
          const rows = await target.$queryRaw(strings, ...values);
          race.signalFirst();
          await race.gate;
          return rows;
        };
      },
    });
}

export type IdentityLockRaceOptions<First, Second> = {
  lockName: string;
  first: () => Promise<First>;
  second: () => Promise<Second>;
  firstLabel: string;
  secondLabel: string;
};

/**
 * Runs two HTTP workers through one gated advisory lock, so both are inside the critical section
 * at the same time. The wait signals the real `GET_LOCK` query, the gate is released inside the
 * `finally` that also settles every started worker, and the number of matched lock queries is
 * returned so a caller can prove both workers really passed through it.
 */
export async function raceAtIdentityLock<First, Second>(
  options: IdentityLockRaceOptions<First, Second>,
): Promise<{ matched: number; first: First; second: Second }> {
  const firstReached = gatedSignal();
  const secondReached = gatedSignal();
  const identityGate = gate();
  const race: IdentityLockRace = {
    lockName: options.lockName,
    matched: 0,
    signalFirst: firstReached.signal,
    signalSecond: secondReached.signal,
    gate: identityGate.opened,
  };
  let firstWorker: Promise<First> | undefined;
  let secondWorker: Promise<Second> | undefined;
  try {
    await withArmedTransactions(armIdentityLock(race), async () => {
      firstWorker = options.first();
      await waitForLockPoint(firstReached.reached, firstWorker, options.firstLabel);
      secondWorker = options.second();
      await waitForLockPoint(secondReached.reached, secondWorker, options.secondLabel);
    });
    if (!firstWorker || !secondWorker) {
      throw new Error(
        `${options.firstLabel} or ${options.secondLabel} was not started`,
      );
    }
    identityGate.release();
    const [first, second] = await Promise.all([firstWorker, secondWorker]);
    return { matched: race.matched, first, second };
  } finally {
    identityGate.release();
    await Promise.allSettled([firstWorker, secondWorker]);
  }
}

export type BookingMail = { to: string; subject: string; text: string };

export const ROOM_BOOKING_CHALLENGE_PATH =
  '/api/v1/public/room-bookings/verification';

export type PublicBookingPostOptions = {
  /** Explicit proxy address, so each scenario spends its own per-address budget. */
  address?: string;
  token?: string;
};

export type PublicBookingProof = {
  email: string;
  challenge: string;
  code: string;
};

/**
 * One anonymous caller of the public room booking routes. It allocates a distinct proxy address
 * per guest, so a per-address rate limit never leaks between scenarios, and reads the code the
 * flow mailed instead of reaching into storage.
 */
export function createPublicBookingClient(
  base: string,
  mails: readonly BookingMail[],
) {
  const senderAddresses = new Map<string, string>();
  let proxyAddress = 1;

  function addressFor(email: string) {
    let address = senderAddresses.get(email);
    if (address === undefined) {
      address = `198.51.100.${proxyAddress++}`;
      senderAddresses.set(email, address);
    }
    return address;
  }

  async function post(
    path: string,
    body?: unknown,
    options: PublicBookingPostOptions = {},
  ) {
    const headers: Record<string, string> = {
      'x-forwarded-for': options.address ?? '203.0.113.250',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (options.token !== undefined) {
      headers.authorization = `Bearer ${options.token}`;
    }
    const response = await fetch(base + path, {
      method: 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  function codeFromLastChallengeMail(email: string): string {
    const mail = mails.findLast(
      (candidate) =>
        candidate.to === email && candidate.subject.includes('Mã xác thực'),
    );
    assert.ok(mail, `verification mail for ${email}`);
    const code = /\b\d{6}\b/.exec(mail.text)?.[0];
    assert.ok(code, `six-digit code in ${mail.text}`);
    return code;
  }

  function challenge(email: string, address = addressFor(email)) {
    return post(ROOM_BOOKING_CHALLENGE_PATH, { email }, { address });
  }

  /** Requests one challenge and returns the signed reference plus the emailed code. */
  async function proof(email: string): Promise<PublicBookingProof> {
    const response = await challenge(email);
    assert.equal(response.status, 202, JSON.stringify(response.body));
    return {
      email,
      challenge: response.body.challenge as string,
      code: codeFromLastChallengeMail(email),
    };
  }

  return { addressFor, post, challenge, codeFromLastChallengeMail, proof };
}

/** Builds a management token in the documented wire format, so expiry can be exercised. */
export function signedBookingToken(
  email: string,
  expiresAt: number,
  secret: string,
): string {
  const payload = Buffer.from(
    JSON.stringify({ email, expiresAt }),
    'utf8',
  ).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(JSON.stringify([ROOM_BOOKING_ACCESS_LABEL, payload]))
    .digest('hex');
  return `${payload}.${signature}`;
}

/**
 * Audit rows that belong to exactly this booking, not to any other row of the same action.
 * `action` is limited to the booking lifecycle writes the suites assert on.
 */
export async function bookingAudits(
  db: BookingDatabase,
  action: 'BOOKING_CANCELLED' | 'BOOKING_HOLD_RELEASED',
  bookingId: number,
) {
  const rows = await db.auditLog.findMany({
    where: { action, entityType: 'room_bookings' },
    orderBy: { id: 'asc' },
  });
  return rows.filter(
    (row) => (row.entityKey as { id?: number } | null)?.id === bookingId,
  );
}
