import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Award, Download, Loader2, MessageSquareWarning, Trash2 } from 'lucide-react';
import { REGRADE_BODY_MAX, type ReleasedGrade, type StudentAssignment } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { Markdown } from '../chat/Markdown.tsx';
import { useToast } from '../ui/Toast.tsx';
import { fmtTime, relative } from './status.ts';

/** The student's released grade: the total, then each question's points and the staff's feedback. */
export function GradeView({ grade }: { grade: ReleasedGrade }) {
  const bonus = Number(grade.bonusPoints) > 0;
  return (
    <div className="mt-2 rounded-xl border border-[var(--border)] p-3.5" data-testid="released-grade">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <Award size={15} className="self-center text-[var(--ok)]" />
        <span className="text-[13.5px] font-medium">Your grade</span>
        <span className="text-xl font-semibold tracking-tight">{grade.score}</span>
        <span className="text-[13px] text-[var(--muted)]">/ {grade.maxPoints}{bonus && ` (+${grade.bonusPoints} bonus available)`}</span>
        <span className="flex-1" />
        <span className="text-[11.5px] text-[var(--muted)]" title={`Released ${fmtTime(grade.releasedAt)}`}>updated {fmtTime(grade.updatedAt)}</span>
      </div>
      {grade.feedback && <Markdown text={grade.feedback} className="mt-2 text-[13px]" />}
      {grade.questions.length > 0 && (
        <table className="mt-2 w-full text-[13px]">
          <tbody>
            {grade.questions.map((q, i) => (
              <tr key={q.questionId} className="border-t border-[var(--border)] align-top">
                <td className="py-1.5 pr-3">{i + 1}. {q.title}{q.bonus && <span className="badge badge-ok ml-1.5 align-middle">bonus</span>}{q.feedback && <div className="mt-0.5 whitespace-pre-wrap text-[12.5px] text-[var(--text-2)]">{q.feedback}</div>}</td>
                <td className="py-1.5 text-right whitespace-nowrap">{q.score ?? '—'} <span className="text-[var(--muted)]">/ {q.maxPoints}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Saves the released grade as JSON: the same fields the page shows, one entry per question. */
export function downloadGrade(a: StudentAssignment, email: string) {
  const g = a.grade!;
  const data = {
    assignment: a.title, assignmentId: a.id, email, score: g.score, maxPoints: g.maxPoints, bonusPoints: g.bonusPoints, feedback: g.feedback,
    questions: g.questions.map((q) => ({ question: q.title, questionId: q.questionId, score: q.score, maxPoints: q.maxPoints, bonus: q.bonus, feedback: q.feedback })),
    releasedAt: g.releasedAt, updatedAt: g.updatedAt,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: `${a.title.replace(/[^\w.-]+/g, '-')}-grade.json` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The regrade request under a released grade: the deadline, the student's paragraph, and the staff's reply. */
export function RegradeBox({ a }: { a: StudentAssignment }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const r = a.regrade;
  const [text, setText] = useState(r?.request?.body ?? '');
  const [editing, setEditing] = useState(false);
  const done = (next: StudentAssignment) => { qc.setQueryData(['assignment', a.id], { assignment: next }); void qc.invalidateQueries({ queryKey: ['assignments'] }); setEditing(false); };
  const send = useMutation({
    mutationFn: () => api.requestRegrade(a.id, text),
    onSuccess: (res) => { done(res.assignment); notify('Regrade request sent.', 'success'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not send the request.', 'error'),
  });
  const withdraw = useMutation({
    mutationFn: () => api.withdrawRegrade(a.id),
    onSuccess: (res) => { done(res.assignment); setText(''); notify('Regrade request withdrawn.', 'info'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not withdraw the request.', 'error'),
  });
  if (!r) return null;
  const req = r.request;
  if (!req && !r.open) {
    return <div className="mt-2 text-[12.5px] text-[var(--muted)]">{r.dueAt ? `Regrade requests closed ${fmtTime(r.dueAt)}.` : 'Regrade requests are not open for this assignment.'}</div>;
  }
  const form = r.open && (!req || editing);
  return (
    <div className="mt-2 rounded-xl border border-[var(--border)] p-3.5" data-testid="regrade-box">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
        <MessageSquareWarning size={14} className="text-[var(--accent)]" />
        <span className="font-medium">Regrade request</span>
        {req && <span className={req.status === 'resolved' ? 'badge badge-ok' : 'badge badge-warn'}>{req.status === 'resolved' ? 'handled' : 'waiting for staff'}</span>}
        <span className="flex-1" />
        {r.dueAt && (r.open || new Date(r.dueAt).getTime() <= Date.now()) && <span className="text-[11.5px] text-[var(--muted)]">{r.open ? `open until ${fmtTime(r.dueAt)} (${relative(r.dueAt)})` : `closed ${fmtTime(r.dueAt)}`}</span>}
      </div>
      {form ? (
        <>
          <p className="mt-1.5 text-[12.5px] text-[var(--text-2)]">Specify which parts you believe should be regraded and explain why. You may submit only one regrade request per assignment, but you can edit it until the deadline. A human TA will review your request and make the final decision.</p>
          <p className="mt-1.5 text-[12.5px] text-[var(--text-2)]"><b>Note:</b> Submitting a regrade request will trigger a review of your entire homework, not just the specified parts. Your score may increase or decrease as a result.</p>
          <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={REGRADE_BODY_MAX} rows={5} className="input mt-2 text-[13px]" placeholder="e.g. Part 1(b): the plot you marked missing is Figure 3 on page 4 of my report." />
          <div className="mt-2 flex items-center gap-2">
            <button type="button" className="btn btn-primary btn-sm" disabled={send.isPending || !text.trim()} onClick={() => send.mutate()}>{send.isPending && <Loader2 size={12} className="spin" />} {req ? 'Save changes' : 'Send request'}</button>
            {req && <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setText(req.body); setEditing(false); }}>Cancel</button>}
            <span className="flex-1" />
            <span className="text-[11.5px] text-[var(--muted)]">{text.length} / {REGRADE_BODY_MAX}</span>
          </div>
        </>
      ) : req && (
        <>
          <div className="mt-1.5 whitespace-pre-wrap text-[13px]">{req.body}</div>
          <div className="mt-1 text-[11.5px] text-[var(--muted)]">sent {fmtTime(req.createdAt)}{req.updatedAt !== req.createdAt && req.status === 'open' ? ` · edited ${fmtTime(req.updatedAt)}` : ''}</div>
          {req.status === 'resolved' && (
            <div className="mt-2 rounded-lg bg-[var(--hover)] p-2.5 text-[13px]">
              <div className="mb-0.5 text-[11.5px] uppercase tracking-wide text-[var(--muted)]">Staff reply{req.resolvedAt ? ` · ${fmtTime(req.resolvedAt)}` : ''}</div>
              <div className="whitespace-pre-wrap">{req.response || 'Handled; see your grade above.'}</div>
            </div>
          )}
          {r.open && req.status === 'open' && (
            <div className="mt-2 flex gap-2">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setText(req.body); setEditing(true); }}>Edit</button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={withdraw.isPending} onClick={() => { if (confirm('Withdraw your regrade request?')) withdraw.mutate(); }}><Trash2 size={12} /> Withdraw</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function DownloadGradeButton({ a, email }: { a: StudentAssignment; email: string }) {
  return <button type="button" className="btn btn-secondary btn-sm" onClick={() => downloadGrade(a, email)} data-testid="download-grade"><Download size={13} /> Download (JSON)</button>;
}
