import { ApiError } from '../../../common/api-error.ts';
import { MAX_METRIC_ROWS } from '../operational-metrics.constants.ts';

export function assertMetricRowLimit(count: number) {
  if (count > MAX_METRIC_ROWS) throw new ApiError(422, 'OPERATIONAL_METRICS_TOO_LARGE');
}

export function boundedMetricRows<T>(rows: T[]) {
  assertMetricRowLimit(rows.length);
  return rows;
}
