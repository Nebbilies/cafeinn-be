import type { Movement } from './collection-refunds.repository.ts';

export function movementDto({ settledAt: _settledAt, unknownSince: _unknownSince, occurredAt, ...row }: Movement) {
  return { ...row, occurredAt: occurredAt.toISOString() };
}
