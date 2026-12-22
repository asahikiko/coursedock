import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Archive, CalendarClock, Check, ChevronLeft, MessageSquareWarning, RotateCcw, Download, ExternalLink, Eye, EyeOff, GitCommitHorizontal, KeyRound, Loader2, Lock, Pencil, Plus, Send, Trash2, X } from 'lucide-react';
import type { AssignmentInputPayload, AssignmentRecipient, GradeRelease, StaffAssignment, StaffRegradeRequest, Submission } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Markdown } from '../chat/Markdown.tsx';
import { AssignmentBrief, briefQuestionsFromDrafts, pointsLabel } from './AssignmentBrief.tsx';
import { Page, Section } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';
import { fmtBytes, fmtExtension, fmtTime, relative } from './status.ts';

const STATE: Record<string, { label: string; className: string }> = {
  draft: { label: 'Draft', className: 'badge-muted' }, published: { label: 'Released', className: 'badge-ok' }, closed: { label: 'Closed', className: 'badge-warn' },
  grading: { label: 'Grading (v1)', className: 'badge-warn' }, released: { label: 'Grades released (v1)', className: 'badge-muted' }, archived: { label: 'Archived', className: 'badge-muted' },
};
const StateBadge = ({ state }: { state: string }) => { const s = STATE[state] ?? { label: state, className: 'badge-muted' }; return <span className={clsx('badge', s.className)}>{s.label}</span>; };

/** <input type="datetime-local"> speaks local wall-clock time without a zone; the API speaks ISO UTC. */
const toLocalInput = (iso: string | null) => { if (!iso) return ''; const d = new Date(iso); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : '');

export function StaffAssignmentsPage({ mode }: { mode?: 'new' | 'edit' } = {}) {
  const { me } = useMe();
  const params = useParams();
  const id = params.assignmentId ? Number(params.assignmentId) : null;
  if (me.role === 'student') return <Page title="Assignments"><Section title="Course staff only" description="Your assignments appear at the top of your chat list." /></Page>;
  if (mode === 'new') return <Editor id={null} />;
  if (mode === 'edit' && id) return <Editor id={id} />;
  if (id) return <Detail id={id} />;
  return <List />;
}

function List() {
  const { me } = useMe();
  const q = useQuery({ queryKey: ['staff-assignments'], queryFn: api.staffAssignments });
  const rows = q.data?.assignments ?? [];
  return (
    <Page title="Assignments">
      <Section title="Assignments" description="Released assignments appear at the top of every recipient's chat list. Students hand in from the assignment card; staff download the submissions as a bundle and upload scores through the grading API (Settings)."
        actions={me.role === 'admin' ? <Link to="/staff/assignments/new" className="btn btn-primary btn-sm"><Plus size={14} /> New assignment</Link> : undefined}>
        {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div>}
        {q.isError && <div className="text-[13px] text-[var(--danger)]">Could not load the assignments.</div>}
        {q.data && rows.length === 0 && <div className="py-6 text-center text-[13.5px] text-[var(--muted)]">{me.role === 'admin' ? 'No assignments yet.' : 'No assignment has reached your institute yet.'}</div>}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead><tr className="text-left text-[11.5px] uppercase tracking-wide text-[var(--muted)]"><th className="py-1.5 pr-3 font-medium">Assignment</th><th className="py-1.5 pr-3 font-medium">State</th><th className="py-1.5 pr-3 font-medium">Release</th><th className="py-1.5 pr-3 font-medium">Due</th><th className="py-1.5 pr-3 font-medium">Submitted</th><th className="py-1.5 pr-3 font-medium">Scored</th></tr></thead>
              <tbody>
                {rows.map((a) => (
                  <tr key={a.id} className="border-t border-[var(--border)]">
                    <td className="py-2 pr-3"><Link to={`/staff/assignments/${a.id}`} className="font-medium text-[var(--text)] hover:underline">{a.title}</Link>{a.legacyAnnouncementId && <span className="badge badge-muted ml-1.5" title="Released by v1 through an announcement">v1</span>}</td>
                    <td className="py-2 pr-3"><StateBadge state={a.state} /></td>
                    <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-2)]">{fmtTime(a.releaseAt)}</td>
                    <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-2)]">{fmtTime(a.dueAt)}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{a.delivered ? <>{a.counts.submitted} / {a.counts.recipients}{a.counts.late > 0 && <span className="ml-1 text-[var(--warn)]">({a.counts.late} late)</span>}</> : <span className="text-[var(--muted)]">not released</span>}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{a.delivered ? <>{a.counts.scored} / {a.counts.recipients}{a.counts.regradesOpen > 0 && <span className="ml-1 text-[var(--warn)]" title="Open regrade requests">({a.counts.regradesOpen} regrade)</span>}</> : <span className="text-[var(--muted)]">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </Page>
  );
}

type QuestionDraft = { id?: string; title: string; prompt: string; maxPoints: string; bonus: boolean };
type Form = { title: string; instructions: string; aiInstructions: string; releaseAt: string; dueAt: string; lateDueAt: string; allowLate: boolean; allowResubmission: boolean; audienceType: 'everyone' | 'institutes' | 'users'; institutes: string[]; emails: string; questions: QuestionDraft[] };

