import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { CalendarClock, Check, ChevronDown, ChevronLeft, ChevronRight, Download, FileUp, Loader2, Lock, Pencil, Play, Plus, RotateCcw, Send, Square, Trash2 } from 'lucide-react';
import { EXAM_LIMITS, type ExamBankQuestion, type ExamBankSummary, type ExamInputPayload, type ExamSession, type StaffExam } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Markdown } from '../chat/Markdown.tsx';
import { Page, Section } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';
import { fmtTime, relative } from '../assignments/status.ts';

const PHASE: Record<StaffExam['phase'], { label: string; className: string }> = {
  draft: { label: 'Draft', className: 'badge-muted' }, scheduled: { label: 'Published, not open yet', className: 'badge-warn' },
  open: { label: 'Open', className: 'badge-ok' }, closed: { label: 'Closed', className: 'badge-muted' },
};
/** The routes that answer in an exam, in the order they are tried. */
const assistantRoutes = (e: StaffExam) => [
  ...(e.clarificationRoutes.length ? [`${e.clarificationRoutes.join(', ')} where the institute offers ${e.clarificationRoutes.length === 1 ? 'it' : 'them'}`] : []),
  ...(e.assistantDefault ? [`${e.assistantDefault} for every institute`] : []),
  'each institute’s own routes',
].join(', then ');
const PhaseBadge = ({ phase }: { phase: StaffExam['phase'] }) => <span className={clsx('badge', PHASE[phase].className)}>{PHASE[phase].label}</span>;

/** <input type="datetime-local"> speaks local wall-clock time without a zone; the API speaks ISO UTC. */
const toLocalInput = (iso: string | null) => { if (!iso) return ''; const d = new Date(iso); const p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : '');

/** What every paper holds, in words: "3 MCQ + 4 short from Homework 1". */
function compositionLines(bank: ExamBankSummary): string[] {
  return bank.sections.map((s) => {
    const of = (kind: 'mcq' | 'short') => bank.composition.find((c) => c.section === s.section && c.kind === kind)?.count ?? 0;
    // A bank without sections is one unnamed section.
    return `${s.section || 'Each paper'}: ${of('mcq')} of ${s.mcq} multiple choice, ${of('short')} of ${s.short} short answer`;
  });
}

export function StaffExamsPage({ mode }: { mode?: 'new' | 'edit' } = {}) {
  const { me } = useMe();
  const params = useParams();
  const id = params.examId ? Number(params.examId) : null;
  if (me.role === 'student') return <Page title="Exams"><Section title="Course staff only" description="Your exams appear at the top of your chat list." /></Page>;
  if (mode === 'new') return <Editor id={null} />;
  if (mode === 'edit' && id) return <Editor id={id} />;
  if (id) return <Detail id={id} />;
  return <List />;
}

function List() {
  const { me } = useMe();
  const q = useQuery({ queryKey: ['staff-exams'], queryFn: api.staffExams });
  const rows = q.data?.exams ?? [];
  return (
    <Page title="Exams">
      <Section title="Exams" description="Each student gets the problems in their own order, with the choices of every multiple-choice problem in their own lettering, and works on each problem in a session of its own. The server records the answers itself; a model is reached only when a student writes to the exam assistant."
        actions={me.role === 'admin' ? <Link to="/staff/exams/new" className="btn btn-primary btn-sm"><Plus size={14} /> New exam</Link> : undefined}>
        {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div>}
        {q.isError && <div className="text-[13px] text-[var(--danger)]">Could not load the exams.</div>}
        {q.data && rows.length === 0 && <div className="py-6 text-center text-[13.5px] text-[var(--muted)]">{me.role === 'admin' ? 'No exams yet.' : 'No exam has reached your institute yet.'}</div>}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead><tr className="text-left text-[11.5px] uppercase tracking-wide text-[var(--muted)]"><th className="py-1.5 pr-3 font-medium">Exam</th><th className="py-1.5 pr-3 font-medium">State</th><th className="py-1.5 pr-3 font-medium">Opens</th><th className="py-1.5 pr-3 font-medium">Closes</th><th className="py-1.5 pr-3 font-medium">Paper</th><th className="py-1.5 pr-3 font-medium">Started</th></tr></thead>
              <tbody>
                {rows.map((e) => (
                  <tr key={e.id} className="border-t border-[var(--border)]">
                    <td className="py-2 pr-3"><Link to={`/staff/exams/${e.id}`} className="font-medium text-[var(--text)] hover:underline">{e.title}</Link></td>
                    <td className="py-2 pr-3"><PhaseBadge phase={e.phase} /></td>
                    <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-2)]">{fmtTime(e.opensAt)}</td>
                    <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-2)]">{fmtTime(e.closesAt)}</td>
                    <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-2)]">{e.questionCount} of {e.bank.questions}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{e.phase === 'draft' ? <span className="text-[var(--muted)]">not published</span> : <>{e.counts.started} / {e.counts.recipients}</>}</td>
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

