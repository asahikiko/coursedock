import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowUp, Check, ChevronDown, ChevronRight, EyeOff, GraduationCap, Loader2, MessageCircleQuestion, Play, Square } from 'lucide-react';
import type { ExamEventType, ExamPhase, StudentExam, StudentExamItem } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useChat } from '../chat/context.tsx';
import { Markdown } from '../chat/Markdown.tsx';
import type { UiMessage } from '../chat/store.ts';
import { fmtTime } from '../assignments/status.ts';

/** The phase by the server's clock: a published exam opens and closes on time without anything being sent, so the page works it out between refreshes. */
export function examPhaseAt(e: Pick<StudentExam, 'phase' | 'opensAt' | 'closesAt'>, now: number): ExamPhase {
  // Closed by staff ahead of the closing time: the server's word stands.
  if (e.phase === 'closed' && now < new Date(e.closesAt).getTime()) return 'closed';
  if (now < new Date(e.opensAt).getTime()) return 'scheduled';
  return now < new Date(e.closesAt).getTime() ? 'open' : 'closed';
}

/** 1:02:03, 12:05, 0:09. */
export function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h > 0 ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

const KIND = { mcq: 'Multiple choice', short: 'Short answer' } as const;
const letter = (index: number) => String.fromCharCode(65 + index);

/**
 * While a started exam is open, reports to the server when its page is left
 * and returned to: the tab hidden, the window unfocused, or another page of
 * the app opened. A tab switch fires both a blur and a hide; only the hide is
 * reported, so one departure counts once.
 */
function useProctor(examId: number, active: boolean, onCount: (awayEvents: number) => void) {
  const report = useRef(onCount);
  report.current = onCount;
  useEffect(() => {
    if (!active) return;
    const send = (type: ExamEventType) => { void api.examEvent(examId, type).then((r) => report.current(r.awayEvents)).catch(() => { /* offline: the next event tries again */ }); };
    let blurTimer: ReturnType<typeof setTimeout> | undefined;
    let blurred = false;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { clearTimeout(blurTimer); send('hidden'); } else send('visible');
    };
    const onBlur = () => {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => { if (document.visibilityState === 'visible') { blurred = true; send('blur'); } }, 200);
    };
    const onFocus = () => { clearTimeout(blurTimer); if (blurred) { blurred = false; send('focus'); } };
    send('enter');
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      clearTimeout(blurTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      send('leave');
    };
  }, [examId, active]);
}

/**
 * A student's exam: the card (when it opens and closes by the server's clock,
 * the Start button, how far they are), the rules, and the problems of their
 * paper. Each problem unrolls into its own session: the problem, an answer
 * box, and the student's talk with the exam assistant. Nothing here says
 * whether an answer is right.
 */
