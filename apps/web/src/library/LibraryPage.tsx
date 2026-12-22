import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { BookOpen, ChevronDown, Download, FileCheck, FileText, FolderGit2, Loader2, MoreHorizontal, Pencil, Plus, Presentation, Search, Trash2, Upload, X } from 'lucide-react';
import { LIBRARY_LIMITS, type LibraryDestination, type LibraryItem } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Menu } from '../ui/Menu.tsx';
import { Page } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';

const { fileBytes: FILE_MAX, filesPerItem: FILES_MAX, pdfReaderBytes: PDF_READER_MAX } = LIBRARY_LIMITS;
const isSlideFile = (name: string) => LIBRARY_LIMITS.slideExtensions.some((ext) => name.toLowerCase().endsWith(ext));

const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const fmtDate = (iso: string) => new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
function typeLabel(item: LibraryItem): string {
  if (item.category === 'slides') return item.files.length === 1 ? 'Slide deck' : `${item.files.length} slide files`;
  if (item.category === 'solutions') return item.files.length === 1 ? 'Solution' : `${item.files.length} solution files`;
  if (item.kind === 'repo') return 'GitHub repository';
  if (item.files.length !== 1) return `${item.files.length} files`;
  const ext = item.files[0]!.name.split('.').pop();
  return ext && ext !== item.files[0]!.name ? ext.toUpperCase() : 'File';
}
type Group = 'slides' | 'solutions' | 'course' | 'personal';
const groupOf = (i: LibraryItem): Group => (i.category === 'material' ? i.scope : i.category);

function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)}
      className={clsx('relative inline-flex h-[22px] w-[38px] shrink-0 items-center rounded-full transition-colors disabled:opacity-50', checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]')}>
      <span className={clsx('absolute h-[18px] w-[18px] rounded-full bg-white shadow-sm transition-transform', checked ? 'translate-x-[18px]' : 'translate-x-[2px]')} />
    </button>
  );
}

