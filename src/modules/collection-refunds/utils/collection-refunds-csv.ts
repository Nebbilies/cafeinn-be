import { serializeCsv } from '../../../common/utils/csv.ts';
import type { movementSummary } from '../collection-refunds.calculations.ts';
import { movementDto } from '../collection-refunds.presenter.ts';
import type { Movement } from '../collection-refunds.repository.ts';
import { movementAmounts } from './collection-refunds-money.ts';

const exportColumns = [
  'record_type', 'data_status', 'issues', 'currency', 'kind', 'id', 'transaction_id', 'order_id',
  'occurred_at', 'source', 'method', 'shift_id', 'collected_vnd', 'refunded_vnd', 'net_vnd',
];

type ReportEvidence = Pick<ReturnType<typeof movementSummary>, 'dataStatus' | 'issues'>;

export function collectionCsv(movements: readonly Movement[], evidence: ReportEvidence) {
  const metadata = [
    'REPORT', evidence.dataStatus, evidence.issues.join('|'), 'VND',
    null, null, null, null, null, null, null, null, null, null, null,
  ];
  const rows = movements.map((movement) => {
    const row = movementDto(movement);
    const amounts = movementAmounts(row.kind, row.amount);
    return [
      'MOVEMENT', null, null, 'VND', row.kind, row.id, row.transactionId, row.orderId,
      row.occurredAt, row.source, row.method, row.shiftId, amounts.collected, amounts.refunded, amounts.net,
    ];
  });
  return serializeCsv(exportColumns, [metadata, ...rows]);
}
