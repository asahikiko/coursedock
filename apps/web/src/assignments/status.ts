import type { StudentAssignment, ThreadAssignment } from '@coursedock/contracts';
import { parseTime } from '../announcements/format.ts';

export const fmtTime = (iso: string) => parseTime(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
/** Month and day only: the sidebar badge has no room for a year, and a deadline a year out is not the point. */
export const fmtDate = (iso: string) => parseTime(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

/** "in 3 days", "in 2 hours", "5 days ago". */
export function relative(iso: string, now = Date.now()): string {
  const diff = parseTime(iso).getTime() - now;
  const abs = Math.abs(diff);
  const unit = abs < 3600e3 ? [Math.max(1, Math.round(abs / 60e3)), 'minute'] as const : abs < 48 * 3600e3 ? [Math.round(abs / 3600e3), 'hour'] as const : [Math.round(abs / 86400e3), 'day'] as const;
  const text = `${unit[0]} ${unit[1]}${unit[0] === 1 ? '' : 's'}`;
  return diff >= 0 ? `in ${text}` : `${text} ago`;
}

export const fmtExtension = (millis: number) => {
  const hours = Math.round(millis / 3600e3);
  if (hours % 24 === 0) return `${hours / 24} day${hours === 24 ? '' : 's'}`;
  return `${hours} hour${hours === 1 ? '' : 's'}`;
};

type Standing = Pick<ThreadAssignment, 'submissionStatus' | 'closed' | 'canSubmit' | 'effectiveDueAt' | 'effectiveLateDueAt' | 'state'>;

/** One badge for the sidebar and the card, derived the same way in both. */
export function assignmentBadge(a: Standing | StudentAssignment, now = Date.now()): { short: string; label: string; className: string; title: string } {
  const due = parseTime(a.effectiveDueAt).getTime();
  if (a.submissionStatus === 'submitted_late') return { short: 'Late', label: 'Submitted late', className: 'badge-warn', title: 'Submitted after the deadline' };
  if (a.submissionStatus === 'submitted_on_time') return { short: 'Done', label: 'Submitted', className: 'badge-ok', title: 'Submitted on time' };
  if (a.state === 'archived') return { short: 'Archived', label: 'Archived', className: 'badge-muted', title: 'Archived by the course staff' };
  if (a.closed) return { short: 'Closed', label: 'Closed', className: 'badge-danger', title: a.state === 'closed' ? 'Closed by the course staff' : 'The deadline has passed' };
  if (due < now) return { short: 'Late', label: `Late work until ${a.effectiveLateDueAt ? fmtTime(a.effectiveLateDueAt) : 'further notice'}`, className: 'badge-warn', title: 'The deadline has passed; late work is still accepted' };
  const hours = (due - now) / 3600e3;
  if (hours < 24) return { short: relative(a.effectiveDueAt, now).replace('in ', ''), label: `Due ${relative(a.effectiveDueAt, now)}`, className: 'badge-danger', title: `Due ${fmtTime(a.effectiveDueAt)}` };
  if (hours < 72) return { short: relative(a.effectiveDueAt, now).replace('in ', ''), label: `Due ${relative(a.effectiveDueAt, now)}`, className: 'badge-warn', title: `Due ${fmtTime(a.effectiveDueAt)}` };
  return { short: fmtDate(a.effectiveDueAt), label: `Due ${fmtTime(a.effectiveDueAt)}`, className: 'badge-muted', title: `Due ${fmtTime(a.effectiveDueAt)}` };
}

export const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