function ItemRow({ item }: { item: LibraryItem }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(item.name);
  const refresh = () => qc.invalidateQueries({ queryKey: ['library'] });
  const toggle = useMutation({
    mutationFn: (active: boolean) => api.patchLibrary(item.id, { active }),
    onMutate: (active) => qc.setQueryData<{ items: LibraryItem[] }>(['library'], (d) => d && { items: d.items.map((i) => (i.id === item.id ? { ...i, active } : i)) }),
    onError: () => { notify('Could not change that switch.', 'error'); void refresh(); },
    onSettled: () => void refresh(),
  });
  const rename = useMutation({
    mutationFn: (name: string) => api.patchLibrary(item.id, { name }),
    onSuccess: () => void refresh(),
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not rename.', 'error'),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteLibrary(item.id),
    onSuccess: () => { notify(`Deleted “${item.name}”.`, 'info'); void refresh(); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not delete.', 'error'),
  });
  const commit = () => { setRenaming(false); const v = draft.trim(); if (v && v !== item.name) rename.mutate(v); else setDraft(item.name); };
  const pdfs = item.kind === 'repo' ? [] : item.files.map((f, index) => ({ f, index })).filter(({ f }) => f.pdf);
  const Icon = item.category === 'slides' ? Presentation : item.category === 'solutions' ? FileCheck : item.kind === 'repo' ? FolderGit2 : item.files.length > 1 ? BookOpen : FileText;
  const open = (index: number) => window.open(api.libraryFileUrl(item.id, index), '_blank', 'noopener');
  const download = (index: number) => { const a = document.createElement('a'); a.href = api.libraryFileUrl(item.id, index, true); a.download = item.files[index]!.name; a.click(); };
  const readItems = pdfs.map(({ f, index }) => ({ label: f.size > PDF_READER_MAX ? `${f.name} (over 20 MB)` : f.name, disabled: f.size > PDF_READER_MAX, onSelect: () => open(index) }));

  return (
    <li className={clsx('flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 transition-opacity', !item.active && 'opacity-60')}>
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[var(--hover)] text-[var(--text-2)]"><Icon size={17} /></span>
      <div className="min-w-0 flex-1 basis-48">
        {renaming ? (
          <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { setDraft(item.name); setRenaming(false); } }} maxLength={200} className="input py-1 text-[14px]" />
        ) : (
          <div className="truncate text-[14px] font-medium" title={item.kind === 'repo' ? item.sourceUrl ?? item.name : item.files.map((f) => f.name).join('\n')}>{item.name}</div>
        )}
        <div className="truncate text-[12.5px] text-[var(--muted)]">
          {typeLabel(item)} · {fmtSize(item.size)} · {item.category !== 'material' ? `Shared ${fmtDate(item.createdAt)}` : item.scope === 'course' ? 'Reference' : 'Private'}
          {item.kind === 'repo' && item.sourceUrl && <> · <a href={`https://github.com/${item.sourceUrl}`} target="_blank" rel="noopener noreferrer">{item.sourceUrl}</a></>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {pdfs.length === 1 && <button type="button" className="btn btn-ghost btn-sm" disabled={pdfs[0]!.f.size > PDF_READER_MAX} title={pdfs[0]!.f.size > PDF_READER_MAX ? 'The reader supports PDFs up to 20 MB.' : `Open ${pdfs[0]!.f.name}`} onClick={() => open(pdfs[0]!.index)}><FileText size={14} /> Read PDF</button>}
        {pdfs.length > 1 && <Menu align="right" trigger={() => <button type="button" className="btn btn-ghost btn-sm"><FileText size={14} /> Read PDFs ({pdfs.length}) <ChevronDown size={12} /></button>} items={readItems} />}
        {item.downloadable && item.files.length === 1 && <button type="button" className="btn btn-ghost btn-sm" onClick={() => download(0)}><Download size={14} /> Download</button>}
        {item.downloadable && item.files.length > 1 && <Menu align="right" trigger={() => <button type="button" className="btn btn-ghost btn-sm"><Download size={14} /> Download <ChevronDown size={12} /></button>} items={item.files.map((f, index) => ({ label: `${f.name} (${fmtSize(f.size)})`, onSelect: () => download(index) }))} />}
        <span className="ml-1 inline-flex items-center gap-2 text-[12.5px] text-[var(--muted)]">
          <Switch checked={item.active} disabled={toggle.isPending} onChange={(v) => toggle.mutate(v)} label={`Use ${item.name} in AI chats`} />
          <span className="w-12">{item.active ? 'Active' : 'Inactive'}</span>
        </span>
        {item.manageable && (
          <Menu align="right" trigger={() => <button type="button" className="icon-btn h-8 w-8" aria-label="Item options"><MoreHorizontal size={16} /></button>}
            items={[
              { label: 'Rename', icon: <Pencil size={14} />, onSelect: () => { setDraft(item.name); setRenaming(true); } },
              { label: 'Delete', icon: <Trash2 size={14} />, danger: true, disabled: remove.isPending, onSelect: () => { if (confirm(`Delete “${item.name}”${item.scope === 'course' ? ' for everyone' : ''}? This removes its files.`)) remove.mutate(); } },
            ]} />
        )}
      </div>
    </li>
  );
}

function Choice<T extends string>({ value, current, set, children }: { value: T; current: T; set: (v: T) => void; children: ReactNode }) {
  return <button type="button" aria-pressed={current === value} onClick={() => set(value)} className="chip" data-active={current === value}>{children}</button>;
}

