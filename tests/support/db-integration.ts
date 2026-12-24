import { setTimeout as delay } from 'node:timers/promises';
import { getPrisma } from '../../src/database/prisma.ts';
import { transaction, type Transaction } from '../../src/database/transaction.ts';

/** Sends one JSON request and parses the body, so guarded suites share one HTTP idiom. */
export async function requestJson(
  base: string,
  method: string,
  path: string,
  cookie?: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    headers: response.headers,
  };
}

/** Logs a seeded employee in through the real route and returns the session cookie and token. */
export async function login(base: string, identifier: string, password: string) {
  const res = await requestJson(base, 'POST', '/api/v1/auth/login', undefined, {
    identifier,
    password,
  });
  if (res.status !== 200 || !res.headers.get('set-cookie')) {
    throw new Error(`Login failed for ${identifier}: ${res.status}`);
  }
  const cookie = res.headers.get('set-cookie')?.split(';')[0] ?? '';
  return { cookie, token: cookie.replace(/^cafeinn_session=/, '') };
}

/**
 * True when the raw call is the `FOR UPDATE` row lock on `table` for the given row ID.
 * A `Prisma.join` interpolation arrives as one value wrapping the joined ID list.
 */
export function isRowLockOn(
  strings: readonly string[],
  values: readonly unknown[],
  table: string,
  id: number,
) {
  const rendered = strings.join('?');
  if (!/\bFOR\s+UPDATE\b/i.test(rendered) || !rendered.includes(table)) {
    return false;
  }
  return values.some((value) => {
    const parameters = (value as { values?: unknown } | null)?.values;
    return value === id || (Array.isArray(parameters) && parameters.includes(id));
  });
}

/** Normalize a tagged raw query and a `Prisma.sql` query into its text and values. */
export function rawQuery(
  first: unknown,
  rest: readonly unknown[],
): { strings: readonly string[]; values: readonly unknown[] } | null {
  if (Array.isArray(first)) {
    return { strings: first as readonly string[], values: rest };
  }
  const query = first as { strings?: unknown; values?: unknown } | null;
  if (Array.isArray(query?.strings) && Array.isArray(query.values)) {
    return { strings: query.strings as readonly string[], values: query.values };
  }
  return null;
}

/**
 * Wrap every transaction so `FOR UPDATE` locks on one table row trigger `onHit`
 * before or after the lock query executes. Keeps proxy setup hoisted out of
 * individual test bodies.
 */
export function createRowLockProbe(
  table: string,
  rowId: number,
  options: {
    timing?: 'before' | 'after';
    onHit?: (hit: number) => Promise<void> | void;
    onQuery?: (strings: readonly string[], values: readonly unknown[]) => void;
  } = {},
) {
  const timing = options.timing ?? 'after';
  const hits = { count: 0 };
  const arm = (tx: Transaction): Transaction =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== '$queryRaw') return Reflect.get(target, prop, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const query = rawQuery(strings, values);
          if (query === null) return target.$queryRaw(strings, ...values);
          options.onQuery?.(query.strings, query.values);
          if (!isRowLockOn(query.strings, query.values, table, rowId)) {
            return target.$queryRaw(strings, ...values);
          }
          if (timing === 'before') {
            hits.count += 1;
            await options.onHit?.(hits.count);
            return target.$queryRaw(strings, ...values);
          }
          const locked = await target.$queryRaw(strings, ...values);
          hits.count += 1;
          await options.onHit?.(hits.count);
          return locked;
        };
      },
    });
  return { arm, hits };
}

/**
 * Arms `arm` on every transaction Prisma opens while `run` is in flight, so the in-process
 * HTTP workers pass through the probe. The original client method is restored in `finally`.
 */
export async function withArmedTransactions<T>(
  arm: (tx: Transaction) => Transaction,
  run: () => Promise<T>,
): Promise<T> {
  const db = getPrisma();
  type TxWork = (tx: Transaction) => Promise<unknown>;
  const original = db.$transaction as (
    work: TxWork,
    options?: unknown,
  ) => Promise<unknown>;
  const armed = (work: TxWork, options?: unknown) =>
    original.call(db, (tx: Transaction) => work(arm(tx)), options);
  db.$transaction = armed as unknown as typeof db.$transaction;
  try {
    return await run();
  } finally {
    db.$transaction = original as unknown as typeof db.$transaction;
  }
}

/** Waits for a coordination signal, failing fast when the worker settles first or never signals. */
export async function waitForLockPoint(
  signal: Promise<void>,
  worker: Promise<unknown>,
  label: string,
) {
  const outcome = await Promise.race([
    signal.then(() => 'reached' as const),
    worker.then(() => {
      throw new Error(`${label} settled before reaching its lock query`);
    }),
    delay(5_000, 'timeout' as const, { ref: false }),
  ]);
  if (outcome === 'timeout') {
    throw new Error(`${label} did not reach its lock query within 5000 ms`);
  }
}

/** One release-once gate that lets a test hold and then free a worker. */
export function createGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, open: resolve };
}

/**
 * Empty every base table of the isolated schema except Prisma's migration
 * ledger. View definitions stay intact; foreign-key checks are disabled only
 * inside this connection so a suite can reset any seeded chain.
 */
export async function clearTestDatabase() {
  const db = getPrisma();
  const tables = await db.$queryRaw<{ name: string }[]>`
    SELECT table_name AS name
    FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_type = 'BASE TABLE'
      AND table_name <> '_prisma_migrations'`;
  await transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 0');
    try {
      for (const { name } of tables) {
        await tx.$executeRawUnsafe(`DELETE FROM \`${name}\``); // NOSONAR -- sequential cleanup on one connection.
      }
    } finally {
      await tx.$executeRawUnsafe('SET FOREIGN_KEY_CHECKS = 1');
    }
  });
}