export function ExamPaper({ examId, threadId }: { examId: number; threadId: number }) {
  const qc = useQueryClient();
  const store = useChat();
  const q = useQuery({ queryKey: ['exam', examId], queryFn: () => api.exam(examId) });
  const [away, setAway] = useState<number | null>(null);
  const [opened, setOpened] = useState<Set<number>>(() => new Set());
  const [showRules, setShowRules] = useState<boolean | null>(null);
  // Progress and window changes arrive as a thread-list refresh or an exam event; either way, reload.
  const summary = store.threads.find((t) => t.id === threadId)?.exam;
  const summaryKey = JSON.stringify(summary ?? null);
  useEffect(() => { void qc.invalidateQueries({ queryKey: ['exam', examId] }); }, [summaryKey, qc, examId]);
  useEffect(() => {
    const onEvent = () => { void qc.invalidateQueries({ queryKey: ['exam', examId] }); };
    window.addEventListener('d8:exam', onEvent);
    return () => window.removeEventListener('d8:exam', onEvent);
  }, [qc, examId]);

  const e = q.data?.exam;
  // The countdown runs on the server's clock: the device's may be minutes off. The offset is taken against the moment
  // the answer arrived, not the moment this page mounted, so data kept from an earlier visit does not skew it.
  const offset = e ? new Date(e.serverNow).getTime() - q.dataUpdatedAt : 0;
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setTick(Date.now()), 1000); return () => clearInterval(t); }, []);
  const now = tick + offset;
  const phase = e ? examPhaseAt(e, now) : null;
  // The clock carried the exam across its opening or closing time: fetch the server's view, and the sidebar's with it.
  const lastPhase = useRef<ExamPhase | null>(null);
  const refreshThreads = store.refreshThreads;
  useEffect(() => {
    if (!phase) return;
    if (lastPhase.current !== null && lastPhase.current !== phase) { void qc.invalidateQueries({ queryKey: ['exam', examId] }); void refreshThreads(); }
    lastPhase.current = phase;
  }, [phase, qc, examId, refreshThreads]);
  useProctor(examId, Boolean(e?.started) && phase === 'open', setAway);

  const start = useMutation({
    mutationFn: () => api.startExam(examId),
    onSuccess: (r) => { qc.setQueryData(['exam', examId], r); void refreshThreads(); void store.loadThread(threadId).catch(() => {}); },
    onError: (err) => { store.notify(err instanceof ApiError ? err.message : 'Could not start the exam. Try again.', 'error'); void qc.invalidateQueries({ queryKey: ['exam', examId] }); },
  });

  if (!e || !phase) {
    return <div className="grid h-full place-items-center text-[13px] text-[var(--muted)]">{q.isError ? 'Could not load the exam. Reload the page.' : <Loader2 className="spin" size={20} />}</div>;
  }
  const closesIn = new Date(e.closesAt).getTime() - now;
  const badge = phase === 'scheduled' ? { text: `Opens in ${fmtCountdown(new Date(e.opensAt).getTime() - now)}`, className: 'badge-muted' }
    : phase === 'open' ? { text: `${fmtCountdown(closesIn)} left`, className: closesIn < 5 * 60_000 ? 'badge-danger' : closesIn < 15 * 60_000 ? 'badge-warn' : 'badge-ok' }
      : { text: 'Closed', className: 'badge-muted' };
  const awayEvents = away ?? e.awayEvents;
  const rules = store.messagesById[threadId] ?? [];
  const rulesOpen = showRules ?? !e.started;
  const assistantLeft = Math.max(0, e.clarificationLimit - e.clarificationsUsed);
  const toggle = (position: number) => setOpened((s) => { const next = new Set(s); if (next.has(position)) next.delete(position); else next.add(position); return next; });

  return (
    <div className="scrollbar-thin h-full min-h-0 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-4 pb-10 pt-3 sm:px-6">
        <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-sm)]">
          <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 sm:px-5">
            <GraduationCap size={16} className="shrink-0 text-[var(--accent)]" />
            <span className="min-w-[8rem] flex-1 truncate text-[13.5px] font-medium">{e.title}</span>
            <span className={clsx('badge shrink-0 tabular-nums', badge.className)} title={phase === 'open' ? `Closes ${fmtTime(e.closesAt)}` : phase === 'scheduled' ? `Opens ${fmtTime(e.opensAt)}` : `Closed ${fmtTime(e.closesAt)}`}>{badge.text}</span>
            {e.started && <span className="badge badge-muted shrink-0 tabular-nums" title="Problems with a recorded answer">{e.answered} / {e.total} answered</span>}
            {phase === 'open' && !e.started && (
              <button type="button" className="btn btn-primary btn-sm shrink-0" disabled={start.isPending} onClick={() => start.mutate()}>{start.isPending ? <Loader2 size={13} className="spin" /> : <Play size={13} />} Start exam</button>
            )}
          </div>
          <div className="px-4 pb-3 text-[12.5px] text-[var(--text-2)] sm:px-5">
            <div>Opens <span className="font-medium text-[var(--text)]">{fmtTime(e.opensAt)}</span> · closes <span className="font-medium text-[var(--text)]">{fmtTime(e.closesAt)}</span> · {e.questionCount} problems, {e.paperPoints} points</div>
            <div className="mt-1.5">
              {phase === 'scheduled' && 'You can read the rules now. The Start button appears here when the exam opens.'}
              {phase === 'open' && !e.started && 'The exam is open. Start when you are ready: the clock above runs for everyone, whenever you start.'}
              {phase === 'open' && e.started && 'Open a problem below to work on it. Every answer is saved when you send it; there is nothing to submit at the end.'}
              {phase === 'closed' && (e.started ? `The exam is closed. ${e.answered} of ${e.total} answers are recorded; grading happens afterwards.` : 'The exam is closed.')}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[var(--muted)]">
              <span className="inline-flex items-center gap-1" title="Closed book: leaving this page, switching tabs or windows is recorded for the invigilators"><EyeOff size={12} /> Leaving this page is recorded{e.started ? ` (${awayEvents} so far)` : ''}.</span>
              {e.started && e.clarificationLimit > 0 && <span className="inline-flex items-center gap-1" title="Messages you may still send to the exam assistant, over all problems"><MessageCircleQuestion size={12} /> {assistantLeft} of {e.clarificationLimit} messages to the assistant left</span>}
              <span className="flex-1" />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowRules(!rulesOpen)} aria-expanded={rulesOpen}>{rulesOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />} Rules</button>
            </div>
          </div>
        </div>

        {rulesOpen && (
          <div className="mt-3 space-y-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3.5 sm:px-5">
            {rules.length === 0 && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={12} className="spin mr-1 inline" /> Loading…</div>}
            {rules.filter((m) => m.role === 'assistant').map((m) => <Markdown key={m.id} text={m.content} />)}
          </div>
        )}

        {e.started && (
          <ol className="mt-3 space-y-2" aria-label="Problems">
            {e.items.map((item) => (
              <ProblemRow key={item.position} exam={e} item={item} phase={phase} open={opened.has(item.position)} onToggle={() => toggle(item.position)} />
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

/** One problem of the paper: a header that says where it stands, unrolling into the problem's session. */
function ProblemRow({ exam, item, phase, open, onToggle }: { exam: StudentExam; item: StudentExamItem; phase: ExamPhase; open: boolean; onToggle: () => void }) {
  return (
    <li className="rounded-2xl border border-[var(--border)] bg-[var(--surface)]">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2.5 text-left sm:px-5">
        {open ? <ChevronDown size={15} className="shrink-0 text-[var(--muted)]" /> : <ChevronRight size={15} className="shrink-0 text-[var(--muted)]" />}
        <span className="text-[13.5px] font-medium">{item.qid}</span>
        <span className="text-[12.5px] text-[var(--muted)]">{KIND[item.kind]} · {item.points} points</span>
        <span className="flex-1" />
        {item.asked > 0 && <span className="badge badge-muted shrink-0" title="Messages you sent to the assistant about this problem">{item.asked} asked</span>}
        {item.answer
          ? <span className="badge badge-ok shrink-0 gap-1" title={`Recorded ${fmtTime(item.answer.answeredAt)}`}><Check size={11} /> Answered{item.answer.choice ? `: ${item.answer.choice}` : ''}</span>
          : <span className="badge badge-muted shrink-0">Not answered</span>}
      </button>
      {open && <ProblemSession exam={exam} item={item} phase={phase} />}
    </li>
  );
}

/**
 * The session of one problem: the problem as this student sees it, the answer
 * box, and their talk with the exam assistant. It is a chat of its own on the
 * server; an answer is a message of it that starts with `Answer:`, which the
 * server records itself, and anything else goes to the assistant.
 */
function ProblemSession({ exam, item, phase }: { exam: StudentExam; item: StudentExamItem; phase: ExamPhase }) {
  const store = useChat();
  const qc = useQueryClient();
  const messages = store.messagesById[item.chatId];
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState('');
  const loadThread = store.loadThread;
  useEffect(() => {
    if (messages !== undefined) return;
    setFailed(false);
    void loadThread(item.chatId).catch(() => setFailed(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.chatId, messages === undefined]);

  const running = Boolean(store.running[item.chatId]);
  const open = phase === 'open';
  const assistant = exam.clarificationLimit > 0;
  const send = async (content: string) => {
    await store.send(item.chatId, content);
    void qc.invalidateQueries({ queryKey: ['exam', exam.id] });
  };
  const ask = () => { const text = draft.trim(); if (!text || running || !open) return; setDraft(''); void send(text); };
  const end = useRef<HTMLDivElement>(null);
  const talk = (messages ?? []).slice(1);
  useEffect(() => { if (talk.length) end.current?.scrollIntoView({ block: 'nearest' }); }, [talk.length, talk[talk.length - 1]?.content.length]); // eslint-disable-line react-hooks/exhaustive-deps

  if (messages === undefined) {
    return <div className="px-4 pb-4 text-[13px] text-[var(--muted)] sm:px-5">{failed ? <>Could not load this problem. <button type="button" className="underline" onClick={() => { setFailed(false); void loadThread(item.chatId).catch(() => setFailed(true)); }}>Try again</button></> : <><Loader2 size={12} className="spin mr-1 inline" /> Loading…</>}</div>;
  }
  // The session's first message is the problem; its heading repeats what the row already says.
  const problem = (messages[0]?.content ?? '').replace(/^###[^\n]*\n+/, '');
  return (
    <div className="border-t border-[var(--border)] px-4 pb-4 pt-3 sm:px-5">
      <Markdown text={problem} />
      <AnswerBox item={item} disabled={!open || running} onAnswer={(text) => void send(`Answer: ${text}`)} />
      <div className="mt-4 border-t border-[var(--border)] pt-3">
        <div className="mb-2 flex items-center gap-1.5 text-[11.5px] uppercase tracking-wide text-[var(--muted)]"><MessageCircleQuestion size={12} /> Session</div>
        {talk.length === 0 && <div className="text-[12.5px] text-[var(--muted)]">{assistant ? 'Ask the exam assistant what this problem means or about the background behind it. It will not solve the problem or say whether an answer is right.' : 'There is no assistant in this exam. Your answers to this problem appear here.'}</div>}
        <div className="space-y-2.5">
          {talk.map((m) => <SessionMessage key={m.id} m={m} />)}
        </div>
        <div ref={end} />
        {open && (
          <div className="mt-3 flex items-end gap-2 rounded-2xl border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-2 focus-within:border-[var(--accent)]">
            <textarea value={draft} onChange={(ev) => setDraft(ev.target.value)} rows={Math.min(6, Math.max(1, draft.split('\n').length))}
              onKeyDown={(ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) { ev.preventDefault(); ask(); } }}
              placeholder={assistant ? `Ask the assistant about ${item.qid}…` : 'There is no assistant in this exam.'} disabled={!assistant} aria-label={`Message to the assistant about ${item.qid}`}
              className="min-h-[1.6rem] w-full resize-none bg-transparent text-[14px] leading-relaxed outline-none placeholder:text-[var(--muted)]" />
            {running
              ? <button type="button" className="btn btn-secondary h-8 w-8 shrink-0 rounded-full p-0" onClick={() => void store.stop(item.chatId)} aria-label="Stop"><Square size={12} fill="currentColor" /></button>
              : <button type="button" className="btn btn-primary h-8 w-8 shrink-0 rounded-full p-0 disabled:opacity-40" disabled={!assistant || !draft.trim()} onClick={ask} aria-label="Send to the assistant"><ArrowUp size={15} /></button>}
          </div>
        )}
      </div>
    </div>
  );
}

function SessionMessage({ m }: { m: UiMessage }) {
  if (m.role === 'user') {
    return <div className="flex justify-end"><div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-[var(--hover)] px-3.5 py-2 text-[14px]">{m.content}</div></div>;
  }
  return (
    <div className="text-[14px]">
      {m.content ? <Markdown text={m.content} /> : m.status === 'running' ? <span className="text-[13px] text-[var(--muted)]"><Loader2 size={12} className="spin mr-1 inline" /> The assistant is answering…</span> : null}
      {m.status === 'error' && !m.content && <span className="text-[13px] text-[var(--danger)]">{m.error ?? 'No reply.'}</span>}
    </div>
  );
}

/** Where an answer is given: one click for a multiple-choice problem, a text box for a short answer. What is shown as the answer is what the server holds. */
function AnswerBox({ item, disabled, onAnswer }: { item: StudentExamItem; disabled: boolean; onAnswer: (text: string) => void }) {
  const saved = item.answer;
  const [text, setText] = useState(saved?.text ?? '');
  // The server's copy changed (answered from the session, or in another tab): show it, unless the student is mid-edit of something else.
  const lastSaved = useRef(saved?.text ?? '');
  useEffect(() => {
    const next = saved?.text ?? '';
    if (next !== lastSaved.current) { setText((current) => (current === lastSaved.current ? next : current)); lastSaved.current = next; }
  }, [saved?.text]);

  if (item.kind === 'mcq') {
    return (
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="text-[12.5px] font-medium text-[var(--text-2)]">Your answer</span>
        {Array.from({ length: item.choices }, (_, i) => letter(i)).map((l) => (
          <button key={l} type="button" disabled={disabled} aria-pressed={saved?.choice === l} onClick={() => { if (saved?.choice !== l) onAnswer(l); }}
            className={clsx('btn btn-sm min-w-[2.4rem]', saved?.choice === l ? 'btn-primary' : 'btn-secondary')}>{l}</button>
        ))}
        <span className="text-[12px] text-[var(--muted)]">{saved ? `Saved ${fmtTime(saved.answeredAt)}${saved.revisions > 0 ? ' · changed' : ''}` : 'Not answered yet'}</span>
      </div>
    );
  }
  const changed = text.trim() !== (saved?.text ?? '').trim();
  return (
    <div className="mt-3">
      <label className="block text-[12.5px] font-medium text-[var(--text-2)]">Your answer
        <textarea value={text} onChange={(ev) => setText(ev.target.value)} rows={4} disabled={disabled && !changed} placeholder="Write your answer and the reasoning behind it."
          className="input mt-1 text-[14px] leading-relaxed" /></label>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-primary btn-sm" disabled={disabled || !text.trim() || !changed} onClick={() => onAnswer(text.trim())}>{saved ? 'Save changes' : 'Save answer'}</button>
        <span className="text-[12px] text-[var(--muted)]">{saved ? `${changed ? 'Not saved yet · last saved' : 'Saved'} ${fmtTime(saved.answeredAt)}${saved.revisions > 0 ? ' · changed' : ''}` : 'Not answered yet'}</span>
      </div>
    </div>
  );
}