function AddDialog({ initialDestination, onClose }: { initialDestination: LibraryDestination; onClose: () => void }) {
  const { me } = useMe();
  const qc = useQueryClient();
  const { notify } = useToast();
  const isAdmin = me.role === 'admin';
  const [destination, setDestination] = useState<LibraryDestination>(initialDestination);
  const [method, setMethod] = useState<'files' | 'repo'>('files');
  const [name, setName] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [url, setUrl] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  const pickDestination = (d: LibraryDestination) => { setDestination(d); if (d === 'slides' || d === 'solutions') setMethod('files'); };

  const done = (item: LibraryItem) => { notify(`Added “${item.name}”.`, 'success'); void qc.invalidateQueries({ queryKey: ['library'] }); onClose(); };
  const upload = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append('destination', destination);
      if (name.trim()) form.append('name', name.trim());
      for (const f of files) form.append('files', f, f.name);
      setProgress(0);
      return api.uploadLibrary(form, (sent, total) => setProgress(total ? sent / total : 0));
    },
    onSuccess: (r) => { setProgress(null); done(r.item); },
    onError: (e) => { setProgress(null); setError(e instanceof ApiError ? e.message : 'Upload failed. Your selection is kept; try again.'); },
  });
  const clone = useMutation({
    mutationFn: () => api.cloneLibraryRepo({ url: url.trim(), name: name.trim() || undefined, destination }),
    onSuccess: (r) => done(r.item),
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not clone that repository.'),
  });
  const busy = upload.isPending || clone.isPending;
  const tooBig = files.filter((f) => f.size > FILE_MAX);
  const notSlides = destination === 'slides' ? files.filter((f) => !isSlideFile(f.name)) : [];
  const problems = [
    files.length > FILES_MAX ? `At most ${FILES_MAX} files per item.` : null,
    tooBig.length ? `Over 50 MB: ${tooBig.map((f) => f.name).join(', ')}.` : null,
    notSlides.length ? 'Slides must be PDF, PPT, PPTX, KEY or ODP files.' : null,
  ].filter(Boolean);
  const canSubmit = !busy && !problems.length && (method === 'files' ? files.length > 0 : url.trim().length > 0);
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center sm:items-center" role="presentation">
      <button type="button" className="absolute inset-0 bg-black/40" aria-label="Close" onClick={() => { if (!busy) onClose(); }} />
      <section role="dialog" aria-modal="true" aria-labelledby="library-add-title" className="fade-up card relative flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-b-none sm:rounded-b-[var(--radius-lg)]">
        <header className="flex items-center gap-2 border-b border-[var(--border)] px-5 py-3.5">
          <h2 id="library-add-title" className="text-[15px] font-semibold">Add material</h2>
          <span className="flex-1" />
          <button type="button" className="icon-btn" aria-label="Close" disabled={busy} onClick={onClose}><X size={16} /></button>
        </header>
        <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {isAdmin && (
            <div className="mb-4">
              <div className="mb-1.5 text-[12.5px] font-medium text-[var(--text-2)]">Where</div>
              <div className="flex flex-wrap gap-1.5">
                <Choice value="personal" current={destination} set={pickDestination}>My library</Choice>
                <Choice value="course" current={destination} set={pickDestination}>References (everyone)</Choice>
                <Choice value="slides" current={destination} set={pickDestination}>Slides (everyone)</Choice>
                <Choice value="solutions" current={destination} set={pickDestination}>Homework Solutions (everyone)</Choice>
              </div>
            </div>
          )}
          {(destination === 'personal' || destination === 'course') && (
            <div className="mb-4">
              <div className="mb-1.5 text-[12.5px] font-medium text-[var(--text-2)]">Source</div>
              <div className="flex flex-wrap gap-1.5">
                <Choice value="files" current={method} set={setMethod}>Upload files</Choice>
                <Choice value="repo" current={method} set={setMethod}>Public GitHub repository</Choice>
              </div>
            </div>
          )}
          <label className="block text-[12.5px] font-medium text-[var(--text-2)]">Name <span className="font-normal text-[var(--muted)]">(optional)</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} disabled={busy} placeholder={method === 'repo' ? 'Defaults to the repository name' : 'Defaults to the first file name'} className="input mt-1" />
          </label>
          {method === 'files' ? (
            <div className="mt-4">
              <button type="button" disabled={busy} onClick={() => picker.current?.click()} className="flex w-full flex-col items-center gap-1.5 rounded-xl border border-dashed border-[var(--border-strong)] px-4 py-6 text-[13.5px] text-[var(--text-2)] hover:bg-[var(--hover)]">
                <Upload size={20} className="text-[var(--muted)]" />
                {files.length ? `${files.length} file${files.length === 1 ? '' : 's'} selected · ${fmtSize(files.reduce((s, f) => s + f.size, 0))}` : 'Choose files'}
                <span className="text-[12px] text-[var(--muted)]">{destination === 'slides' ? 'PDF, PPT, PPTX, KEY or ODP · ' : ''}up to 50 MB each, {FILES_MAX} per item</span>
              </button>
              <input ref={picker} type="file" multiple hidden accept={destination === 'slides' ? LIBRARY_LIMITS.slideExtensions.join(',') : undefined} onChange={(e) => { setFiles([...(e.target.files ?? [])]); setError(null); e.target.value = ''; }} />
              {files.length > 0 && (
                <ul className="mt-2 max-h-32 overflow-y-auto text-[12.5px] text-[var(--muted)]">
                  {files.map((f, i) => <li key={i} className="flex justify-between gap-3"><span className="truncate">{f.name}</span><span className="shrink-0">{fmtSize(f.size)}</span></li>)}
                </ul>
              )}
            </div>
          ) : (
            <label className="mt-4 block text-[12.5px] font-medium text-[var(--text-2)]">Repository
              <input value={url} onChange={(e) => setUrl(e.target.value)} disabled={busy} placeholder="owner/repo or https://github.com/owner/repo" className="input mt-1" />
              <span className="mt-1 block font-normal text-[var(--muted)]">A shallow clone of the default branch, up to 250 MB, made read-only for the AI TA. GitHub, GitLab, Bitbucket and Codeberg.</span>
            </label>
          )}
          {problems.map((p) => <p key={p} className="mt-2 text-[13px] text-[var(--danger)]">{p}</p>)}
          {error && <p className="mt-3 rounded-lg bg-[var(--danger-soft)] px-3 py-2 text-[13px] text-[var(--danger)]">{error}</p>}
          {progress !== null && (
            <div className="mt-4">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--hover)]"><div className="h-full rounded-full bg-[var(--accent)] transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} /></div>
              <div className="mt-1 text-[12px] text-[var(--muted)]">{progress >= 1 ? 'Files sent. Waiting for the server to save them…' : `Uploading… ${Math.round(progress * 100)}%`}</div>
            </div>
          )}
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-[var(--border)] px-5 py-3">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-primary" disabled={!canSubmit} onClick={() => { setError(null); method === 'files' ? upload.mutate() : clone.mutate(); }}>
            {busy && <Loader2 size={14} className="spin" />}
            {error && method === 'files' ? 'Retry upload' : method === 'repo' ? 'Clone repository' : destination === 'slides' || destination === 'solutions' ? 'Share with students' : destination === 'course' ? 'Add to references' : 'Add to my library'}
          </button>
        </footer>
      </section>
    </div>
  );
}

