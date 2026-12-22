/**
 * Deadline arithmetic, ported from v1's assignment-utils.js so the two apps
 * agree on what "late" and "closed" mean for the same rows.
 */
export type DeadlineRow = { due_at: string; late_due_at: string | null; allow_late: number; state: string; closed_at: string | null };

export type Deadlines = { dueAt: string; lateDueAt: string | null };

/** The student's deadlines after their extension, if any. */
export function effectiveDeadline(a: Pick<DeadlineRow, 'due_at' | 'late_due_at'>, extensionMillis = 0): Deadlines {
  const extension = Number.isSafeInteger(extensionMillis) && extensionMillis >= 0 ? extensionMillis : 0;
  const due = new Date(a.due_at).getTime() + extension;
  const late = a.late_due_at ? new Date(a.late_due_at).getTime() + extension : null;
  return { dueAt: new Date(due).toISOString(), lateDueAt: late !== null && Number.isFinite(late) ? new Date(late).toISOString() : null };
}

export type Timing = ({ status: 'on_time' | 'late' } | { status: 'closed'; reason: 'late_not_allowed' | 'late_cutoff_passed' }) & Deadlines;

/** How a submission made at `at` would be classified, or why it would be refused. */
export function submissionTiming(a: Pick<DeadlineRow, 'due_at' | 'late_due_at' | 'allow_late'>, extensionMillis: number, at: Date = new Date()): Timing {
  const deadlines = effectiveDeadline(a, extensionMillis);
  const t = at.getTime();
  if (t <= new Date(deadlines.dueAt).getTime()) return { status: 'on_time', ...deadlines };
  if (!a.allow_late) return { status: 'closed', reason: 'late_not_allowed', ...deadlines };
  if (deadlines.lateDueAt && t > new Date(deadlines.lateDueAt).getTime()) return { status: 'closed', reason: 'late_cutoff_passed', ...deadlines };
  return { status: 'late', ...deadlines };
}

/**
 * Whether the assignment itself still takes submissions. `grading` stays open
 * for rows v1's original finalisation bug left there; only Close, a terminal
 * state, or the student's own deadline stops submission.
 */
export function acceptsSubmissions(a: Pick<DeadlineRow, 'state' | 'closed_at'>): boolean {
  return (a.state === 'published' || a.state === 'grading') && !a.closed_at;
}

export type ClosedReason = 'deadline_passed' | 'late_cutoff_passed' | 'closed_by_staff' | 'archived';

/** Why no further submission is possible for this student, or null while one still is. */
export function closedReason(a: DeadlineRow, extensionMillis: number, at: Date = new Date()): ClosedReason | null {
  if (a.state === 'archived') return 'archived';
  if (!acceptsSubmissions(a)) return 'closed_by_staff';
  const timing = submissionTiming(a, extensionMillis, at);
  if (timing.status !== 'closed') return null;
  return timing.reason === 'late_cutoff_passed' ? 'late_cutoff_passed' : 'deadline_passed';
}

/** v1's display form of milli-points: "2.5", "10". */
export function formatMilliPoints(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) return '0';
  const whole = Math.floor(value / 1000);
  const fraction = String(value % 1000).padStart(3, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}