const emptyForm = (): Form => {
  const soon = new Date(Date.now() + 7 * 86400e3); soon.setHours(23, 59, 0, 0);
  return { title: '', instructions: '', aiInstructions: '', releaseAt: toLocalInput(new Date().toISOString()), dueAt: toLocalInput(soon.toISOString()), lateDueAt: '', allowLate: false, allowResubmission: true, audienceType: 'everyone', institutes: [], emails: '', questions: [] };
};
const formOf = (a: StaffAssignment): Form => ({
  title: a.title, instructions: a.instructions, aiInstructions: a.aiInstructions ?? '', releaseAt: toLocalInput(a.releaseAt), dueAt: toLocalInput(a.dueAt), lateDueAt: toLocalInput(a.lateDueAt),
  allowLate: a.allowLate, allowResubmission: a.allowResubmission,
  audienceType: a.audience?.type ?? 'everyone', institutes: a.audience?.type === 'institutes' ? a.audience.institutes : [], emails: a.audience?.type === 'users' ? a.audience.emails.join('\n') : '',
  questions: a.questions.map((q) => ({ id: q.id, title: q.title, prompt: q.prompt, maxPoints: q.maxPoints, bonus: q.bonus })),
});
const payloadOf = (f: Form): AssignmentInputPayload => ({
  title: f.title, instructions: f.instructions, aiInstructions: f.aiInstructions, releaseAt: fromLocalInput(f.releaseAt), dueAt: fromLocalInput(f.dueAt), lateDueAt: f.allowLate && f.lateDueAt ? fromLocalInput(f.lateDueAt) : null,
  allowLate: f.allowLate, allowResubmission: f.allowResubmission,
  audience: f.audienceType === 'everyone' ? { type: 'everyone' } : f.audienceType === 'institutes' ? { type: 'institutes', institutes: f.institutes } : { type: 'users', emails: f.emails.split(/[\s,;]+/).map((e) => e.trim()).filter(Boolean) },
  questions: f.questions.map((q) => ({ ...(q.id ? { id: q.id } : {}), title: q.title, prompt: q.prompt, maxPointsMilli: q.maxPoints.trim() || '0', bonus: q.bonus })),
});

