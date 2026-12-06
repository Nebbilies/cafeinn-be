type Cell = string | number | bigint | null;

function csvCell(value: Cell) {
  if (value === null) return '';
  if (typeof value !== 'string') return String(value);
  const safe = /^[\t\r\n]|^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function serializeCsv(headers: readonly string[], rows: readonly (readonly Cell[])[]) {
  return [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