const GROUPS: Array<{ key: Group; title: string; blurb: string; empty: [string, string] }> = [
  { key: 'slides', title: 'Slides', blurb: 'Lecture decks course staff have shared, newest first. Downloadable, and available to the AI TA while active.', empty: ['No slides shared yet', 'Lecture decks will appear here as course staff publish them.'] },
  { key: 'solutions', title: 'Homework Solutions', blurb: 'Worked solutions course staff have released, newest first. Downloadable, and available to the AI TA while active.', empty: ['No solutions released yet', 'Homework solutions will appear here as course staff release them.'] },
  { key: 'course', title: 'References', blurb: 'Shared reading and code from course staff, available to every AI chat while active.', empty: ['No references yet', 'Course staff can add shared references here.'] },
  { key: 'personal', title: 'My materials', blurb: 'Your private notes, data and repositories. Only your own chats can see them.', empty: ['Your library is ready', 'Add notes, data, or a repository when the AI TA needs extra context.'] },
];

/**
 * The Library: one browser over shared slides, homework solutions, shared references and the
 * student's private materials, each with its own on/off switch for AI turns.
 * Active items appear read-only under `library/` in the AI TA's workspace.
 */
export function LibraryPage() {
  const { me } = useMe();
  const isAdmin = me.role === 'admin';
  const q = useQuery({ queryKey: ['library'], queryFn: api.library });
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | Group>('all');
  const [adding, setAdding] = useState<LibraryDestination | null>(null);
  const items = q.data?.items ?? [];
  const counts = useMemo(() => ({ all: items.length, slides: items.filter((i) => groupOf(i) === 'slides').length, solutions: items.filter((i) => groupOf(i) === 'solutions').length, course: items.filter((i) => groupOf(i) === 'course').length, personal: items.filter((i) => groupOf(i) === 'personal').length }), [items]);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((i) => (filter === 'all' || groupOf(i) === filter) && (!needle || [i.name, i.sourceUrl, typeLabel(i), ...i.files.map((f) => f.name)].filter(Boolean).join(' ').toLowerCase().includes(needle)));
  }, [items, query, filter]);

  return (
    <Page title="Library">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[13.5px] focus-within:border-[var(--accent)]">
          <Search size={15} className="shrink-0 text-[var(--muted)]" />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search materials" className="w-full bg-transparent outline-none placeholder:text-[var(--muted)]" />
        </label>
        <div role="group" aria-label="Filter materials" className="flex flex-wrap gap-1">
          {([['all', 'All'], ['slides', 'Slides'], ['solutions', 'Solutions'], ['course', 'References'], ['personal', 'Mine']] as const).map(([k, label]) => (
            <button key={k} type="button" className="chip" data-active={filter === k} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label} <span className="opacity-70">{counts[k]}</span></button>
          ))}
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setAdding('personal')}><Plus size={15} /> Add material</button>
      </div>
      {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading the library…</div>}
      {q.isError && <div className="card p-5 text-[13.5px] text-[var(--danger)]">Could not load the Library.</div>}
      {q.data && GROUPS.filter((g) => filter === 'all' || filter === g.key).map((g) => {
        const rows = visible.filter((i) => groupOf(i) === g.key);
        const inGroup = counts[g.key];
        return (
          <section key={g.key} className="mb-5">
            <header className="mb-2 flex flex-wrap items-end gap-x-3 gap-y-1 px-1">
              <div>
                <h2 className="text-[15px] font-semibold">{g.title} <span className="text-[12.5px] font-normal text-[var(--muted)]">· {inGroup} {g.key === 'slides' ? (inGroup === 1 ? 'deck' : 'decks') : inGroup === 1 ? 'item' : 'items'}</span></h2>
                <p className="text-[12.5px] text-[var(--muted)]">{g.blurb}</p>
              </div>
              <span className="flex-1" />
              {isAdmin && g.key !== 'personal' && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdding(g.key)}><Plus size={13} /> {g.key === 'slides' ? 'Add slides' : g.key === 'solutions' ? 'Add solution' : 'Add reference'}</button>}
            </header>
            {rows.length ? (
              <ul className="card divide-y divide-[var(--border)]">{rows.map((i) => <ItemRow key={i.id} item={i} />)}</ul>
            ) : (
              <div className="card px-5 py-6 text-center text-[13.5px]">
                <div className="font-medium">{inGroup ? 'No matches here' : g.empty[0]}</div>
                <div className="text-[var(--muted)]">{inGroup ? 'Nothing in this section matches your search.' : g.empty[1]}</div>
              </div>
            )}
          </section>
        );
      })}
      {adding && <AddDialog initialDestination={adding} onClose={() => setAdding(null)} />}
    </Page>
  );
}