/** Where an exam's problems come from: a base problem set kept on the server, a file chosen now, or (on an edit) the bank it already has. */
type BankSource = 'server' | 'file' | 'keep';
type Form = { title: string; bankSource: BankSource; serverBank: string; bank: string | null; bankFile: string; keepOnServer: boolean; keepAs: string; questionCount: string; opensAt: string; closesAt: string; audienceType: 'everyone' | 'institutes' | 'users'; institutes: string[]; emails: string; clarificationLimit: string; clarificationRoutes: string };

const emptyForm = (): Form => {
  const opens = new Date(Date.now() + 86400e3); opens.setMinutes(0, 0, 0);
  const closes = new Date(opens.getTime() + 2 * 3600e3);
  return { title: '', bankSource: 'server', serverBank: '', bank: null, bankFile: '', keepOnServer: true, keepAs: '', questionCount: '', opensAt: toLocalInput(opens.toISOString()), closesAt: toLocalInput(closes.toISOString()), audienceType: 'users', institutes: [], emails: '', clarificationLimit: String(EXAM_LIMITS.defaultClarificationLimit), clarificationRoutes: '' };
};
const formOf = (e: StaffExam): Form => ({
  title: e.title, bankSource: 'keep', serverBank: '', bank: null, bankFile: '', keepOnServer: false, keepAs: '', questionCount: e.questionCount === e.bank.questions ? '' : String(e.questionCount), opensAt: toLocalInput(e.opensAt), closesAt: toLocalInput(e.closesAt),
  audienceType: e.audience?.type ?? 'everyone', institutes: e.audience?.type === 'institutes' ? e.audience.institutes : [], emails: e.audience?.type === 'users' ? e.audience.emails.join('\n') : '',
  clarificationLimit: String(e.clarificationLimit), clarificationRoutes: e.clarificationRoutes.join(', '),
});
const payloadOf = (f: Form, bankName: string | null): ExamInputPayload => ({
  title: f.title, ...(bankName ? { bankName } : f.bankSource === 'file' && f.bank !== null ? { bank: f.bank } : {}),
  // Left blank, a paper is the whole bank: every student gets every problem, in their own order.
  questionCount: f.questionCount.trim() ? Number(f.questionCount) : null, opensAt: fromLocalInput(f.opensAt), closesAt: fromLocalInput(f.closesAt),
  audience: f.audienceType === 'everyone' ? { type: 'everyone' } : f.audienceType === 'institutes' ? { type: 'institutes', institutes: f.institutes } : { type: 'users', emails: f.emails.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean) },
  clarificationLimit: Number(f.clarificationLimit), clarificationRoutes: f.clarificationRoutes.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean),
});

