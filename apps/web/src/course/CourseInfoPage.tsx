import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ExternalLink, Loader2, Pencil, Plus } from 'lucide-react';
import type { CourseSection } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Markdown } from '../chat/Markdown.tsx';
import { Page } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';

const fmtTime = (iso: string) => new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z').toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

type Draft = { id: number | null; title: string; content: string };

function SectionEditor({ draft, onDone }: { draft: Draft; onDone: (savedId?: number) => void }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [title, setTitle] = useState(draft.title);
  const [content, setContent] = useState(draft.content);
  const [error, setError] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['course-info'] });
  const save = useMutation({
    mutationFn: async () => (draft.id === null ? (await api.createCourseSection({ title, content })).id : (await api.updateCourseSection(draft.id, { title, content }), draft.id)),
    onSuccess: (id) => { void refresh(); notify('Saved.', 'success'); onDone(id); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not save.'),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteCourseSection(draft.id!),
    onSuccess: () => { void refresh(); notify('Tab deleted.', 'info'); onDone(); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not delete.'),
  });
  const busy = save.isPending || remove.isPending;
  return (
    <div className="card p-5">
      <label className="block text-[13px] font-medium">Tab name
        <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={80} placeholder="e.g. Schedule" className="input mt-1" />
      </label>
      <label className="mt-3 block text-[13px] font-medium">Content <span className="font-normal text-[var(--muted)]">(Markdown, LaTeX maths and inline HTML supported)</span>
        <textarea value={content} onChange={(e) => setContent(e.target.value)} rows={Math.min(28, Math.max(10, content.split('\n').length + 2))} placeholder={'## Section title\n\nMarkdown content…'} className="input mt-1 font-[family-name:var(--font-mono)] text-[13px] leading-relaxed" />
      </label>
      {error && <p className="mt-2 text-[13px] text-[var(--danger)]">{error}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-primary" disabled={busy || !title.trim() || !content.trim()} onClick={() => save.mutate()}>{save.isPending && <Loader2 size={14} className="spin" />} Save</button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => onDone()}>Cancel</button>
        <span className="flex-1" />
        {draft.id !== null && <button type="button" className="btn btn-ghost btn-danger" disabled={busy} onClick={() => { if (confirm(`Delete the “${draft.title}” tab? This cannot be undone.`)) remove.mutate(); }}>Delete tab</button>}
      </div>
    </div>
  );
}

/**
 * Course info: ordered Markdown tabs. Everyone reads them; course admins add,
 * rename, edit and delete them in place. Tabs follow the ARIA tab pattern
 * (Left/Right, Home, End move between them).
 */
export function CourseInfoPage() {
  const { me } = useMe();
  const isAdmin = me.role === 'admin';
  const q = useQuery({ queryKey: ['course-info'], queryFn: api.courseInfo });
  const sections = q.data?.sections ?? [];
  const [activeId, setActiveId] = useState<number | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => { if (sections.length && !sections.some((s) => s.id === activeId)) setActiveId(sections[0]!.id); }, [sections, activeId]);
  const active: CourseSection | undefined = sections.find((s) => s.id === activeId) ?? sections[0];
  const lastUpdated = sections.map((s) => s.updatedAt).filter((x): x is string => Boolean(x)).sort().pop();

  const onKey = (e: KeyboardEvent, index: number) => {
    const keys: Record<string, number> = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: sections.length - 1 };
    if (!(e.key in keys)) return;
    e.preventDefault();
    const next = (keys[e.key]! + sections.length) % sections.length;
    setActiveId(sections[next]!.id);
    tabRefs.current[next]?.focus();
  };

  return (
    <Page title="Course info">
      {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading course info…</div>}
      {q.isError && <div className="card p-5 text-[13.5px] text-[var(--danger)]">Could not load the course info.</div>}
      {q.data && (
        <>
          {sections.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center gap-1.5">
              <div role="tablist" aria-label="Course information sections" className="flex min-w-0 flex-wrap gap-1">
                {sections.map((s, i) => {
                  const selected = s.id === active?.id;
                  return (
                    <button key={s.id} ref={(el) => { tabRefs.current[i] = el; }} type="button" role="tab" id={`course-tab-${s.id}`} aria-selected={selected} aria-controls={`course-panel-${s.id}`} tabIndex={selected ? 0 : -1}
                      onClick={() => { setActiveId(s.id); setDraft(null); }} onKeyDown={(e) => onKey(e, i)}
                      className={clsx('rounded-full border px-3.5 py-1.5 text-[13.5px] font-medium transition-colors', selected ? 'border-transparent bg-[var(--accent)] text-[var(--accent-ink)]' : 'border-[var(--border)] bg-[var(--surface)] text-[var(--text-2)] hover:bg-[var(--hover)] hover:text-[var(--text)]')}>
                      {s.title}
                    </button>
                  );
                })}
              </div>
              {isAdmin && !draft && <button type="button" className="btn btn-secondary btn-sm ml-auto" onClick={() => setDraft({ id: null, title: '', content: '' })}><Plus size={14} /> Add tab</button>}
            </div>
          )}

          {draft ? (
            <SectionEditor key={draft.id ?? 'new'} draft={draft} onDone={(id) => { setDraft(null); if (id) setActiveId(id); }} />
          ) : sections.length === 0 ? (
            <div className="card p-8 text-center text-[14px] text-[var(--muted)]">
              No course info has been published yet.
              {isAdmin && <div className="mt-4"><button type="button" className="btn btn-primary" onClick={() => setDraft({ id: null, title: '', content: '' })}><Plus size={15} /> Add the first tab</button></div>}
            </div>
          ) : active && (
            <section role="tabpanel" id={`course-panel-${active.id}`} aria-labelledby={`course-tab-${active.id}`} tabIndex={0} className="card fade-up p-6 sm:p-8">
              <Markdown text={active.content} html className="text-[15.5px]" />
              {isAdmin && (
                <div className="mt-6 border-t border-[var(--border)] pt-4">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDraft({ id: active.id, title: active.title, content: active.content })}><Pencil size={13} /> Edit tab</button>
                </div>
              )}
            </section>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px] text-[var(--muted)]">
            {lastUpdated && <span>Last updated {fmtTime(lastUpdated)}</span>}
            {q.data.legacySite && <a href="/course/" target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1">A course site bundle is also published: open it <ExternalLink size={12} /></a>}
          </div>
        </>
      )}
    </Page>
  );
}
