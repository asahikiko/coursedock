import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import clsx from 'clsx';
import { Award, ChevronDown, ChevronRight, ClipboardList, Download, FileUp, GitCommitHorizontal, History, Loader2, Send, X } from 'lucide-react';
import type { StudentAssignment, Submission } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { AssignmentBrief, pointsLabel } from './AssignmentBrief.tsx';
import { GradeView } from './GradeView.tsx';
import { useChat } from '../chat/context.tsx';
import { useToast } from '../ui/Toast.tsx';
import { assignmentBadge, fmtBytes, fmtTime, relative } from './status.ts';

const openKey = (id: number) => `d8-assignment-open:${id}`;

/**
 * The assignment card at the top of an assignment chat: what was set, when it
 * is due for this student, where they stand, and the only way to hand work in.
 * It is the thread's header, so it scrolls with the messages like the
 * announcement card does; a long brief never pushes the composer off screen.
 */
export function AssignmentCard({ assignmentId, threadId }: { assignmentId: number; threadId: number }) {
  const qc = useQueryClient();
  const store = useChat();
  const q = useQuery({ queryKey: ['assignment', assignmentId], queryFn: () => api.assignment(assignmentId) });
  const [open, setOpen] = useState<boolean>(() => { try { return localStorage.getItem(openKey(assignmentId)) !== '0'; } catch { return true; } });
  const [showHistory, setShowHistory] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => { try { localStorage.setItem(openKey(assignmentId), open ? '1' : '0'); } catch { /* ignore */ } }, [open, assignmentId]);
  // Deadline changes, extensions and receipts arrive as a chats refresh or an assignment event; either way, reload.
  const summary = store.threads.find((t) => t.id === threadId)?.assignment;
  const summaryKey = JSON.stringify(summary ?? null);
  useEffect(() => { void qc.invalidateQueries({ queryKey: ['assignment', assignmentId] }); }, [summaryKey, qc, assignmentId]);
  useEffect(() => {
    const onEvent = () => { void qc.invalidateQueries({ queryKey: ['assignment', assignmentId] }); void qc.invalidateQueries({ queryKey: ['submissions', assignmentId] }); };
    window.addEventListener('d8:assignment', onEvent);
    return () => window.removeEventListener('d8:assignment', onEvent);
  }, [qc, assignmentId]);

  const a = q.data?.assignment;
  if (!a) return q.isError ? null : <div className="mx-auto w-full max-w-3xl px-4 pb-1 pt-3 text-[12.5px] text-[var(--muted)] sm:px-6"><Loader2 size={12} className="spin mr-1 inline" /> Loading assignment…</div>;
  const badge = assignmentBadge(a);
  const running = Boolean(store.running[threadId]);
  const policy = [
    a.allowLate ? `Late work${a.effectiveLateDueAt ? ` until ${fmtTime(a.effectiveLateDueAt)}` : ' accepted'}` : 'No late work',
    a.allowResubmission ? 'Resubmission allowed' : 'One submission',
    pointsLabel(a.maxPoints, a.bonusPoints),
  ].filter(Boolean).join(' · ');

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-1 pt-3 sm:px-6">
      <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-sm)]">
        <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 sm:px-5">
          <button type="button" onClick={() => setOpen((o) => !o)} className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-left" aria-expanded={open}>
            <ClipboardList size={16} className="shrink-0 text-[var(--accent)]" />
            <span className="min-w-[8rem] flex-1 truncate text-[13.5px] font-medium">{a.title}</span>
            <span className={clsx('badge shrink-0', badge.className)} title={badge.title}><span className="sm:hidden">{badge.short}</span><span className="hidden sm:inline">{badge.label}</span></span>
            {a.grade && <span className="badge badge-ok shrink-0" title="Your grade has been released"><Award size={11} className="mr-0.5 inline" />{a.grade.score} / {a.grade.maxPoints}</span>}
            {open ? <ChevronDown size={14} className="shrink-0 text-[var(--muted)]" /> : <ChevronRight size={14} className="shrink-0 text-[var(--muted)]" />}
          </button>
          {a.canSubmit && (
            <button type="button" className="btn btn-primary btn-sm ml-auto shrink-0" onClick={() => setSubmitting(true)} disabled={running} title={running ? 'Wait for the AI TA to finish' : undefined}>
              <Send size={13} /> {a.latestSubmission ? 'Resubmit' : 'Submit current work'}
            </button>
          )}
        </div>
        {open && (
          <div className="fade-up px-4 pb-3.5 sm:px-5">
            <div className="text-[12.5px] text-[var(--text-2)]">
              Due <span className="font-medium text-[var(--text)]">{fmtTime(a.effectiveDueAt)}</span> ({relative(a.effectiveDueAt)})
              {a.extensionMillis > 0 && <span className="badge badge-ok ml-1.5">extension</span>} · {policy}
            </div>
            {a.grade && <GradeView grade={a.grade} />}
            {a.grade && (
              <div className="mt-1.5 text-[12.5px] text-[var(--muted)]">
                <Link to="/grades" className="text-[var(--accent)] hover:underline">Grades page</Link>: download this grade as JSON
                {a.regrade?.request ? ` · your regrade request is ${a.regrade.request.status === 'resolved' ? 'handled' : 'waiting for staff'}` : a.regrade?.open ? ` · request a regrade until ${fmtTime(a.regrade.dueAt!)}` : ''}.
              </div>
            )}
            <div className="mt-2">
              <AssignmentBrief instructions={a.instructions} questions={a.questions.map((qn) => ({ key: qn.id, title: qn.title, prompt: qn.prompt, maxPoints: qn.maxPoints, bonus: qn.bonus }))} />
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-[var(--muted)]">
              {a.latestSubmission ? (
                <span>Latest receipt <span className="font-mono text-[var(--text)]">{a.latestSubmission.receipt}</span> · version {a.latestSubmission.version} · {fmtTime(a.latestSubmission.submittedAt)}{a.latestSubmission.repository && <> · {a.latestSubmission.repository.fullName}@{a.latestSubmission.repository.commitSha.slice(0, 7)}</>}</span>
              ) : a.closed ? (
                <span>{a.closedReason === 'closed_by_staff' ? 'Closed by the course staff.' : a.closedReason === 'archived' ? 'Archived.' : 'The deadline has passed; no submission was made.'}</span>
              ) : (
                <span>Sending messages does not submit your work. <b>Submit current work</b> hands in this chat's transcript, the commit you name in your course repository, and your report.</span>
              )}
              {a.latestSubmission && !a.canSubmit && !a.closed && !a.allowResubmission && <span>· One submission only.</span>}
              <span className="flex-1" />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowHistory((s) => !s)}><History size={13} /> {showHistory ? 'Hide history' : 'Submission history'}</button>
            </div>
            {showHistory && <SubmissionHistory assignmentId={assignmentId} />}
          </div>
        )}
      </div>
      {submitting && <SubmitDialog a={a} onClose={() => setSubmitting(false)} />}
    </div>
  );
}