function Editor({ id }: { id: number | null }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();
  const list = useQuery({ queryKey: ['staff-exams'], queryFn: api.staffExams });
  const banks = useQuery({ queryKey: ['exam-banks'], queryFn: api.examBanks });
  const existing = useQuery({ queryKey: ['staff-exam', id], queryFn: () => api.staffExam(id!), enabled: id !== null });
  const [form, setForm] = useState<Form | null>(id === null ? emptyForm() : null);
  const [error, setError] = useState<{ message: string; problems: string[] } | null>(null);
  useEffect(() => { if (existing.data && !form) setForm(formOf(existing.data.exam)); }, [existing.data, form]);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => (f ? { ...f, [k]: v } : f));
  const usable = (banks.data?.banks ?? []).filter((b) => b.problems.length === 0);
  // A new exam starts on the newest problem set the server has, when it has one.
  useEffect(() => {
    if (!banks.data) return;
    setForm((f) => (f && f.bankSource === 'server' && !f.serverBank ? (usable[0] ? { ...f, serverBank: usable[0].name } : id === null ? { ...f, bankSource: 'file' } : f) : f));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [banks.data]);
  const save = useMutation({
    mutationFn: async () => {
      const f = form!;
      let bankName = f.bankSource === 'server' ? f.serverBank : null;
      // Kept on the server first, so the exam is made from the very file that stays there.
      if (f.bankSource === 'file' && f.bank !== null && f.keepOnServer) { await api.saveExamBank(f.keepAs.trim(), f.bank); bankName = f.keepAs.trim(); void qc.invalidateQueries({ queryKey: ['exam-banks'] }); }
      return id === null ? api.createExam(payloadOf(f, bankName)) : api.updateExam(id, payloadOf(f, bankName));
    },
    onSuccess: (r) => { void qc.invalidateQueries({ queryKey: ['staff-exams'] }); void qc.invalidateQueries({ queryKey: ['staff-exam', r.exam.id] }); notify('Saved.', 'success'); navigate(`/staff/exams/${r.exam.id}`); },
    onError: (e) => setError(e instanceof ApiError ? { message: e.message, problems: Array.isArray(e.body.problems) ? (e.body.problems as string[]) : [] } : { message: 'Could not save.', problems: [] }),
  });
  const e = existing.data?.exam;
  if (!form) return <Page title="Exams"><div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div></Page>;
  const started = Boolean(e && e.counts.started > 0);
  const institutes = list.data?.institutes ?? [];
  const pickBank = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > EXAM_LIMITS.bankChars) { setError({ message: 'That file is too large to be a problem set.', problems: [] }); return; }
    const text = await file.text();
    setForm((f) => (f ? { ...f, bankSource: 'file', bank: text, bankFile: file.name, keepAs: f.keepAs || file.name.replace(/[^A-Za-z0-9._ -]/g, '_') } : f));
  };
  const chosen = form.bankSource === 'server' ? usable.find((b) => b.name === form.serverBank) : null;
  const bankSize = chosen?.questions ?? (form.bankSource === 'keep' ? e?.bank.questions : undefined);
  const hasBank = form.bankSource === 'keep' ? id !== null : form.bankSource === 'server' ? Boolean(chosen) : form.bank !== null && (!form.keepOnServer || EXAM_LIMITS.bankName.test(form.keepAs.trim()));
  const ready = form.title.trim() && form.opensAt && form.closesAt && hasBank && (!form.questionCount.trim() || Number(form.questionCount) > 0);
  return (
    <Page title={id === null ? 'New exam' : `Edit: ${e?.title ?? ''}`}>
      <Link to={id === null ? '/staff/exams' : `/staff/exams/${id}`} className="mb-3 inline-flex items-center gap-1 text-[13px]"><ChevronLeft size={14} /> Back</Link>
      <Section title="Exam" description="Saved as a draft: nothing reaches a student until you publish it.">
        <label className="block text-[13px] font-medium">Title<input value={form.title} onChange={(ev) => set('title', ev.target.value)} maxLength={EXAM_LIMITS.titleChars} className="input mt-1" placeholder="Final exam" /></label>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="block text-[13px] font-medium">Opens<input type="datetime-local" value={form.opensAt} onChange={(ev) => set('opensAt', ev.target.value)} className="input mt-1" /></label>
          <label className="block text-[13px] font-medium">Closes <span className="font-normal text-[var(--muted)]">(for everyone, whenever they started)</span><input type="datetime-local" value={form.closesAt} onChange={(ev) => set('closesAt', ev.target.value)} className="input mt-1" /></label>
        </div>
      </Section>
      <Section title="Problem set" description="The instructors' Markdown file, with answers, rubrics and explanations. Base problem sets are kept on the server, outside the code repository; the exam takes a copy of the one it is made from. Students and the exam assistant only ever see a problem and its choices.">
        <div className="space-y-2.5 text-[13px]">
          {id !== null && e && (
            <label className="flex items-center gap-2"><input type="radio" name="bank" checked={form.bankSource === 'keep'} onChange={() => set('bankSource', 'keep')} /> Keep the exam's bank ({e.bank.questions} problems: {e.bank.mcq} multiple choice, {e.bank.short} short answer)</label>
          )}
          <div className={clsx(started && 'pointer-events-none opacity-50')}>
            <label className="flex items-center gap-2"><input type="radio" name="bank" checked={form.bankSource === 'server'} disabled={started || usable.length === 0} onChange={() => set('bankSource', 'server')} /> A problem set kept on the server</label>
            <div className="ml-6 mt-1">
              {banks.isPending ? <span className="text-[var(--muted)]"><Loader2 size={12} className="spin mr-1 inline" /> Looking…</span>
                : (banks.data?.banks.length ?? 0) === 0 ? <span className="text-[var(--muted)]">None yet. Upload a file below and keep it on the server.</span>
                  : (
                    <select className="input max-w-xl" value={form.serverBank} disabled={started} onChange={(ev) => setForm((f) => (f ? { ...f, bankSource: 'server', serverBank: ev.target.value } : f))}>
                      {(banks.data?.banks ?? []).map((b) => (
                        <option key={b.name} value={b.name} disabled={b.problems.length > 0}>{b.name} — {b.problems.length ? `does not parse: ${b.problems[0]}` : `${b.questions} problems (${b.mcq} multiple choice, ${b.short} short answer)`}</option>
                      ))}
                    </select>
                  )}
            </div>
          </div>
          <div className={clsx(started && 'pointer-events-none opacity-50')}>
            <label className="flex items-center gap-2"><input type="radio" name="bank" checked={form.bankSource === 'file'} disabled={started} onChange={() => set('bankSource', 'file')} /> A file from this computer</label>
            <div className="ml-6 mt-1 flex flex-wrap items-center gap-3">
              <label className="btn btn-secondary btn-sm"><FileUp size={13} /> Choose file<input type="file" hidden accept=".md,.markdown,.txt,text/markdown,text/plain" disabled={started} onChange={(ev) => { void pickBank(ev.target.files?.[0]); ev.target.value = ''; }} /></label>
              {form.bankFile ? <span className="text-[var(--text-2)]"><Check size={13} className="mr-1 inline text-[var(--ok)]" />{form.bankFile}</span> : <span className="text-[var(--muted)]">No file chosen.</span>}
            </div>
            {form.bankSource === 'file' && form.bank !== null && (
              <div className="ml-6 mt-2 flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-2"><input type="checkbox" checked={form.keepOnServer} onChange={(ev) => set('keepOnServer', ev.target.checked)} /> Keep it on the server as a base problem set, named</label>
                <input value={form.keepAs} onChange={(ev) => set('keepAs', ev.target.value)} disabled={!form.keepOnServer} className="input w-72 py-1 font-[family-name:var(--font-mono)] text-[13px]" placeholder="final-exam.md" aria-label="Name on the server" />
                {form.keepOnServer && !EXAM_LIMITS.bankName.test(form.keepAs.trim()) && <span className="text-[12px] text-[var(--danger)]">A file name ending in .md</span>}
              </div>
            )}
          </div>
        </div>
        <label className="mt-4 block max-w-xs text-[13px] font-medium">Problems on each paper{started && <Lock size={11} className="ml-1 inline text-[var(--muted)]" />}
          <input type="number" min={1} value={form.questionCount} onChange={(ev) => set('questionCount', ev.target.value)} disabled={started} className="input mt-1" placeholder={bankSize ? `all ${bankSize}` : 'all'} /></label>
        <p className="mt-2 text-[12.5px] text-[var(--muted)]">Leave it blank and every student gets every problem. With a smaller number, every paper takes the same number of problems of each kind from each section, and which ones is drawn per student. Either way the order of the problems and the lettering of the choices are drawn per student when they start.{started && ' Students already hold papers, so the bank and the paper size can no longer change.'}</p>
      </Section>
      <Section title="Audience" description="Who receives the exam chat when you publish. Everyone means every active account, staff included; staff are listed apart and are never locked out of their other chats.">
        <div className="flex flex-wrap gap-4 text-[13px]">
          {(['everyone', 'institutes', 'users'] as const).map((t) => (
            <label key={t} className="flex items-center gap-2"><input type="radio" name="audience" checked={form.audienceType === t} onChange={() => set('audienceType', t)} /> {t === 'everyone' ? 'Everyone' : t === 'institutes' ? 'Institutes' : 'Named people'}</label>
          ))}
        </div>
        {form.audienceType === 'institutes' && (
          <div className="mt-2 flex flex-wrap gap-3 text-[13px]">
            {institutes.map((i) => <label key={i.code} className="flex items-center gap-2"><input type="checkbox" checked={form.institutes.includes(i.code)} onChange={(ev) => set('institutes', ev.target.checked ? [...form.institutes, i.code] : form.institutes.filter((c) => c !== i.code))} /> {i.label}</label>)}
          </div>
        )}
        {form.audienceType === 'users' && <textarea value={form.emails} onChange={(ev) => set('emails', ev.target.value)} rows={4} placeholder="one email per line" className="input mt-2 font-[family-name:var(--font-mono)] text-[13px]" />}
      </Section>
      <Section title="The exam assistant" description="In a problem's session a student may write to the assistant; it is the only part of an exam that reaches a model. It sees that problem as the student does, never the key, and is told to explain wording and general background without solving anything or commenting on an answer.">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-[13px] font-medium">Messages per student, over the whole exam <span className="font-normal text-[var(--muted)]">(0 turns the assistant off)</span><input type="number" min={0} value={form.clarificationLimit} onChange={(ev) => set('clarificationLimit', ev.target.value)} className="input mt-1" /></label>
          <label className="block text-[13px] font-medium">Preferred model routes <span className="font-normal text-[var(--muted)]">(optional, e.g. primary:gpt-6-sol)</span><input value={form.clarificationRoutes} onChange={(ev) => set('clarificationRoutes', ev.target.value)} className="input mt-1 font-[family-name:var(--font-mono)] text-[13px]" placeholder="the course default, then the institute's own routes" /></label>
        </div>
      </Section>
      {error && (
        <div className="mb-3 text-[13px] text-[var(--danger)]">
          <p>{error.message}</p>
          {error.problems.length > 1 && <ul className="mt-1 list-disc pl-5">{error.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-primary" disabled={save.isPending || !ready} onClick={() => { setError(null); save.mutate(); }}>{save.isPending && <Loader2 size={14} className="spin" />} {id === null ? 'Save draft' : 'Save'}</button>
        <Link to={id === null ? '/staff/exams' : `/staff/exams/${id}`} className="btn btn-secondary">Cancel</Link>
      </div>
    </Page>
  );
}

function Detail({ id }: { id: number }) {
  const { me } = useMe();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { notify } = useToast();
  // While the exam can still change under the invigilators' eyes, the page keeps itself fresh.
  const q = useQuery({ queryKey: ['staff-exam', id], queryFn: () => api.staffExam(id), refetchInterval: (query) => (query.state.data && query.state.data.exam.phase !== 'closed' && query.state.data.exam.phase !== 'draft' ? 10_000 : false) });
  const [extendTo, setExtendTo] = useState('');
  const [showBank, setShowBank] = useState(false);
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['staff-exam', id] }); void qc.invalidateQueries({ queryKey: ['staff-exams'] }); };
  const fail = (err: unknown) => notify(err instanceof ApiError ? err.message : 'That did not work.', 'error');
  const action = useMutation({ mutationFn: (a: 'publish' | 'open' | 'close') => api.examAction(id, a), onSuccess: (r, a) => { refresh(); notify(a === 'publish' ? `Published${r.delivered ? `: delivered to ${r.delivered} account${r.delivered === 1 ? '' : 's'}` : ''}.` : a === 'open' ? 'The exam is open.' : 'The exam is closed.', 'success'); }, onError: fail });
  const extend = useMutation({ mutationFn: (closesAt: string) => api.extendExam(id, closesAt), onSuccess: () => { refresh(); setExtendTo(''); notify('Closing time moved.', 'success'); }, onError: fail });
  const reset = useMutation({ mutationFn: (userId: number) => api.resetExamSession(id, userId), onSuccess: () => { refresh(); notify('Attempt reset.', 'success'); }, onError: fail });
  const remove = useMutation({ mutationFn: () => api.deleteExam(id), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['staff-exams'] }); navigate('/staff/exams'); }, onError: fail });

  if (q.isPending) return <Page title="Exams"><div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div></Page>;
  if (q.isError || !q.data) return <Page title="Exams"><Section title="Exam not found" description="It may have been deleted, or none of your students received it." /></Page>;
  const { exam: e, sessions, questions } = q.data;
  const admin = me.role === 'admin';
  const busy = action.isPending || extend.isPending || remove.isPending;
  const students = sessions.filter((s) => !s.staff);
  const staff = sessions.filter((s) => s.staff);
  return (
    <Page title={e.title} width="max-w-5xl">
      <Link to="/staff/exams" className="mb-3 inline-flex items-center gap-1 text-[13px]"><ChevronLeft size={14} /> Exams</Link>
      <Section title={e.title}
        description={`Opens ${fmtTime(e.opensAt)} (${relative(e.opensAt)}) · closes ${fmtTime(e.closesAt)} (${relative(e.closesAt)})`}
        actions={<PhaseBadge phase={e.phase} />}>
        <div className="grid gap-3 text-[13px] sm:grid-cols-3">
          <div><div className="text-[11.5px] uppercase tracking-wide text-[var(--muted)]">Students</div><div className="mt-0.5 text-[15px] font-medium">{e.phase === 'draft' ? '—' : `${e.counts.started} of ${e.counts.recipients} started`}</div><div className="text-[var(--muted)]">{e.counts.completed} answered every problem</div></div>
          <div><div className="text-[11.5px] uppercase tracking-wide text-[var(--muted)]">Paper</div><div className="mt-0.5 text-[15px] font-medium">{e.questionCount} problems, {e.bank.paperPoints} points</div><div className="text-[var(--muted)]">from a bank of {e.bank.questions} ({e.bank.mcq} multiple choice, {e.bank.short} short answer)</div></div>
          <div><div className="text-[11.5px] uppercase tracking-wide text-[var(--muted)]">Exam assistant</div><div className="mt-0.5 text-[15px] font-medium">{e.clarificationLimit > 0 ? `up to ${e.clarificationLimit} messages per student` : 'off'}</div><div className="text-[var(--muted)]">{assistantRoutes(e)}</div></div>
        </div>
        <ul className="mt-3 text-[12.5px] text-[var(--text-2)]">{compositionLines(e.bank).map((line) => <li key={line}>{line}</li>)}</ul>
        {admin && e.audience && <div className="mt-2 text-[12.5px] text-[var(--muted)]">Audience: {e.audience.type === 'everyone' ? 'everyone' : e.audience.type === 'institutes' ? `institutes ${e.audience.institutes.join(', ')}` : `${e.audience.emails.length} named ${e.audience.emails.length === 1 ? 'person' : 'people'}`}</div>}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {admin && e.phase === 'draft' && <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => { if (confirm(`Publish "${e.title}"?\n\nEvery account in the audience receives the exam chat with the rules now. Nobody can start before ${fmtTime(e.opensAt)}.`)) action.mutate('publish'); }}><Send size={13} /> Publish</button>}
          {admin && e.phase === 'scheduled' && <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => { if (confirm(`Open "${e.title}" now, instead of at ${fmtTime(e.opensAt)}?`)) action.mutate('open'); }}><Play size={13} /> Open now</button>}
          {admin && (e.phase === 'scheduled' || e.phase === 'open') && <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => { if (confirm(`Close "${e.title}" for everyone now?\n\nRecorded answers stand; nothing more can be sent.`)) action.mutate('close'); }}><Square size={12} /> Close now</button>}
          {admin && e.phase !== 'draft' && (
            <span className="inline-flex items-center gap-1.5">
              <input type="datetime-local" value={extendTo} onChange={(ev) => setExtendTo(ev.target.value)} className="input w-auto py-1 text-[13px]" aria-label="New closing time" />
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !extendTo} onClick={() => extend.mutate(fromLocalInput(extendTo))}><CalendarClock size={13} /> {e.phase === 'closed' ? 'Reopen until' : 'Move closing time'}</button>
            </span>
          )}
          {admin && <Link to={`/staff/exams/${e.id}/edit`} className="btn btn-secondary btn-sm"><Pencil size={13} /> Edit</Link>}
          {/* The results carry the keys and the marks: an institute TA gets them once the exam is closed. */}
          {e.phase !== 'draft' && (admin || e.phase === 'closed') && <a className="btn btn-secondary btn-sm" href={api.examResultsUrl(e.id, 'json')}><Download size={13} /> Results (JSON)</a>}
          {e.phase !== 'draft' && (admin || e.phase === 'closed') && <a className="btn btn-secondary btn-sm" href={api.examResultsUrl(e.id, 'csv')}><Download size={13} /> Results (CSV)</a>}
          {e.phase !== 'draft' && !admin && e.phase !== 'closed' && <span className="text-[12.5px] text-[var(--muted)]">Results and marks open to institute TAs when the exam closes.</span>}
          {admin && <button type="button" className="btn btn-ghost btn-danger btn-sm" disabled={busy} onClick={() => { if (confirm(`Delete "${e.title}"?\n\nOnly possible while no student has started it.`)) remove.mutate(); }}><Trash2 size={13} /> Delete</button>}
        </div>
      </Section>

      {e.phase !== 'draft' && (
        <Section title="Students" description="Multiple-choice answers are marked as they come in (course admins see the marks during the exam, institute TAs once it is closed); short answers are graded afterwards from the results download, which also has every problem's session. “Away” counts the times a student’s exam page reported being left (tab hidden, window unfocused, another page opened).">
          <SessionTable rows={students} admin={admin} onReset={(s) => { if (confirm(`Reset ${s.name}'s attempt?\n\nTheir paper and every answer on it are discarded, and they start again with a new paper.`)) reset.mutate(s.userId); }} />
          {staff.length > 0 && (
            <>
              <div className="mb-1 mt-5 text-[11.5px] uppercase tracking-wide text-[var(--muted)]">Staff who received the paper (not counted above)</div>
              <SessionTable rows={staff} admin={admin} onReset={(s) => { if (confirm(`Reset ${s.name}'s attempt?`)) reset.mutate(s.userId); }} />
            </>
          )}
        </Section>
      )}

      {questions && (
        <Section title="Question bank" description="As parsed from the file, with the keys. Check it before publishing: this is what papers are drawn from and what the multiple-choice answers are marked against."
          actions={<button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowBank((s) => !s)} aria-expanded={showBank}>{showBank ? <ChevronDown size={13} /> : <ChevronRight size={13} />} {showBank ? 'Hide' : `Show ${questions.length} problems`}</button>}>
          {showBank && <ol className="space-y-3">{questions.map((qn) => <BankQuestion key={qn.qid} q={qn} />)}</ol>}
        </Section>
      )}
    </Page>
  );
}

