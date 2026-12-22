import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Loader2, Lock, MessageSquare, Pin, Plus, Search } from 'lucide-react';
import type { ThreadSummary } from '@coursedock/contracts';
import { api } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { useChat } from '../chat/context.tsx';
import { threadPath } from '../chat/paths.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { Page } from '../ui/Page.tsx';
import { timeAgo } from '../ui/time.ts';

type Board = 'course' | 'institute';

const COPY: Record<Board, { title: string; action: string; empty: string; placeholder: string }> = {
  course: { title: 'Public posts', action: 'New post', empty: 'No posts yet. Start the first one.', placeholder: 'What do you want to ask or tell the class?' },
  institute: { title: 'Ask a human TA', action: 'Ask a question', empty: 'No questions yet.', placeholder: 'What do you want to ask your institute’s teaching assistants?' },
};

function PostRow({ t, onOpen }: { t: ThreadSummary; onOpen: () => void }) {
  const meta = [t.author?.name, t.author?.staff ? 'Course staff' : null, timeAgo(t.updatedAt), `${t.replyCount} ${t.replyCount === 1 ? 'reply' : 'replies'}`, t.running ? 'AI answering' : null].filter(Boolean).join(' · ');
  return (
    <li>
      <button type="button" onClick={onOpen} className="flex w-full items-start gap-3.5 px-4 py-3 text-left transition-colors hover:bg-[var(--hover)]">
        <Avatar name={t.author?.name ?? '?'} src={t.author?.avatarUrl} size={36} className="mt-0.5 ring-1 ring-[var(--border)]" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {t.pinnedGlobal && <span title="Pinned by course staff" className="text-[var(--accent)]"><Pin size={13} /></span>}
            {t.locked && <span title="Locked by course staff" className="text-[var(--muted)]"><Lock size={13} /></span>}
            <span className="truncate text-[14.5px] font-medium">{t.title}</span>
          </div>
          {t.excerpt && t.excerpt.replace(/\s+/g, ' ').trim() !== t.title && <div className="line-clamp-2 text-[13px] text-[var(--text-2)]">{t.excerpt}</div>}
          <div className={clsx('mt-1 text-[12px] text-[var(--muted)]', t.author?.staff && 'text-[var(--alt)]')}>{meta}</div>
        </div>
      </button>
    </li>
  );
}

function NewPostDialog({ board, institute, onClose }: { board: Board; institute: string | null; onClose: () => void }) {
  const { me, institutes } = useMe();
  const store = useChat();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [target, setTarget] = useState<string | null>(institute);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!content.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const t = await store.createThread({ visibility: board, institute: target ?? undefined, title: title.trim() || undefined, content: content.trim() });
      onClose();
      navigate(threadPath(t));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not post.');
    } finally {
      setBusy(false);
    }
  };
  const queueLabel = institutes.find((i) => i.code === target)?.label ?? me.instituteLabel ?? 'your institute';
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 sm:items-center sm:p-4" role="presentation" onClick={onClose}>
      <form role="dialog" aria-modal="true" aria-labelledby="new-post-title" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void submit(e)}
        className="fade-up card w-full max-w-lg rounded-b-none p-5 sm:rounded-b-[var(--radius-lg)]">
        <h2 id="new-post-title" className="text-[15px] font-semibold">{COPY[board].action}</h2>
        <p className="mt-0.5 text-[13px] text-[var(--muted)]">
          {board === 'course' ? 'Everyone in the course can read and reply. Mention @ai in a reply to bring in the AI TA.' : `Read by ${queueLabel}’s students and course staff. The human TAs reply; mention @ai in a reply to bring in the AI TA.`}
        </p>
        {board === 'institute' && me.role === 'admin' && (
          <label className="mt-4 block text-[13px]">
            <span className="mb-1 block text-[var(--muted)]">Institute queue</span>
            <select value={target ?? ''} onChange={(e) => setTarget(e.target.value || null)} className="input">
              {institutes.map((i) => <option key={i.code} value={i.code}>{i.label}</option>)}
            </select>
          </label>
        )}
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title (optional)" maxLength={120} className="input mt-4" />
        <textarea autoFocus value={content} onChange={(e) => setContent(e.target.value)} placeholder={COPY[board].placeholder} rows={6} className="input mt-2 min-h-[140px] resize-y"
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void submit(e); }} />
        {error && <div className="mt-2 text-[13px] text-[var(--danger)]">{error}</div>}
        <div className="mt-4 flex items-center justify-end gap-2">
          <span className="mr-auto hidden text-[11.5px] text-[var(--muted)] sm:inline"><span className="kbd">⌘</span>+<span className="kbd">Enter</span> to post</span>
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!content.trim() || busy}>{busy ? <Loader2 size={15} className="spin" /> : COPY[board].action}</button>
        </div>
      </form>
    </div>
  );
}

