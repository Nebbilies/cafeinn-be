export function toDatabaseDate(value: string) {
  return new Date(`${value}T00:00:00.000Z`);
}

export function formatDatabaseDate(value: Date) {
  return value.toISOString().slice(0, 10);
}

export function monthEnd(date: string) {
  const value = toDatabaseDate(date);
  value.setUTCMonth(value.getUTCMonth() + 1, 0);
  return formatDatabaseDate(value);
}