function SessionTable({ rows, admin, onReset }: { rows: ExamSession[]; admin: boolean; onReset: (s: ExamSession) => void }) {
  if (!rows.length) return <div className="py-4 text-center text-[13px] text-[var(--muted)]">Nobody yet.</div>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]">
        <thead><tr className="text-left text-[11.5px] uppercase tracking-wide text-[var(--muted)]"><th className="py-1.5 pr-3 font-medium">Student</th><th className="py-1.5 pr-3 font-medium">Institute</th><th className="py-1.5 pr-3 font-medium">Progress</th><th className="py-1.5 pr-3 font-medium">Multiple choice</th><th className="py-1.5 pr-3 font-medium">Asked the assistant</th><th className="py-1.5 pr-3 font-medium">Away</th><th className="py-1.5 pr-3 font-medium">Last activity</th>{admin && <th className="py-1.5 font-medium" />}</tr></thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.userId} className="border-t border-[var(--border)]">
              <td className="py-2 pr-3"><div className="font-medium">{s.name}</div><div className="text-[12px] text-[var(--muted)]">{s.email}</div></td>
              <td className="py-2 pr-3 text-[var(--text-2)]">{s.institute ?? '—'}</td>
              <td className="py-2 pr-3 whitespace-nowrap tabular-nums">{!s.started ? <span className="text-[var(--muted)]">not started</span> : <span className={clsx(s.answered === s.total && 'text-[var(--ok)]')}>{s.answered} / {s.total}</span>}</td>
              <td className="py-2 pr-3 whitespace-nowrap tabular-nums text-[var(--text-2)]">{!s.started ? '—' : s.mcq.correct === null ? `${s.mcq.answered} of ${s.mcq.total} answered` : `${s.mcq.correct} right · ${s.mcq.answered} of ${s.mcq.total} answered`}</td>
              <td className="py-2 pr-3 tabular-nums text-[var(--text-2)]">{s.clarifications}</td>
              <td className={clsx('py-2 pr-3 tabular-nums', s.awayEvents > 0 ? 'text-[var(--warn)]' : 'text-[var(--text-2)]')}>{s.awayEvents}</td>
              <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-2)]">{s.lastActivityAt ? relative(s.lastActivityAt) : '—'}</td>
              {admin && <td className="py-2 text-right">{s.started && <button type="button" className="btn btn-ghost btn-sm" onClick={() => onReset(s)} title="Discard this attempt and let the student start again"><RotateCcw size={13} /> Reset</button>}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BankQuestion({ q }: { q: ExamBankQuestion }) {
  return (
    <li className="rounded-xl border border-[var(--border)] p-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{q.qid}</span>
        <span className="badge badge-muted">{q.kind === 'mcq' ? 'Multiple choice' : 'Short answer'}</span>
        {q.fixedOrder && <span className="badge badge-warn" title="The choices keep this order on every paper">fixed order</span>}
        <span className="text-[12px] text-[var(--muted)]">{q.section} · {q.points} points{q.source && ` · ${q.source}`}</span>
      </div>
      {q.concept && <div className="mt-1 text-[12.5px] italic text-[var(--text-2)]">{q.concept}</div>}
      <Markdown text={q.prompt} className="mt-1.5" />
      {q.kind === 'mcq' && (
        <ul className="mt-1.5 space-y-0.5">
          {q.choices.map((c) => (
            <li key={c.key} className={clsx('flex gap-2 rounded-md px-1.5', c.key === q.answerKey && 'bg-[var(--ok-soft)]')}><span className="w-4 shrink-0 font-medium">{c.key}.</span><Markdown text={c.text} className="min-w-0 flex-1" />{c.key === q.answerKey && <span className="badge badge-ok shrink-0 self-center">key</span>}</li>
          ))}
        </ul>
      )}
      <div className="mt-2 border-t border-[var(--border)] pt-2 text-[12.5px] text-[var(--text-2)]">
        {q.kind === 'short' && <div className="flex gap-2"><span className="w-20 shrink-0 font-medium text-[var(--text)]">Answer</span><Markdown text={q.answer} className="min-w-0 flex-1" /></div>}
        {q.rubric && <div className="flex gap-2"><span className="w-20 shrink-0 font-medium text-[var(--text)]">Rubric</span><Markdown text={q.rubric} className="min-w-0 flex-1" /></div>}
        {q.explanation && <div className="flex gap-2"><span className="w-20 shrink-0 font-medium text-[var(--text)]">Explanation</span><Markdown text={q.explanation} className="min-w-0 flex-1" /></div>}
      </div>
    </li>
  );
}
