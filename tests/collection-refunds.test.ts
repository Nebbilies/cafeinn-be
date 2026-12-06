import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { movementSummary } from '../src/modules/collection-refunds/collection-refunds.calculations.ts';
import { itemContributions, rankItems } from '../src/modules/collection-refunds/collection-refunds.items.ts';
import type { Movement } from '../src/modules/collection-refunds/collection-refunds.repository.ts';
import { collectionReportQuery } from '../src/modules/collection-refunds/collection-refunds.schema.ts';
import { serve } from './support/http-fixture.ts';

const period = collectionReportQuery.parse({ from: '2026-12-05T16:00:00Z', to: '2026-12-07T00:00:00Z' });
const sale = {
  kind: 'COLLECTION', id: 1, transactionId: 1, orderId: 2,
  occurredAt: new Date('2026-12-05T16:59:59.999Z'), source: 'ORDER_ITEMS',
  method: 'CASH', shiftId: 1, amount: '60000',
  settledAt: new Date('2026-12-05T17:00:00Z'), unknownSince: null,
} satisfies Movement;

test('BM27 sums allocations once, classifies distinct orders, buckets Vietnam time and retains older-order refunds', () => {
  const room = { ...sale, id: 3, transactionId: 2, occurredAt: sale.settledAt, source: 'ROOM_RENTAL', amount: '40000' } as const;
  const partial = { ...room, id: 4, transactionId: 3, orderId: 3, settledAt: null, amount: '10000' };
  const refund = { ...sale, id: 1, orderId: 41, kind: 'REFUND', occurredAt: room.occurredAt, amount: '15000' } as const;
  const report = movementSummary([sale, { ...sale, id: 2, source: 'EVENT_SURCHARGE', amount: '20000' }, room, partial, refund], period, false);
  assert.equal(report.dataStatus, 'COMPLETE');
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.summary, {
    collected: '130000', refunded: '15000', net: '115000', orderCount: 2,
    fullyCollectedOrderCount: 1, partiallyCollectedOrderCount: 1, unclassifiedOrderCount: 0,
    averagePayment: '65000.00',
    sources: [
      { source: 'ORDER_ITEMS', collected: '60000', refunded: '15000', net: '45000' },
      { source: 'EVENT_SURCHARGE', collected: '20000', refunded: '0', net: '20000' },
      { source: 'ROOM_RENTAL', collected: '50000', refunded: '0', net: '50000' },
    ],
  });
  assert.deepEqual(report.buckets.map((bucket) => [bucket.period, bucket.orderCount, bucket.fullyCollectedOrderCount]), [
    ['2026-12-05', 1, 0], ['2026-12-06', 2, 1],
  ]);
  const onlyRefund = movementSummary([refund], period, false).summary;
  assert.equal(onlyRefund.orderCount, 0);
  assert.equal(onlyRefund.net, '-15000');
  assert.equal(onlyRefund.averagePayment, '0.00');
});

test('BM27 keeps large amounts exact and separates incomplete evidence from partial settlement', () => {
  const report = movementSummary([{
    ...sale, amount: '9007199254740993', settledAt: null, unknownSince: sale.occurredAt,
  }], period, true);
  assert.equal(report.dataStatus, 'MISSING_DATA');
  assert.deepEqual(report.issues, ['MOVEMENT_EVIDENCE_MISSING', 'ORDER_SETTLEMENT_EVIDENCE_MISSING']);
  assert.equal(report.summary.collected, '9007199254740993');
  assert.equal(report.summary.averagePayment, '9007199254740993.00');
  assert.equal(report.summary.unclassifiedOrderCount, 1);
  assert.equal(report.summary.partiallyCollectedOrderCount, 0);
});

test('BM27 keeps original item sales and books a later return in the return period', () => {
  const items = [{ id: 72, orderId: 31, quantity: 3, unitPrice: 20_000, menuItem: { id: 5, name: 'Coffee' } }];
  const paid = itemContributions([{
    action: 'PAYMENT_CONFIRMED', orderId: null,
    detailsJson: JSON.stringify({ fullyPaidOrderIds: [31], paidItems: [{ orderItemId: 72, quantity: 3 }] }),
  }]);
  const returned = itemContributions([{
    action: 'REFUND_COMPLETED', orderId: 31,
    detailsJson: JSON.stringify({ returnedItems: [{ orderItemId: 72, quantity: 1 }] }),
  }]);
  assert.deepEqual(rankItems(paid.contributions, items).rows, [
    { menuItemId: 5, name: 'Coffee', quantity: 3, salesValue: '60000' },
  ]);
  assert.deepEqual(rankItems(returned.contributions, items).rows, [
    { menuItemId: 5, name: 'Coffee', quantity: -1, salesValue: '-20000' },
  ]);
  assert.equal(rankItems([...paid.contributions, ...paid.contributions], items).missing, true);
  assert.equal(rankItems(returned.contributions, [{ ...items[0], orderId: 99 }]).missing, true);
  assert.equal(itemContributions([{ action: 'REFUND_COMPLETED', orderId: 31, detailsJson: '{}' }]).missing, true);
});

test('BM27 validates its HTTP contract before storage access and exposes OpenAPI', async (context) => {
  const base = await serve(createApp(), context);
  const route = '/api/v1/collection-refund-reports';
  assert.equal((await fetch(base + route)).status, 401);
  const headers = { cookie: 'cafeinn_session=' + 'a'.repeat(64) };
  for (const query of [
    '', '?from=2026-12-05T00:00:00Z&to=2028-01-01T00:00:00Z',
    '?from=2026-12-05T00:00:00.1234Z&to=2026-12-06T00:00:00Z',
    '?from=2026-12-05T00:00:00Z&to=2026-12-06T00:00:00Z&eventId=1e2',
  ]) {
    const response = await fetch(base + route + query, { headers });
    assert.equal(response.status, 400, query);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  const { paths } = await (await fetch(base + '/api-docs.json')).json();
  assert.deepEqual(paths[route].get.security, [{ staffCookie: [] }]);
  assert.equal(paths[route].get.responses['200'].content['application/json'].schema.properties.summary.properties.net.type, 'string');
});