function Editor({ id }: { id: number | null }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();
  const list = useQuery({ queryKey: ['staff-assignments'], queryFn: api.staffAssignments });
  const existing = useQuery({ queryKey: ['staff-assignment', id], queryFn: () => api.staffAssignment(id!), enabled: id !== null });
  const [form, setForm] = useState<Form | null>(id === null ? emptyForm() : null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  useEffect(() => { if (existing.data && !form) setForm(formOf(existing.data.assignment)); }, [existing.data, form]);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => (f ? { ...f, [k]: v } : f));
  const save = useMutation({
    mutationFn: async () => (id === null ? api.createAssignment(payloadOf(form!)) : api.updateAssignment(id, payloadOf(form!))),
    onSuccess: (r) => { void qc.invalidateQueries({ queryKey: ['staff-assignments'] }); void qc.invalidateQueries({ queryKey: ['staff-assignment', r.assignment.id] }); notify('Saved.', 'success'); navigate(`/staff/assignments/${r.assignment.id}`); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not save.'),
  });
  const a = existing.data?.assignment;
  const released = Boolean(a && a.state !== 'draft');
  if (!form) return <Page title="Assignments"><div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div></Page>;
  const points = form.questions.reduce((s, q) => s + (q.bonus ? 0 : Number(q.maxPoints) || 0), 0);
  const bonusPoints = form.questions.reduce((s, q) => s + (q.bonus ? Number(q.maxPoints) || 0 : 0), 0);
  const totalLabel = pointsLabel(String(points), String(bonusPoints));
  const institutes = list.data?.institutes ?? [];
  return (
    <Page title={id === null ? 'New assignment' : `Edit: ${a?.title ?? ''}`}>
      <Link to={id === null ? '/staff/assignments' : `/staff/assignments/${id}`} className="mb-3 inline-flex items-center gap-1 text-[13px]"><ChevronLeft size={14} /> Back</Link>
      <Section title="Brief" description="Students read the instructions in the assignment card and in the opening message of their assignment chat.">
        <label className="block text-[13px] font-medium">Title<input value={form.title} onChange={(e) => set('title', e.target.value)} maxLength={200} className="input mt-1" placeholder="Problem set 1" /></label>
        <label className="mt-3 block text-[13px] font-medium">Instructions <span className="font-normal text-[var(--muted)]">(Markdown and LaTeX)</span>
          <textarea value={form.instructions} onChange={(e) => set('instructions', e.target.value)} rows={10} className="input mt-1 font-[family-name:var(--font-mono)] text-[13px] leading-relaxed" /></label>
        <label className="mt-3 block text-[13px] font-medium">Confidential guidance for the AI TA <span className="font-normal text-[var(--muted)]">(never shown to students; e.g. what not to solve for them)</span>
          <textarea value={form.aiInstructions} onChange={(e) => set('aiInstructions', e.target.value)} rows={4} className="input mt-1 font-[family-name:var(--font-mono)] text-[13px] leading-relaxed" /></label>
      </Section>
      <Section title="Questions" description="Optional structure for the brief. Scores uploaded through the grading API are checked against these points. A bonus question's points count toward a student's score but not toward the maximum." actions={<button type="button" className="btn btn-secondary btn-sm" onClick={() => set('questions', [...form.questions, { title: '', prompt: '', maxPoints: '', bonus: false }])}><Plus size={13} /> Add question</button>}>
        {form.questions.length === 0 && <div className="text-[13px] text-[var(--muted)]">No questions; the instructions carry the whole brief.</div>}
        <ol className="space-y-3">
          {form.questions.map((q, i) => (
            <li key={i} className="rounded-xl border border-[var(--border)] p-3">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-[var(--muted)]">{i + 1}.</span>
                <input value={q.title} onChange={(e) => set('questions', form.questions.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} placeholder="Question title" className="input flex-1" />
                <input value={q.maxPoints} onChange={(e) => set('questions', form.questions.map((x, j) => (j === i ? { ...x, maxPoints: e.target.value } : x)))} placeholder="pts" inputMode="decimal" className="input w-20" />
                <label className="flex shrink-0 items-center gap-1 text-[12.5px]" title="Extra credit: counts toward the score, not the maximum"><input type="checkbox" checked={q.bonus} onChange={(e) => set('questions', form.questions.map((x, j) => (j === i ? { ...x, bonus: e.target.checked } : x)))} /> Bonus</label>
                <button type="button" className="icon-btn" onClick={() => set('questions', form.questions.filter((_, j) => j !== i))} aria-label="Remove question"><Trash2 size={14} /></button>
              </div>
              <textarea value={q.prompt} onChange={(e) => set('questions', form.questions.map((x, j) => (j === i ? { ...x, prompt: e.target.value } : x)))} rows={2} placeholder="Prompt (Markdown)" className="input mt-2 text-[13px]" />
            </li>
          ))}
        </ol>
        {form.questions.length > 0 && <div className="mt-2 text-[12.5px] text-[var(--muted)]">Total {totalLabel ?? '0 points'}</div>}
      </Section>
      <Section title="Timing and policy">
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block text-[13px] font-medium">Release{released && <Lock size={11} className="ml-1 inline text-[var(--muted)]" />}<input type="datetime-local" value={form.releaseAt} onChange={(e) => set('releaseAt', e.target.value)} disabled={released} className="input mt-1" /></label>
          <label className="block text-[13px] font-medium">Due<input type="datetime-local" value={form.dueAt} onChange={(e) => set('dueAt', e.target.value)} className="input mt-1" /></label>
          <label className={clsx('block text-[13px] font-medium', !form.allowLate && 'opacity-50')}>Late until <span className="font-normal text-[var(--muted)]">(blank: no cutoff)</span><input type="datetime-local" value={form.lateDueAt} onChange={(e) => set('lateDueAt', e.target.value)} disabled={!form.allowLate} className="input mt-1" /></label>
        </div>
        <div className="mt-3 flex flex-wrap gap-4 text-[13px]">
          <label className="flex items-center gap-2"><input type="checkbox" checked={form.allowLate} onChange={(e) => set('allowLate', e.target.checked)} /> Accept late work</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={form.allowResubmission} onChange={(e) => set('allowResubmission', e.target.checked)} /> Allow resubmission (each version replaces the last)</label>
        </div>
        {released && <p className="mt-2 text-[12.5px] text-[var(--muted)]">This assignment is released: the release time is fixed, and changes to the deadline apply to every recipient at once. Per-student extensions live on the assignment page.</p>}
      </Section>
      <Section title="Audience" description="Who receives the assignment chat. Everyone means every active account, staff included, as in v1.">
        <div className="flex flex-wrap gap-4 text-[13px]">
          {(['everyone', 'institutes', 'users'] as const).map((t) => (
            <label key={t} className="flex items-center gap-2"><input type="radio" name="audience" checked={form.audienceType === t} onChange={() => set('audienceType', t)} /> {t === 'everyone' ? 'Everyone' : t === 'institutes' ? 'Institutes' : 'Named students'}</label>
          ))}
        </div>
        {form.audienceType === 'institutes' && (
          <div className="mt-2 flex flex-wrap gap-3 text-[13px]">
            {institutes.map((i) => <label key={i.code} className="flex items-center gap-2"><input type="checkbox" checked={form.institutes.includes(i.code)} onChange={(e) => set('institutes', e.target.checked ? [...form.institutes, i.code] : form.institutes.filter((c) => c !== i.code))} /> {i.label}</label>)}
          </div>
        )}
        {form.audienceType === 'users' && <textarea value={form.emails} onChange={(e) => set('emails', e.target.value)} rows={4} placeholder="one email per line" className="input mt-2 font-[family-name:var(--font-mono)] text-[13px]" />}
      </Section>
      {preview && (
        <Section title="Preview" description="The assignment card as students will see it, from the form above. The confidential AI TA guidance and the audience are never shown to students.">
          <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 sm:px-5">
            <div className="text-[13.5px] font-medium">{form.title.trim() || 'Untitled assignment'}</div>
            <div className="mt-1 text-[12.5px] text-[var(--text-2)]">
              Due <span className="font-medium text-[var(--text)]">{form.dueAt ? fmtTime(fromLocalInput(form.dueAt)) : '—'}</span>
              {' · '}{[
                form.allowLate ? `Late work${form.lateDueAt ? ` until ${fmtTime(fromLocalInput(form.lateDueAt))}` : ' accepted'}` : 'No late work',
                form.allowResubmission ? 'Resubmission allowed' : 'One submission',
                totalLabel,
              ].filter(Boolean).join(' · ')}
            </div>
            <div className="mt-2">
              <AssignmentBrief instructions={form.instructions.trim() || '_No instructions yet._'} questions={briefQuestionsFromDrafts(form.questions)} />
            </div>
          </div>
        </Section>
      )}
      {error && <p className="mb-3 text-[13px] text-[var(--danger)]">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-primary" disabled={save.isPending || !form.title.trim() || !form.instructions.trim()} onClick={() => { setError(null); save.mutate(); }}>{save.isPending && <Loader2 size={14} className="spin" />} {id === null ? 'Save draft' : 'Save'}</button>
        <button type="button" className="btn btn-secondary" aria-pressed={preview} onClick={() => setPreview((p) => !p)}>{preview ? <EyeOff size={14} /> : <Eye size={14} />} {preview ? 'Hide preview' : 'Preview'}</button>
        <Link to={id === null ? '/staff/assignments' : `/staff/assignments/${id}`} className="btn btn-secondary">Cancel</Link>
      </div>
    </Page>
  );
}

function Detail({ id }: { id: number }) {
  const { me } = useMe();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();
  const q = useQuery({ queryKey: ['staff-assignment', id], queryFn: () => api.staffAssignment(id) });
  const list = useQuery({ queryKey: ['staff-assignments'], queryFn: api.staffAssignments });
  const [open, setOpen] = useState<{ recipient: AssignmentRecipient; submissionId: number } | null>(null);
  /** Which institute the bundle covers; admins choose, a TA's scope is fixed by their institute. */
  const [institute, setInstitute] = useState<string>('');
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['staff-assignment', id] }); void qc.invalidateQueries({ queryKey: ['staff-assignments'] }); };
  const act = useMutation({
    mutationFn: (action: 'publish' | 'close' | 'archive') => api.assignmentAction(id, action),
    onSuccess: (r, action) => { refresh(); notify(action === 'publish' ? (r.delivered ? `Released to ${r.delivered} recipient${r.delivered === 1 ? '' : 's'}.` : 'Released; chats are created at the release time.') : action === 'close' ? 'Closed: no further submissions.' : 'Archived.', 'success'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'The action failed.', 'error'),
  });
  const remove = useMutation({ mutationFn: () => api.deleteAssignment(id), onSuccess: () => { refresh(); navigate('/staff/assignments'); }, onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not delete.', 'error') });
  const extension = useMutation({
    mutationFn: ({ userId, hours }: { userId: number; hours: number }) => api.setExtension(id, userId, Math.round(hours * 3600e3)),
    onSuccess: () => { refresh(); notify('Extension saved.', 'success'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not save the extension.', 'error'),
  });
  if (q.isPending) return <Page title="Assignments"><div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div></Page>;
  if (q.isError || !q.data) return <Page title="Assignments"><Section title="Not found" description="This assignment does not exist or has no student of yours." /></Page>;
  const { assignment: a, recipients } = q.data;
  const busy = act.isPending || remove.isPending;
  return (
    <Page title={a.title} width="max-w-5xl">
      <Link to="/staff/assignments" className="mb-3 inline-flex items-center gap-1 text-[13px]"><ChevronLeft size={14} /> All assignments</Link>
      <Section title={a.title} description={`${STATE[a.state]?.label ?? a.state} · release ${fmtTime(a.releaseAt)} · due ${fmtTime(a.dueAt)}${a.lateDueAt ? ` · late until ${fmtTime(a.lateDueAt)}` : ''} · ${a.allowLate ? 'late work accepted' : 'no late work'} · ${a.allowResubmission ? 'resubmission allowed' : 'one submission'}${pointsLabel(a.maxPoints, a.bonusPoints) ? ` · ${pointsLabel(a.maxPoints, a.bonusPoints)}` : ''}`}
        actions={
          <div className="flex flex-wrap gap-2">
            {a.myChatId && <Link to={`/chat/${a.myChatId}`} className="btn btn-secondary btn-sm"><ExternalLink size={13} /> My copy of the chat</Link>}
            {a.manageable && a.state !== 'archived' && <Link to={`/staff/assignments/${a.id}/edit`} className="btn btn-secondary btn-sm"><Pencil size={13} /> Edit</Link>}
            {a.manageable && a.state === 'draft' && <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => { if (confirm(`Release "${a.title}"? Recipients get their assignment chat at ${fmtTime(a.releaseAt)}${new Date(a.releaseAt).getTime() <= Date.now() ? ' (now)' : ''}.`)) act.mutate('publish'); }}><Send size={13} /> Release</button>}
            {a.manageable && a.state === 'published' && !a.delivered && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => act.mutate('publish')} title="Chats are created at the release time; this retries delivery now.">Retry delivery</button>}
            {a.manageable && (a.state === 'published' || a.state === 'grading') && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => { if (confirm('Close submissions for everyone now? Extensions no longer apply.')) act.mutate('close'); }}><Lock size={13} /> Close</button>}
            {a.manageable && a.state !== 'archived' && a.state !== 'draft' && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { if (confirm('Archive this assignment? It leaves every student\'s Assignments section.')) act.mutate('archive'); }}><Archive size={13} /> Archive</button>}
            {a.manageable && a.state === 'draft' && <button type="button" className="btn btn-ghost btn-danger btn-sm" disabled={busy} onClick={() => { if (confirm('Delete this draft?')) remove.mutate(); }}><Trash2 size={13} /> Delete</button>}
          </div>
        }>
        <div className="grid gap-4 md:grid-cols-[1fr_260px]">
          <AssignmentBrief instructions={a.instructions} questions={a.questions.map((qn) => ({ key: qn.id, title: qn.title, prompt: qn.prompt, maxPoints: qn.maxPoints, bonus: qn.bonus }))} />
          <div className="space-y-3 text-[13px]">
            {a.aiInstructions !== null && (
              <div className="rounded-xl border border-[var(--border)] p-3"><div className="mb-1 text-[11.5px] uppercase tracking-wide text-[var(--muted)]">AI TA guidance (confidential)</div>{a.aiInstructions ? <div className="whitespace-pre-wrap text-[12.5px]">{a.aiInstructions}</div> : <span className="text-[var(--muted)]">none</span>}</div>
            )}
            {a.audience && <div className="rounded-xl border border-[var(--border)] p-3"><div className="mb-1 text-[11.5px] uppercase tracking-wide text-[var(--muted)]">Audience</div>{a.audience.type === 'everyone' ? 'Everyone' : a.audience.type === 'institutes' ? `Institutes: ${a.audience.institutes.join(', ')}` : `${a.audience.emails.length} named student${a.audience.emails.length === 1 ? '' : 's'}`}</div>}
            <div className="rounded-xl border border-[var(--border)] p-3">
              <div className="mb-1 text-[11.5px] uppercase tracking-wide text-[var(--muted)]">Submissions</div>
              {a.delivered ? <><div className="text-2xl font-semibold tracking-tight">{a.counts.submitted} <span className="text-[13px] font-normal text-[var(--muted)]">of {a.counts.recipients}</span></div><div className="text-[12.5px] text-[var(--muted)]">{a.counts.onTime} on time · {a.counts.late} late · {a.counts.missing} missing · {a.counts.scored} scored{a.counts.regradesOpen > 0 && <> · <span className="text-[var(--warn)]">{a.counts.regradesOpen} regrade{a.counts.regradesOpen === 1 ? '' : 's'} open</span></>}</div></> : <div className="text-[var(--muted)]">Not released{a.state === 'published' ? ` yet: chats are created ${relative(a.releaseAt)}` : ''}.</div>}
              {a.legacyAnnouncementId && <div className="mt-1 text-[12px] text-[var(--muted)]">Released by v1 through announcement #{a.legacyAnnouncementId}.</div>}
            </div>
            {a.delivered && <GradesPanel a={a} institutes={list.data?.institutes ?? []} onChanged={refresh} />}
          </div>
        </div>
      </Section>
      {a.delivered && (
        <Section title="Recipients" description={a.manageable ? 'Extensions move both deadlines for one student; set 0 to remove one. Download a bundle (the report, transcript and commit to grade of every submission) to grade by hand or with an agent; scores come back through the grading API.' : 'Students of your institute. Download a bundle to grade by hand or with an agent; scores come back through the grading API.'}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {me.role === 'admin' && (list.data?.institutes.length ?? 0) > 1 && (
                <select value={institute} onChange={(e) => setInstitute(e.target.value)} className="input w-auto py-1 text-[12.5px]" aria-label="Institute to download">
                  <option value="">All institutes</option>
                  {list.data!.institutes.map((i) => <option key={i.code} value={i.code}>{i.label}</option>)}
                </select>
              )}
              <a href={api.gradingDownloadUrl(a.id, { institute: institute || null })} download className="btn btn-secondary btn-sm" data-testid="download-bundle"><Download size={13} /> Download{institute ? ` ${list.data?.institutes.find((i) => i.code === institute)?.label ?? institute}` : ' all'} (tar.gz)</a>
              <Link to="/settings#grading-api" className="btn btn-ghost btn-sm" title="Keys and instructions for a grading agent"><KeyRound size={13} /> Grading API</Link>
            </div>
          }>
          {recipients.length === 0 ? <div className="text-[13px] text-[var(--muted)]">No student in your scope has received this assignment.</div> : (
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead><tr className="text-left text-[11.5px] uppercase tracking-wide text-[var(--muted)]"><th className="py-1.5 pr-3 font-medium">Student</th><th className="py-1.5 pr-3 font-medium">Institute</th><th className="py-1.5 pr-3 font-medium">Status</th><th className="py-1.5 pr-3 font-medium">Submitted</th><th className="py-1.5 pr-3 font-medium">Extension</th><th className="py-1.5 pr-3 font-medium">Files</th><th className="py-1.5 pr-3 font-medium">Score</th></tr></thead>
                <tbody>
                  {recipients.map((r) => <RecipientRow key={r.userId} r={r} assignmentId={a.id} maxPoints={a.maxPoints} manageable={a.manageable} saving={extension.isPending} onExtension={(hours) => extension.mutate({ userId: r.userId, hours })} onOpen={() => r.latest && setOpen({ recipient: r, submissionId: r.latest.id })} />)}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      )}
      {a.gradeReleases.length > 0 && <RegradesSection assignmentId={a.id} regrades={q.data?.regrades ?? []} onChanged={refresh} />}
      {open && <SubmissionDialog assignmentId={a.id} recipient={open.recipient} submissionId={open.submissionId} onClose={() => setOpen(null)} />}
    </Page>
  );
}

/**
 * Grade release: who can see their score and feedback. A TA releases for their
 * own institute; an admin for any institute or everyone. Live once released:
 * a score uploaded or corrected later reaches the student at once.
 */
function GradesPanel({ a, institutes, onChanged }: { a: StaffAssignment; institutes: Array<{ code: string; label: string }>; onChanged: () => void }) {
  const { notify } = useToast();
  const released = new Set(a.gradeReleases.map((r) => r.institute));
  const labelOf = (code: string) => (code === '*' ? 'everyone' : institutes.find((i) => i.code === code)?.label ?? code);
  const options = a.releasableInstitutes.filter((code) => !released.has(code));
  const [target, setTarget] = useState('');
  const chosen = options.includes(target) ? target : options[0] ?? '';
  const closed = a.state === 'closed' || a.state === 'archived';
  const change = useMutation({
    mutationFn: ({ action, code }: { action: 'release' | 'withdraw'; code: string }) => api.gradeRelease(a.id, action, [code]),
    onSuccess: (_r, v) => { onChanged(); notify(v.action === 'release' ? `Grades released to ${labelOf(v.code)}.` : `Grades withdrawn from ${labelOf(v.code)}.`, 'success'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not change the release.', 'error'),
  });
  if (!a.releasableInstitutes.length && !a.gradeReleases.length) return null;
  return (
    <div className="rounded-xl border border-[var(--border)] p-3" data-testid="grades-panel">
      <div className="mb-1 text-[11.5px] uppercase tracking-wide text-[var(--muted)]">Grades</div>
      {a.gradeReleases.length === 0 ? <div className="text-[12.5px] text-[var(--muted)]">Not released: students see no score or feedback yet.</div> : (
        <ul className="space-y-2">
          {a.gradeReleases.map((r) => (
            <li key={r.institute} className="text-[12.5px]">
              <div className="flex items-center gap-1.5">
                <Eye size={12} className="shrink-0 text-[var(--muted)]" />
                <span className="min-w-0 flex-1" title={`${fmtTime(r.releasedAt)}${r.releasedBy ? ` · ${r.releasedBy}` : ''}`}>Released to <b>{r.label}</b></span>
                {a.releasableInstitutes.includes(r.institute) && <button type="button" className="btn btn-ghost btn-sm" disabled={change.isPending} onClick={() => { if (confirm(`Withdraw the grades from ${labelOf(r.institute)}? Their students stop seeing scores and feedback.`)) change.mutate({ action: 'withdraw', code: r.institute }); }}><EyeOff size={12} /> Withdraw</button>}
              </div>
              <RegradeWindow assignmentId={a.id} r={r} editable={a.releasableInstitutes.includes(r.institute)} onChanged={onChanged} />
            </li>
          ))}
        </ul>
      )}
      {options.length > 0 && (closed ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {options.length > 1 && (
            <select value={chosen} onChange={(e) => setTarget(e.target.value)} className="input w-auto py-1 text-[12.5px]" aria-label="Release grades to">
              {options.map((code) => <option key={code} value={code}>{code === '*' ? 'Everyone' : labelOf(code)}</option>)}
            </select>
          )}
          <button type="button" className="btn btn-primary btn-sm" disabled={change.isPending || !chosen} onClick={() => { if (confirm(`Release grades to ${labelOf(chosen)}? Each student sees their own score and feedback now, and any score uploaded later shows up at once.`)) change.mutate({ action: 'release', code: chosen }); }}>
            {change.isPending ? <Loader2 size={12} className="spin" /> : <Eye size={12} />} Release{options.length === 1 ? ` to ${labelOf(chosen)}` : ''}
          </button>
        </div>
      ) : <div className="mt-1.5 text-[12px] text-[var(--muted)]">Close the assignment to release grades, so nobody resubmits after seeing theirs.</div>)}
    </div>
  );
}

/** A `datetime-local` value in the browser's time zone. */
const localInput = (iso: string) => { const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16); };

/** Until when this release's students may ask for a regrade; set by whoever may release for it. */
function RegradeWindow({ assignmentId, r, editable, onChanged }: { assignmentId: number; r: GradeRelease; editable: boolean; onChanged: () => void }) {
  const { notify } = useToast();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(() => localInput(r.regradeDueAt ?? new Date(Date.now() + 7 * 86400e3).toISOString()));
  const save = useMutation({
    mutationFn: (dueAt: string | null) => api.regradeWindow(assignmentId, r.institute, dueAt),
    onSuccess: (_x, dueAt) => { onChanged(); setEditing(false); notify(dueAt ? `Regrade requests open until ${fmtTime(dueAt)}.` : 'Regrade requests closed.', 'success'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not save the deadline.', 'error'),
  });
  const open = r.regradeDueAt !== null && new Date(r.regradeDueAt).getTime() > Date.now();
  return (
    <div className="ml-[18px] mt-1 text-[12px] text-[var(--muted)]" data-testid="regrade-window">
      <div className="flex items-start gap-1.5"><CalendarClock size={12} className="mt-0.5 shrink-0" /><span>{r.regradeDueAt ? <>Regrade requests {open ? 'open until' : 'closed'} <span className="text-[var(--text-2)]">{fmtTime(r.regradeDueAt)}</span></> : 'Regrade requests not open'}</span></div>
      {editing ? (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          <input type="datetime-local" value={value} onChange={(e) => setValue(e.target.value)} className="input w-full py-0.5 text-[12px]" aria-label="Regrade deadline" />
          <button type="button" className="btn btn-primary btn-sm" disabled={save.isPending || !value} onClick={() => save.mutate(new Date(value).toISOString())}>Set deadline</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>Cancel</button>
        </div>
      ) : editable && (
        <div className="mt-0.5 flex gap-1">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)}>{r.regradeDueAt ? 'Change deadline' : 'Open regrades'}</button>
          {open && <button type="button" className="btn btn-ghost btn-sm" disabled={save.isPending} onClick={() => { if (confirm('Close regrade requests now? Students can no longer write or change one.')) save.mutate(null); }}>Close now</button>}
        </div>
      )}
    </div>
  );
}

/** Students' regrade requests in the viewer's scope: answer, mark handled, or reopen. Score changes go through the grading API. */
function RegradesSection({ assignmentId, regrades, onChanged }: { assignmentId: number; regrades: StaffRegradeRequest[]; onChanged: () => void }) {
  const open = regrades.filter((r) => r.status === 'open').length;
  return (
    <Section title={`Regrade requests${regrades.length ? ` (${open} open)` : ''}`} description="Students write one paragraph per assignment until the deadline set under Grades. Correct a score by uploading it again through the grading API (the student sees it at once), then reply here and mark the request handled.">
      {regrades.length === 0 ? <div className="text-[13px] text-[var(--muted)]">No requests yet.</div> : (
        <ul className="space-y-3">
          {[...regrades].sort((x, y) => (x.status === y.status ? x.createdAt.localeCompare(y.createdAt) : x.status === 'open' ? -1 : 1)).map((r) => <RegradeItem key={`${r.id}-${r.updatedAt}`} assignmentId={assignmentId} r={r} onChanged={onChanged} />)}
        </ul>
      )}
    </Section>
  );
}

function RegradeItem({ assignmentId, r, onChanged }: { assignmentId: number; r: StaffRegradeRequest; onChanged: () => void }) {
  const { notify } = useToast();
  const [response, setResponse] = useState(r.response);
  const save = useMutation({
    mutationFn: (resolved: boolean) => api.resolveRegrade(assignmentId, r.id, response, resolved),
    onSuccess: (_x, resolved) => { onChanged(); notify(resolved ? 'Marked handled; the student sees your reply.' : 'Reopened.', 'success'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not save.', 'error'),
  });
  return (
    <li className="rounded-xl border border-[var(--border)] p-3 text-[13px]" data-testid="regrade-item">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <MessageSquareWarning size={13} className="text-[var(--accent)]" />
        <span className="font-medium">{r.displayName}</span>
        <span className="text-[12px] text-[var(--muted)]">{r.email}</span>
        <span className={clsx('badge', r.status === 'open' ? 'badge-warn' : 'badge-ok')}>{r.status === 'open' ? 'open' : 'handled'}</span>
        <span className="flex-1" />
        <span className="text-[11.5px] text-[var(--muted)]">{fmtTime(r.updatedAt)}</span>
      </div>
      <div className="mt-1.5 whitespace-pre-wrap">{r.body}</div>
      {r.status === 'open' ? (
        <>
          <textarea value={response} onChange={(e) => setResponse(e.target.value)} rows={2} className="input mt-2 text-[13px]" placeholder="Reply to the student (optional): what you changed, or why the grade stands." />
          <div className="mt-1.5 flex justify-end"><button type="button" className="btn btn-primary btn-sm" disabled={save.isPending} onClick={() => save.mutate(true)}><Check size={12} /> Mark handled</button></div>
        </>
      ) : (
        <div className="mt-2 flex items-start gap-2 rounded-lg bg-[var(--hover)] p-2.5">
          <div className="min-w-0 flex-1"><div className="text-[11.5px] text-[var(--muted)]">Reply{r.resolvedBy ? ` by ${r.resolvedBy}` : ''}{r.resolvedAt ? ` · ${fmtTime(r.resolvedAt)}` : ''}</div><div className="whitespace-pre-wrap">{r.response || '—'}</div></div>
          <button type="button" className="btn btn-ghost btn-sm" disabled={save.isPending} onClick={() => save.mutate(false)} title="Let the student edit it again"><RotateCcw size={12} /> Reopen</button>
        </div>
      )}
    </li>
  );
}

function RecipientRow({ r, assignmentId, maxPoints, manageable, saving, onExtension, onOpen }: { r: AssignmentRecipient; assignmentId: number; maxPoints: string; manageable: boolean; saving: boolean; onExtension: (hours: number) => void; onOpen: () => void }) {
  const [editing, setEditing] = useState(false);
  const [hours, setHours] = useState(String(Math.round(r.extensionMillis / 3600e3)));
  return (
    <tr className="border-t border-[var(--border)]">
      <td className="py-2 pr-3"><div className="font-medium">{r.displayName}</div><div className="text-[12px] text-[var(--muted)]">{r.email}</div></td>
      <td className="py-2 pr-3 text-[var(--text-2)]">{r.instituteLabel ?? '—'}</td>
      <td className="py-2 pr-3">{r.latest ? <span className={clsx('badge', r.latest.status === 'late' ? 'badge-warn' : 'badge-ok')}>{r.latest.status === 'late' ? 'late' : 'on time'}</span> : new Date(r.effectiveLateDueAt ?? r.effectiveDueAt).getTime() < Date.now() ? <span className="badge badge-danger">missing</span> : <span className="badge badge-muted">not yet</span>}</td>
      <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-2)]">{r.latest ? <>v{r.latest.version} · {fmtTime(r.latest.submittedAt)}</> : '—'}</td>
      <td className="py-2 pr-3 whitespace-nowrap">
        {editing ? (
          <span className="inline-flex items-center gap-1"><input value={hours} onChange={(e) => setHours(e.target.value)} inputMode="numeric" className="input w-16 py-1 text-[12.5px]" /> h
            <button type="button" className="btn btn-primary btn-sm" disabled={saving} onClick={() => { onExtension(Math.max(0, Number(hours) || 0)); setEditing(false); }}>Set</button>
            <button type="button" className="icon-btn h-6 w-6" onClick={() => setEditing(false)} aria-label="Cancel"><X size={12} /></button></span>
        ) : (
          <span className="inline-flex items-center gap-1.5">{r.extensionMillis > 0 ? <span className="badge badge-ok">+{fmtExtension(r.extensionMillis)}</span> : <span className="text-[var(--muted)]">none</span>}{manageable && <button type="button" className="icon-btn h-6 w-6" onClick={() => setEditing(true)} aria-label="Edit extension"><Pencil size={12} /></button>}</span>
        )}
      </td>
      <td className="py-2 pr-3 whitespace-nowrap">{r.latest ? <span className="inline-flex items-center gap-1"><button type="button" className="btn btn-secondary btn-sm" onClick={onOpen}>{r.latest.artifactCount} file{r.latest.artifactCount === 1 ? '' : 's'}</button><a href={api.gradingDownloadUrl(assignmentId, { userId: r.userId })} download className="icon-btn h-7 w-7" title="Download this student's bundle (tar.gz)" aria-label={`Download ${r.displayName}'s bundle`}><Download size={13} /></a></span> : <span className="text-[var(--muted)]">—</span>}</td>
      <td className="py-2 pr-3 whitespace-nowrap">{r.score ? <><span title={`${r.score.gradedBy ? `by ${r.score.gradedBy} · ` : ''}${fmtTime(r.score.updatedAt)}${r.latest && r.score.submissionId !== null && r.score.submissionId !== r.latest.id ? ' · scored an earlier version' : ''}`} className={clsx(r.latest && r.score.submissionId !== null && r.score.submissionId !== r.latest.id && 'text-[var(--warn)]')}>{r.score.points}{maxPoints !== '0' && <span className="text-[var(--muted)]"> / {maxPoints}</span>}</span>{r.released && <Eye size={12} className="ml-1 inline text-[var(--ok)]" aria-label="Visible to the student" />}</> : <span className="text-[var(--muted)]">—</span>}</td>
    </tr>
  );
}

function SubmissionDialog({ assignmentId, recipient, submissionId, onClose }: { assignmentId: number; recipient: AssignmentRecipient; submissionId: number; onClose: () => void }) {
  const q = useQuery({ queryKey: ['submission', assignmentId, submissionId], queryFn: () => api.submission(assignmentId, submissionId) });
  const s: Submission | undefined = q.data?.submission;
  return (
    <div className="fixed inset-0 z-40 grid place-items-center bg-black/40 p-4" onClick={onClose}>
      <div className="card fade-up flex max-h-[90vh] w-full max-w-3xl flex-col p-6" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1"><h2 className="text-base font-semibold">{recipient.displayName}</h2><p className="text-[12.5px] text-[var(--muted)]">{recipient.email}{s && <> · version {s.version} · {s.status === 'late' ? 'late' : 'on time'} · {fmtTime(s.submittedAt)} · <span className="font-mono">{s.receipt}</span></>}</p></div>
          <button type="button" className="icon-btn -mr-2 -mt-2" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <div className="scrollbar-thin mt-3 min-h-0 flex-1 overflow-y-auto">
          {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div>}
          {s && (
            <>
              {s.note && <div className="rounded-lg bg-[var(--bg)] px-3 py-2 text-[13px]"><span className="text-[var(--muted)]">Note:</span> {s.note}</div>}
              {s.repository && <div className="mt-2 flex items-center gap-1.5 text-[13px]"><GitCommitHorizontal size={14} className="text-[var(--muted)]" /> {s.repository.fullName} @ <span className="font-mono">{s.repository.commitSha}</span></div>}
              <h3 className="mt-3 text-[13px] font-semibold">Files</h3>
              {s.artifacts.filter((a) => a.kind !== 'repository_commit').length === 0 ? <div className="text-[13px] text-[var(--muted)]">No files in this version.</div> : (
                <ul className="mt-1 grid gap-1 sm:grid-cols-2">
                  {s.artifacts.filter((a) => a.kind !== 'repository_commit').map((a) => (
                    <li key={a.id} className="flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 text-[12.5px] hover:bg-[var(--hover)]">
                      <span className={clsx('badge shrink-0', a.source === 'workspace' ? 'badge-muted' : 'badge-ok')}>{a.source === 'workspace' ? 'workspace' : a.source === 'assignment_chat' ? 'chat' : 'upload'}</span>
                      {a.downloadUrl ? <a href={a.downloadUrl} download className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--text)]">{a.repositoryPath ?? a.name}</a> : <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--muted)]" title="Not on this server">{a.repositoryPath ?? a.name}</span>}
                      <span className="shrink-0 text-[11px] text-[var(--muted)]">{fmtBytes(a.size)}</span>
                      {a.downloadUrl && <a href={a.downloadUrl} download className="icon-btn h-6 w-6 shrink-0" aria-label="Download"><Download size={12} /></a>}
                    </li>
                  ))}
                </ul>
              )}
              <h3 className="mt-4 text-[13px] font-semibold">Transcript at submission</h3>
              {(s.transcript ?? []).map((c, i) => (
                <div key={i} className="mt-2">
                  {(s.transcript?.length ?? 0) > 1 && <div className="menu-label px-0">{c.title}</div>}
                  <div className="space-y-2">
                    {c.messages.map((m, j) => (
                      <div key={j} className={clsx('rounded-xl px-3 py-2 text-[13px]', m.authorType === 'student' ? 'ml-8 bg-[var(--bubble)]' : 'mr-8 border border-[var(--border)]')}>
                        <div className="mb-0.5 text-[11px] uppercase tracking-wide text-[var(--muted)]">{m.authorType === 'ai' ? 'AI TA' : m.authorType} · {fmtTime(m.createdAt)}</div>
                        <Markdown text={m.content} className="text-[13px]" />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
