import assert from 'node:assert/strict';
import test from 'node:test';
import { startHoldExpirySweep } from '../src/modules/bookings/bookings.expiry.ts';
import {
  DATABASE_WORKERS,
  startDatabaseWorkers,
  type DatabaseWorker,
} from '../src/server-workers.ts';

/** Waits until `ready` holds, yielding to the event loop instead of sleeping a fixed time. */
async function waitFor(ready: () => boolean, label: string): Promise<void> {
  for (let turns = 0; turns < 2_000; turns += 1) {
    if (ready()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${label}`);
}

/** Lets every already-scheduled timer and callback run before a later assertion. */
async function settle(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function stubWorker(
  name: string,
  starts: string[],
  stops: string[],
  failures: (() => void)[],
): DatabaseWorker {
  return {
    failureMessage: `${name} failed`,
    start: (onFailure) => {
      starts.push(name);
      failures.push(onFailure);
      return () => {
        stops.push(name);
        return Promise.resolve();
      };
    },
  };
}

test('the sweep runs its first pass immediately and never overlaps passes', async () => {
  let started = 0;
  let active = 0;
  let peak = 0;
  let failures = 0;
  let unblock!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    unblock = resolve;
  });

  const stop = startHoldExpirySweep(
    () => {
      failures += 1;
    },
    {
      intervalMs: 2,
      sweep: async () => {
        started += 1;
        active += 1;
        peak = Math.max(peak, active);
        await inFlight;
        active -= 1;
        return 0;
      },
    },
  );

  await waitFor(() => started === 1, 'the first sweep pass');
  // Ticks that fire while that pass is still in flight are skipped, not queued behind it.
  await settle(20);
  assert.equal(started, 1);
  assert.equal(peak, 1);
  assert.equal(failures, 0);

  unblock();
  await stop();
  const settled = started;
  await settle(20);
  assert.equal(started, settled, 'a stopped sweep starts no further pass');
  assert.equal(failures, 0);
});

test('a failed pass is reported without ending the sweep cadence', async () => {
  let attempts = 0;
  const reports: string[] = [];
  const stop = startHoldExpirySweep(
    () => reports.push('reported'),
    {
      intervalMs: 2,
      sweep: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('database unavailable');
        return 0;
      },
    },
  );

  await waitFor(() => attempts >= 2, 'a pass after the failed one');
  await stop();
  assert.ok(reports.length >= 1, 'the failed pass is reported to the caller');
});

test('stopping the sweep waits for the in-flight pass before it resolves', async () => {
  let passes = 0;
  let unblock!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const stop = startHoldExpirySweep(() => {}, {
    intervalMs: 2,
    sweep: async () => {
      passes += 1;
      await inFlight;
      return 0;
    },
  });

  await waitFor(() => passes === 1, 'the first sweep pass');
  let stopped = false;
  const stopping = stop().then(() => {
    stopped = true;
  });
  await settle(10);
  assert.equal(stopped, false, 'stop must not resolve while a pass is in flight');

  unblock();
  await stopping;
  const settled = passes;
  await settle(20);
  assert.equal(passes, settled, 'the stopped sweep has no pending cadence');
});

test('no database worker starts without a database, and every worker stops once with one', async () => {
  const starts: string[] = [];
  const stops: string[] = [];
  const failures: (() => void)[] = [];
  const reports: string[] = [];
  const workers = [
    stubWorker('hold-expiry', starts, stops, failures),
    stubWorker('event-expiry', starts, stops, failures),
  ];

  const idle = startDatabaseWorkers(undefined, (message) => reports.push(message), workers);
  assert.deepEqual(starts, [], 'liveness without a database starts no reconciler');
  await idle();
  assert.deepEqual(stops, []);

  const stop = startDatabaseWorkers(
    'mysql://user:password@127.0.0.1:3306/cafeinn',
    (message) => reports.push(message),
    workers,
  );
  assert.deepEqual(starts, ['hold-expiry', 'event-expiry']);
  assert.equal(failures.length, 2);

  failures[0]?.();
  assert.deepEqual(reports, ['hold-expiry failed']);

  await stop();
  assert.deepEqual(stops, ['hold-expiry', 'event-expiry']);
});

test('the shipped worker list includes the hold expiry sweep', () => {
  assert.deepEqual(
    DATABASE_WORKERS.map((worker) => worker.failureMessage),
    [
      'Unable to process one or more pending schedule notifications.',
      'Unable to reconcile one or more event booking holds.',
      'Unable to release one or more expired study-room holds.',
    ],
  );
  for (const worker of DATABASE_WORKERS) {
    assert.equal(typeof worker.start, 'function');
  }
});