function SubmissionHistory({ assignmentId }: { assignmentId: number }) {
  const q = useQuery({ queryKey: ['submissions', assignmentId], queryFn: () => api.submissions(assignmentId) });
  const list = q.data?.submissions ?? [];
  if (q.isPending) return <div className="mt-2 text-[12.5px] text-[var(--muted)]"><Loader2 size={12} className="spin mr-1 inline" /> Loading…</div>;
  if (!list.length) return <div className="mt-2 text-[12.5px] text-[var(--muted)]">No submitted versions yet.</div>;
  return (
    <ul className="mt-2 space-y-2">
      {list.map((s) => <SubmissionRow key={s.id} s={s} />)}
    </ul>
  );
}

export function SubmissionRow({ s }: { s: Submission }) {
  const [expanded, setExpanded] = useState(s.active);
  return (
    <li className={clsx('rounded-xl border border-[var(--border)] px-3.5 py-2.5 text-[13px]', !s.active && 'opacity-80')}>
      <button type="button" onClick={() => setExpanded((e) => !e)} className="flex w-full flex-wrap items-center gap-2 text-left">
        <span className="font-medium">Version {s.version}</span>
        <span className={clsx('badge', s.status === 'late' ? 'badge-warn' : 'badge-ok')}>{s.status === 'late' ? 'late' : 'on time'}</span>
        {!s.active && <span className="badge badge-muted">superseded</span>}
        <span className="text-[var(--muted)]">{fmtTime(s.submittedAt)}</span>
        <span className="flex-1" />
        <span className="font-mono text-[11.5px] text-[var(--muted)]">{s.receipt}</span>
        {expanded ? <ChevronDown size={13} className="text-[var(--muted)]" /> : <ChevronRight size={13} className="text-[var(--muted)]" />}
      </button>
      {expanded && (
        <div className="mt-2 space-y-1.5">
          {s.note && <div className="rounded-lg bg-[var(--bg)] px-2.5 py-1.5 text-[12.5px]"><span className="text-[var(--muted)]">Note:</span> {s.note}</div>}
          {s.repository && <div className="flex items-center gap-1.5 text-[12.5px]"><GitCommitHorizontal size={13} className="text-[var(--muted)]" /> {s.repository.fullName} @ <span className="font-mono">{s.repository.commitSha.slice(0, 12)}</span>{s.repository.branch && <span className="text-[var(--muted)]">on {s.repository.branch}</span>}</div>}
          {s.artifacts.filter((a) => a.kind !== 'repository_commit').length === 0 && <div className="text-[12.5px] text-[var(--muted)]">No files in this version.</div>}
          <ul className="grid gap-1 sm:grid-cols-2">
            {s.artifacts.filter((a) => a.kind !== 'repository_commit').map((a) => (
              <li key={a.id} className="flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-[12.5px] hover:bg-[var(--hover)]">
                <span className={clsx('badge shrink-0', a.source === 'workspace' ? 'badge-muted' : 'badge-ok')}>{a.source === 'workspace' ? 'workspace' : a.source === 'assignment_chat' ? 'chat' : 'upload'}</span>
                {a.downloadUrl ? <a href={a.downloadUrl} download className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--text)]" title={a.repositoryPath ?? a.name}>{a.repositoryPath ?? a.name}</a> : <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--muted)]" title="The file is no longer on this server">{a.repositoryPath ?? a.name}</span>}
                <span className="shrink-0 text-[11px] text-[var(--muted)]">{fmtBytes(a.size)}</span>
                {a.downloadUrl && <a href={a.downloadUrl} download className="icon-btn h-6 w-6 shrink-0" aria-label="Download"><Download size={12} /></a>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

/**
 * The submit dialog: the commit to grade (optional), the report (required, one
 * file of any format) and a note. The transcript goes along by itself. Nothing in
 * the chat's working directory is handed in: the commit is the code.
 */
function SubmitDialog({ a, onClose }: { a: StudentAssignment; onClose: () => void }) {
  const qc = useQueryClient();
  const store = useChat();
  const { notify } = useToast();
  const [note, setNote] = useState('');
  // A chat bound to a repository pre-fills its last push; work pushed from the student's own machine is named here.
  const [repoName, setRepoName] = useState(a.repository?.fullName ?? '');
  const [commitSha, setCommitSha] = useState(a.repository?.lastCommitSha ?? '');
  const repos = useQuery({ queryKey: ['repositories'], queryFn: api.repositories, retry: false });
  const repoChoices = repos.data?.repositories ?? [];
  const noRepository = repos.isSuccess && repoChoices.length === 0 && !repoName.trim();
  const shaOk = /^[a-f0-9]{40}$/i.test(commitSha.trim());
  const repoValid = (!repoName.trim() && !commitSha.trim()) || (repoName.trim() !== '' && shaOk);
  const [report, setReport] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const lateNow = Date.now() > new Date(a.effectiveDueAt).getTime();

  const pickReport = (list: FileList | null) => {
    const f = list?.[0] ?? null;
    if (inputRef.current) inputRef.current.value = '';
    if (!f) return;
    if (f.size === 0) { setError(`${f.name} is empty.`); return; }
    if (f.size > a.uploadPolicy.maxBytes) { setError(`${f.name} is over ${fmtBytes(a.uploadPolicy.maxBytes)}.`); return; }
    setReport(f);
    setError(null);
  };

  const submit = useMutation({
    mutationFn: async () => {
      const form = new FormData();
      form.append('repositoryName', repoName.trim());
      form.append('commitSha', commitSha.trim().toLowerCase());
      form.append('report', report!);
      form.append('note', note);
      setProgress(0);
      return api.submit(a.id, form, (sent, total) => setProgress(total ? sent / total : 0));
    },
    onSuccess: (r) => {
      notify(`Submitted: receipt ${r.submission.receipt}${r.submission.status === 'late' ? ' (late)' : ''}.`, 'success');
      void qc.invalidateQueries({ queryKey: ['assignment', a.id] });
      void qc.invalidateQueries({ queryKey: ['submissions', a.id] });
      void store.refreshThreads();
      onClose();
    },
    onError: (e) => { setProgress(null); setError(e instanceof ApiError ? e.message : 'The submission failed. Try again.'); },
  });
  const busy = submit.isPending;
  const ready = repoValid && report !== null;

  return (
    <div className="fixed inset-0 z-40 grid place-items-center bg-black/40 p-4" onClick={() => { if (!busy) onClose(); }}>
      <div className="card fade-up w-full max-w-lg p-6" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="submit-title">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <h2 id="submit-title" className="text-base font-semibold">{a.latestSubmission ? 'Resubmit current work' : 'Submit current work'}</h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">{a.title} · due {fmtTime(a.effectiveDueAt)}</p>
          </div>
          <button type="button" className="icon-btn -mr-2 -mt-2" onClick={onClose} disabled={busy} aria-label="Close"><X size={16} /></button>
        </div>
        {lateNow && <div className="mt-3 rounded-lg bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] text-[var(--warn)]">The deadline has passed. This version will be recorded as <b>late</b>{a.effectiveLateDueAt ? `; late work is accepted until ${fmtTime(a.effectiveLateDueAt)}` : ''}.</div>}
        <p className="mt-3 text-[13px] text-[var(--text-2)]">This creates an immutable version{a.latestSubmission ? ` (version ${a.latestSubmission.version + 1}, replacing version ${a.latestSubmission.version})` : ''}: the transcript of this chat, your report, and optionally the commit you name. Nothing in this chat's working directory is handed in unless it is in that commit.</p>
        <div className="mt-2 rounded-lg border border-[var(--border)] px-3 py-2 text-[13px]">
          <div className="flex items-start gap-2">
            <GitCommitHorizontal size={15} className="mt-0.5 shrink-0 text-[var(--muted)]" />
            <span>Repository and commit to grade <span className="text-[var(--muted)]">(optional{a.repository?.lastCommitSha ? '; filled from this chat\'s last push' : ''})</span>
              <span className="block text-[12px] text-[var(--muted)]">Push your code to your course repository, choose it, and paste the full commit SHA (<span className="font-mono">git rev-parse HEAD</span>); the commit is checked on GitHub.</span></span>
          </div>
          <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1.4fr]">
            {repoChoices.length > 0 ? (
              <select value={repoName} onChange={(e) => { setRepoName(e.target.value); if (!e.target.value) setCommitSha(''); }} disabled={busy} className="input" aria-label="Repository">
                <option value="">No repository</option>
                {repoChoices.map((r) => <option key={r.id} value={r.full_name}>{r.full_name}</option>)}
              </select>
            ) : (
              <input value={repoName} onChange={(e) => setRepoName(e.target.value)} disabled={busy} className="input" placeholder="repository name" aria-label="Repository" />
            )}
            <input value={commitSha} onChange={(e) => setCommitSha(e.target.value)} disabled={busy} className={clsx('input font-mono text-[12.5px]', commitSha.trim() && !shaOk && 'border-[var(--danger)]')} placeholder="full 40-character commit SHA" aria-label="Commit SHA" spellCheck={false} />
          </div>
          {noRepository && <div className="mt-1 text-[12px] text-[var(--warn)]">A repository is optional. To include code, create one in <Link to="/settings" className="underline">Settings</Link>, push your work there, then come back.</div>}
          {(repoName.trim() || commitSha.trim()) && !repoValid && <div className="mt-1 text-[12px] text-[var(--danger)]">{repoName.trim() ? 'The SHA must be the full 40 hexadecimal characters (git rev-parse HEAD).' : 'Choose the repository the commit lives in.'}</div>}
        </div>
        <div className="mt-2 rounded-lg border border-dashed border-[var(--border-strong)] px-3 py-2.5 text-[13px]" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); pickReport(e.dataTransfer.files); }}>
          <div className="flex items-center gap-2">
            <FileUp size={15} className="shrink-0 text-[var(--muted)]" />
            <span className="flex-1">Report <span className="text-[var(--muted)]">(required; one file, any format, up to {fmtBytes(a.uploadPolicy.maxBytes)})</span></span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => inputRef.current?.click()} disabled={busy}>{report ? 'Replace' : 'Choose file'}</button>
            <input ref={inputRef} type="file" className="hidden" onChange={(e) => pickReport(e.target.files)} />
          </div>
          {report && (
            <div className="mt-2 flex items-center gap-2 text-[12.5px]">
              <span className="min-w-0 flex-1 truncate font-mono">{report.name}</span>
              <span className="text-[var(--muted)]">{fmtBytes(report.size)}</span>
              <button type="button" className="icon-btn h-6 w-6" onClick={() => setReport(null)} disabled={busy} aria-label={`Remove ${report.name}`}><X size={12} /></button>
            </div>
          )}
          <div className="mt-1 text-[11.5px] text-[var(--muted)]">Your written answers, usually a PDF. Code and data belong in the repository.</div>
        </div>
        <label className="mt-3 block text-[13px] font-medium">Note to the course staff <span className="font-normal text-[var(--muted)]">(optional)</span>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} rows={2} disabled={busy} placeholder="Anything the marker should know" className="input mt-1" />
        </label>
        {error && <p className="mt-2 text-[13px] text-[var(--danger)]">{error}</p>}
        {progress !== null && (
          <div className="mt-3">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--hover)]"><div className="h-full rounded-full bg-[var(--accent)] transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} /></div>
            <div className="mt-1 text-[12px] text-[var(--muted)]">{progress >= 1 ? 'Recording the submission…' : `Uploading… ${Math.round(progress * 100)}%`}</div>
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={() => submit.mutate()} disabled={busy || !ready}>{busy && <Loader2 size={14} className="spin" />} {a.latestSubmission ? 'Resubmit' : 'Submit'}</button>
        </div>
      </div>
    </div>
  );
}
