/** Server timestamps are SQLite's `datetime('now')` (UTC, no zone marker) or ISO strings the browser made. */
export function parseServerDate(value: string | Date): Date {
  if (value instanceof Date) return value;
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

export function timeAgo(value: string | Date, now = Date.now()): string {
  const date = parseServerDate(value);
  const s = Math.max(0, Math.round((now - date.getTime()) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d} d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
