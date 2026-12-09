import type { RevenueRange } from "../profit-revenue.repository.ts";
import { numericSourceKey } from "../profit-revenue-source.schema.ts";

export function withinRevenueRange(at: Date, { start, end }: RevenueRange) {
  return at >= start && at < end;
}

export function sourceRefs(events: { entityKey: unknown; entityType: string | null }[], entityType: string) {
  const ids = new Set<number>();
  let malformed = false;
  for (const event of events) {
    const key = numericSourceKey.safeParse(event.entityKey);
    if (event.entityType !== entityType || !key.success) malformed = true;
    else ids.add(key.data.id);
  }
  return { ids: [...ids], malformed };
}

export function eventsBySource<T extends { entityKey: unknown }>(events: T[]) {
  const bySource = new Map<number, T[]>();
  for (const event of events) {
    const key = numericSourceKey.safeParse(event.entityKey);
    if (!key.success) continue;
    const matches = bySource.get(key.data.id);
    if (matches) matches.push(event);
    else bySource.set(key.data.id, [event]);
  }
  return bySource;
}