/**
 * A discussion board: course-wide public posts, or one institute's human-TA
 * queue. Students and TAs see their own institute's queue; admins pick one.
 * The list refetches whenever the server says a thread on this board changed.
 */
export function BoardPage({ board }: { board: Board }) {
  const { me, institutes } = useMe();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<string | null>(me.institute ?? institutes[0]?.code ?? null);
  const institute = board === 'institute' ? (me.role === 'admin' ? picked : me.institute) : null;
  const [query, setQuery] = useState('');
  const [composing, setComposing] = useState(false);
  const q = useQuery({
    queryKey: ['threads', board, institute],
    queryFn: () => api.threads({ visibility: board, institute }),
    enabled: board === 'course' || institute !== null,
    staleTime: 10_000,
  });
  useEffect(() => {
    const onThread = (e: Event) => { if ((e as CustomEvent).detail?.visibility === board) void queryClient.invalidateQueries({ queryKey: ['threads', board] }); };
    window.addEventListener('d8:thread', onThread);
    return () => window.removeEventListener('d8:thread', onThread);
  }, [board, queryClient]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (q.data?.threads ?? []).filter((t) => !needle || [t.title, t.excerpt, t.author?.name].filter(Boolean).join(' ').toLowerCase().includes(needle));
  }, [q.data, query]);
  const canAsk = board === 'course' || institute !== null;
  const instituteLabel = institutes.find((i) => i.code === institute)?.label ?? me.instituteLabel;

  return (
    <Page title={COPY[board].title}>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[13.5px] focus-within:border-[var(--accent)]">
          <Search size={15} className="shrink-0 text-[var(--muted)]" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={board === 'course' ? 'Search posts' : 'Search questions'} className="w-full bg-transparent outline-none placeholder:text-[var(--muted)]" />
        </label>
        <button type="button" className="btn btn-primary" onClick={() => setComposing(true)} disabled={!canAsk}><Plus size={16} /> {COPY[board].action}</button>
      </div>
      {board === 'institute' && me.role === 'admin' && institutes.length > 1 && (
        <div className="mb-4 flex flex-wrap gap-1.5" role="tablist" aria-label="Institute">
          {institutes.map((i) => (
            <button key={i.code} type="button" role="tab" aria-selected={i.code === institute} onClick={() => setPicked(i.code)} className="chip" data-active={i.code === institute ? 'true' : undefined}>{i.label}</button>
          ))}
        </div>
      )}
      <p className="mb-3 px-1 text-[13px] text-[var(--muted)]">
        {board === 'course'
          ? 'Questions and answers the whole course can read. People reply; mention @ai to bring in the AI TA.'
          : canAsk ? `Questions for ${instituteLabel}’s human teaching assistants, read by ${instituteLabel} and course staff.` : 'Choose your institute in Settings before asking its TAs.'}
      </p>
      {q.isPending && canAsk && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div>}
      {q.isError && <div className="card p-5 text-[13.5px] text-[var(--danger)]">Could not load the board.</div>}
      {q.data && rows.length === 0 && (
        <div className="card flex flex-col items-center gap-2 p-10 text-center text-[14px] text-[var(--muted)]"><MessageSquare size={22} />{query ? 'Nothing matches that search.' : COPY[board].empty}</div>
      )}
      {rows.length > 0 && <ul className="card divide-y divide-[var(--border)] overflow-hidden">{rows.map((t) => <PostRow key={t.id} t={t} onOpen={() => navigate(threadPath(t))} />)}</ul>}
      {composing && <NewPostDialog board={board} institute={institute} onClose={() => setComposing(false)} />}
    </Page>
  );
}
