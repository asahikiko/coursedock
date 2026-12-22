import type { Announcement, AnnouncementReply, AttendanceCheckin } from '@coursedock/contracts';

export const parseTime = (iso: string) => new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
export const fmtDateTime = (iso: string) => parseTime(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const fmtDate = (iso: string) => parseTime(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
export const fmtShortDate = (iso: string) => parseTime(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
export const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

const DAY = 86_400_000;

/** "Due in 3 days", "Due today, 18:00", "Overdue since 2 Sep": the deadline as a student reads it. */
export function deadlineLabel(iso: string, now = new Date()): { text: string; tone: 'ok' | 'warn' | 'danger' } {
  const due = parseTime(iso);
  const ms = due.getTime() - now.getTime();
  const time = due.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (ms < 0) return { text: `Overdue since ${fmtShortDate(iso)}`, tone: 'danger' };
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const days = Math.floor((due.getTime() - startOfToday) / DAY);
  if (days === 0) return { text: `Due today, ${time}`, tone: 'danger' };
  if (days === 1) return { text: `Due tomorrow, ${time}`, tone: 'warn' };
  if (days < 7) return { text: `Due in ${days} days`, tone: 'warn' };
  return { text: `Due ${fmtShortDate(iso)}`, tone: 'ok' };
}

/** The pin and archive schedule in words, for the staff list. */
export function scheduleLabels(a: Announcement, now = new Date()): string[] {
  const out: string[] = [];
  if (a.pinUntil === 'forever') out.push('Pinned');
  else if (a.pinned && a.pinUntil) out.push(`Pinned until ${fmtShortDate(a.pinUntil)}`);
  if (a.archivedBy === 'staff') out.push('Archived by staff');
  else if (a.archivedBy === 'schedule') out.push(`Auto-archived ${fmtShortDate(a.autoArchiveAt!)}`);
  else if (a.autoArchiveAt) {
    const days = Math.ceil((parseTime(a.autoArchiveAt).getTime() - now.getTime()) / DAY);
    out.push(days <= 1 ? 'Auto-archives tomorrow' : `Auto-archives in ${days} days`);
  }
  return out;
}

/** The first paragraph of the Markdown body, flattened for a card preview. */
export function excerpt(markdown: string, max = 180): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\$[^$\n]+\$|\\\([^)]*?\\\)/g, '(formula)')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_`>#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** How a check-in stands against the venue, in the words staff read next to a reply. */
export const VENUE_LABEL: Record<NonNullable<AttendanceCheckin['venue']>, { text: string; tone: 'ok' | 'warn' | 'danger' }> = {
  inside: { text: 'At the venue', tone: 'ok' },
  uncertain: { text: 'Near the venue', tone: 'warn' },
  outside: { text: 'Away from the venue', tone: 'danger' },
};

/** Where a check-in was, on a map staff can open. */
export const mapUrl = (c: Pick<AttendanceCheckin, 'latitude' | 'longitude'>) =>
  `https://www.openstreetmap.org/?mlat=${c.latitude}&mlon=${c.longitude}#map=18/${c.latitude}/${c.longitude}`;

// Names and replies are the students' own words: a cell that opens with = + - or @ would run as a formula in a spreadsheet.
const csvCell = (value: string | number | null) => {
  const text = value === null ? '' : String(value);
  const safe = typeof value === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The attendance sheet of one check: a row per person who replied, with their check-in when one was taken. */
export function attendanceCsv(replies: AnnouncementReply[]): string {
  const header = ['Name', 'Email', 'Institute', 'Replied at', 'Checked in at', 'Venue', 'Distance (m)', 'Latitude', 'Longitude', 'Accuracy (m)', 'IP address', 'IP country', 'Reply'];
  const rows = replies.map((r) => {
    const c = r.checkin;
    return [
      r.displayName, r.email, r.instituteLabel, r.firstReplyAt, c?.at ?? null, c?.venue ? VENUE_LABEL[c.venue].text : null, c?.distanceM ?? null,
      c?.latitude ?? null, c?.longitude ?? null, c && c.accuracyM !== null ? Math.round(c.accuracyM) : null, c?.ip ?? null, c?.ipCountry ?? null, r.messages[0]?.content ?? null,
    ];
  });
  return [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
