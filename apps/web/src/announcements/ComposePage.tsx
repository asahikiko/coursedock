import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { ArrowLeft, Bot, Check, Eye, Loader2, MapPin, MapPinCheck, Megaphone, MessageSquareText, Paperclip, Pencil, Save, Search, Send, X } from 'lucide-react';
import { ANNOUNCEMENT_LIMITS, ATTENDANCE_RADIUS, type AnnouncementAttachment, type AnnouncementAudience, type AnnouncementInput, type AudienceOptions, type GeoPoint } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { AppShell } from '../chat/AppShell.tsx';
import { useChat } from '../chat/context.tsx';
import { LOCATION_MESSAGES, LocationError, currentPosition, fmtMetres, type LocationFailure } from '../chat/geolocation.ts';
import { Markdown } from '../chat/Markdown.tsx';
import { Page, Section } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';
import { fmtSize } from './format.ts';

const { files: FILES_MAX, fileBytes: FILE_MAX, titleChars: TITLE_MAX } = ANNOUNCEMENT_LIMITS;
const DAY = 86_400_000;

type AudienceType = AnnouncementAudience['type'];
/** What a student's reply does: reach staff, get an AI turn, or count as their attendance. */
type ReplyMode = 'staff' | 'ai' | 'attendance';
type RadiusChoice = '100' | '250' | '500' | '1000';
const RADIUS_CHOICES: RadiusChoice[] = ['100', '250', '500', '1000'];
type PinChoice = 'none' | '3d' | '1w' | '2w' | 'deadline' | 'forever';
type ArchiveChoice = 'never' | '3d' | '1w' | '2w' | '30d' | 'deadline';
const PIN_CHOICES: Array<[PinChoice, string]> = [['none', 'Not pinned'], ['3d', '3 days'], ['1w', '1 week'], ['2w', '2 weeks'], ['deadline', 'Until the deadline'], ['forever', 'Always']];
const ARCHIVE_CHOICES: Array<[ArchiveChoice, string]> = [['never', 'Never'], ['3d', 'After 3 days'], ['1w', 'After 1 week'], ['2w', 'After 2 weeks'], ['30d', 'After 30 days'], ['deadline', 'Day after the deadline']];
const DAYS: Record<string, number> = { '3d': 3, '1w': 7, '2w': 14, '30d': 30 };

/** A local wall-clock value for <input type="datetime-local">. */
function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const endOfDayIn = (days: number) => { const d = new Date(Date.now() + days * DAY); d.setHours(23, 59, 0, 0); return toLocalInput(d); };

function Panel({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="border-b border-[var(--border)] px-5 py-4 last:border-b-0">
      <div className="mb-2.5 flex items-baseline gap-2">
        <h3 className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-[var(--muted)]">{title}</h3>
        {hint && <span className="text-[12px] text-[var(--muted)]">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function Choice<T extends string>({ value, current, set, children, disabled }: { value: T; current: T; set: (v: T) => void; children: ReactNode; disabled?: boolean }) {
  return <button type="button" aria-pressed={current === value} disabled={disabled} onClick={() => set(value)} className="chip disabled:opacity-40" data-active={current === value}>{children}</button>;
}

function OptionCard({ selected, onSelect, icon, title, description }: { selected: boolean; onSelect: () => void; icon: ReactNode; title: string; description: string }) {
  return (
    <button type="button" role="radio" aria-checked={selected} onClick={onSelect}
      className={clsx('flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors', selected ? 'border-[var(--accent)] bg-[var(--accent-soft)]' : 'border-[var(--border)] hover:bg-[var(--hover)]')}>
      <span className={clsx('mt-0.5 shrink-0', selected ? 'text-[var(--accent)]' : 'text-[var(--muted)]')}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13.5px] font-medium">{title}</span>
        <span className="block text-[12px] leading-snug text-[var(--muted)]">{description}</span>
      </span>
      {selected && <Check size={15} className="mt-0.5 shrink-0 text-[var(--accent)]" />}
    </button>
  );
}

function CheckRow({ checked, onChange, label, meta }: { checked: boolean; onChange: (v: boolean) => void; label: string; meta?: string }) {
  return (
    <label className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13.5px] hover:bg-[var(--hover)]">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 accent-[var(--accent)]" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {meta && <span className="shrink-0 text-[12px] text-[var(--muted)]">{meta}</span>}
    </label>
  );
}

/**
 * The composer: the announcement on the left, its delivery settings on the
 * right, and a summary of who gets it and for how long before Publish. At
 * /announcements/:id/edit it edits a published one: the text, deadline, AI
 * instructions and files; audience and reply mode stay as published.
 */
export function ComposePage() {
  const params = useParams();
  const editId = params.id ? Number(params.id) : null;
  const editing = editId !== null;
  const { me } = useMe();
  const isAdmin = me.role === 'admin';
  const navigate = useNavigate();
  const qc = useQueryClient();
  const store = useChat();
  const { notify } = useToast();
  const options = useQuery({ queryKey: ['announcements', 'audience'], queryFn: api.audienceOptions, enabled: me.role !== 'student' });

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [preview, setPreview] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [kept, setKept] = useState<AnnouncementAttachment[]>([]);
  const [audienceType, setAudienceType] = useState<AudienceType>(isAdmin ? 'everyone' : 'institutes');
  const [institutes, setInstitutes] = useState<string[]>(isAdmin || !me.institute ? [] : [me.institute]);
  const [groupIds, setGroupIds] = useState<number[]>([]);
  const [emails, setEmails] = useState<string[]>([]);
  const [peopleQuery, setPeopleQuery] = useState('');
  const [replyMode, setReplyMode] = useState<ReplyMode>('staff');
  const aiEnabled = replyMode === 'ai';
  const attendance = replyMode === 'attendance';
  const [aiInstructions, setAiInstructions] = useState('');
  const [venue, setVenue] = useState<GeoPoint | null>(null);
  const [locating, setLocating] = useState<{ pending?: boolean; failure?: LocationFailure }>({});
  const [radius, setRadius] = useState<RadiusChoice>(String(ATTENDANCE_RADIUS.default) as RadiusChoice);
  const [deadline, setDeadline] = useState('');
  const [pin, setPin] = useState<PinChoice>('none');
  const [archive, setArchive] = useState<ArchiveChoice>('never');
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => { titleRef.current?.focus(); }, []);

  const list = useQuery({ queryKey: ['announcements'], queryFn: api.announcements, enabled: editing });
  const original = editing ? list.data?.announcements.find((a) => a.id === editId) ?? null : null;
  const [loadedId, setLoadedId] = useState<number | null>(null);
  if (original && loadedId !== original.id) {
    setLoadedId(original.id);
    setTitle(original.title);
    setContent(original.content);
    setKept(original.attachments);
    setAiInstructions(original.aiInstructions ?? '');
    setDeadline(original.deadline ? toLocalInput(new Date(original.deadline)) : '');
    setReplyMode(original.attendance ? 'attendance' : original.aiEnabled ? 'ai' : 'staff');
  }

  const opts: AudienceOptions | undefined = options.data;
  const people = useMemo(() => {
    const needle = peopleQuery.trim().toLowerCase();
    return (opts?.people ?? []).filter((p) => !needle || `${p.displayName} ${p.email} ${p.instituteLabel ?? ''}`.toLowerCase().includes(needle));
  }, [opts, peopleQuery]);

  const audience: AnnouncementAudience | null =
    audienceType === 'everyone' ? { type: 'everyone' }
      : audienceType === 'institutes' ? (institutes.length ? { type: 'institutes', institutes } : null)
        : audienceType === 'groups' ? (groupIds.length ? { type: 'groups', groupIds } : null)
          : emails.length ? { type: 'users', emails } : null;
  const recipientCount = !opts || !audience ? null
    : audience.type === 'everyone' ? opts.everyone
      : audience.type === 'institutes' ? opts.institutes.filter((i) => audience.institutes.includes(i.code)).reduce((n, i) => n + i.count, 0)
        : audience.type === 'groups' ? opts.groups.filter((g) => audience.groupIds.includes(g.id)).reduce((n, g) => n + g.count, 0)
          : audience.emails.length;

  const deadlineIso = deadline ? new Date(deadline).toISOString() : null;
  const tooBig = files.filter((f) => f.size > FILE_MAX);
  const problems = [
    kept.length + files.length > FILES_MAX ? `Attach at most ${FILES_MAX} files.` : null,
    tooBig.length ? `Over 20 MB: ${tooBig.map((f) => f.name).join(', ')}.` : null,
    pin === 'deadline' && !deadlineIso ? 'Pinning until the deadline needs a deadline.' : null,
    archive === 'deadline' && !deadlineIso ? 'Archiving after the deadline needs a deadline.' : null,
  ].filter((p): p is string => Boolean(p));
  const ready = title.trim().length > 0 && content.trim().length > 0 && problems.length === 0 && (editing ? original !== null : audience !== null && recipientCount !== 0);

  const publish = useMutation({
    mutationFn: () => {
      const input: AnnouncementInput = {
        title: title.trim(), content: content.trim(), audience: audience!, aiEnabled, aiInstructions: aiEnabled ? aiInstructions.trim() || null : null,
        deadline: deadlineIso,
        pinUntil: pin === 'none' ? null : pin === 'forever' ? 'forever' : pin === 'deadline' ? deadlineIso : new Date(Date.now() + DAYS[pin]! * DAY).toISOString(),
        autoArchiveAt: archive === 'never' ? null : archive === 'deadline' ? new Date(new Date(deadlineIso!).getTime() + DAY).toISOString() : new Date(Date.now() + DAYS[archive]! * DAY).toISOString(),
        attendance: attendance ? { venue, radiusM: Number(radius) } : null,
      };
      setProgress(0);
      return api.publishAnnouncement(input, files, (sent, total) => setProgress(total ? sent / total : 0));
    },
    onSuccess: (r) => {
      setProgress(null);
      setConfirming(false);
      notify(`Published “${r.announcement.title}” to ${r.announcement.stats?.recipients ?? recipientCount ?? 'the'} recipients.`, 'success');
      void qc.invalidateQueries({ queryKey: ['announcements'] });
      void store.refreshThreads();
      navigate('/announcements');
    },
    onError: (e) => { setProgress(null); setConfirming(false); setError(e instanceof ApiError ? e.message : 'Could not publish. Nothing was sent; try again.'); },
  });
  const save = useMutation({
    mutationFn: () => {
      setProgress(0);
      return api.editAnnouncement(editId!, {
        title: title.trim(), content: content.trim(), deadline: deadlineIso, aiInstructions: aiEnabled ? aiInstructions.trim() || null : null,
        keepAttachmentIds: kept.map((f) => f.id),
      }, files, (sent, total) => setProgress(total ? sent / total : 0));
    },
    onSuccess: (r) => {
      setProgress(null);
      setConfirming(false);
      notify(`Saved “${r.announcement.title}”. Recipients see the new version in their chat.`, 'success');
      void qc.invalidateQueries({ queryKey: ['announcements'] });
      void store.refreshThreads();
      navigate('/announcements');
    },
    onError: (e) => { setProgress(null); setConfirming(false); setError(e instanceof ApiError ? e.message : 'Could not save. Nothing was changed; try again.'); },
  });
  const busy = publish.isPending || save.isPending;
  // Publishing is a two-step click: the first arms the confirmation in the rail, the second sends.
  const submit = () => {
    if (!ready || busy) return;
    if (!confirming) { setConfirming(true); return; }
    setError(null);
    if (editing) save.mutate(); else publish.mutate();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); submit(); }
      if (e.key === 'Escape' && confirming && !busy) setConfirming(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  useEffect(() => { if (!ready) setConfirming(false); }, [ready]);

  if (editing && list.isSuccess && !original) return <Page title="Edit announcement"><Section title="Announcement not found" description="It may have been withdrawn, or it is outside what you manage." /></Page>;
  if (me.role === 'student') return <Page title="New announcement"><Section title="Course staff only" description="Announcements are published by course admins and institute TAs." /></Page>;

  const toggle = <T,>(list: T[], v: T, on: boolean) => (on ? [...new Set([...list, v])] : list.filter((x) => x !== v));
  // The venue is wherever the publisher stands when they press the button: the room, if they publish from it.
  const locateVenue = async () => {
    setLocating({ pending: true });
    try {
      setVenue(await currentPosition());
      setLocating({});
    } catch (err) {
      setLocating({ failure: err instanceof LocationError ? err.reason : 'unavailable' });
    }
  };
  const summary = [
    recipientCount === null ? 'Choose who receives it' : `${recipientCount} recipient${recipientCount === 1 ? '' : 's'}`,
    attendance ? (venue ? `attendance check within ${fmtMetres(Number(radius))} of the venue` : 'attendance check') : aiEnabled ? 'AI TA replies' : 'replies go to staff',
    pin === 'none' ? null : pin === 'forever' ? 'pinned' : pin === 'deadline' ? 'pinned until the deadline' : `pinned ${PIN_CHOICES.find(([k]) => k === pin)![1].toLowerCase()}`,
    archive === 'never' ? null : archive === 'deadline' ? 'archives the day after the deadline' : `archives ${ARCHIVE_CHOICES.find(([k]) => k === archive)![1].toLowerCase()}`,
  ].filter(Boolean).join(' · ');

  return (
    <AppShell topbar={
      <>
        <Link to="/announcements" className="icon-btn" aria-label="Back to announcements" title="Back"><ArrowLeft size={17} /></Link>
        <div className="min-w-0 flex-1 truncate px-1 text-[13.5px] font-medium">{editing ? 'Edit announcement' : 'New announcement'}</div>
        <span className="hidden text-[12px] text-[var(--muted)] md:inline"><span className="kbd">⌘</span> <span className="kbd">Enter</span> to {editing ? 'save' : 'publish'}</span>
        <button type="button" className="btn btn-primary btn-sm ml-1" disabled={!ready || busy} onClick={submit}>{busy ? <Loader2 size={14} className="spin" /> : editing ? <Save size={14} /> : <Send size={14} />} {editing ? (confirming ? 'Confirm save' : 'Save') : confirming ? 'Confirm publish' : 'Publish'}</button>
      </>
    }>
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid max-w-6xl gap-5 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          {/* The announcement */}
          <div className="min-w-0">
            <div className="card overflow-hidden">
              <div className="px-6 pt-6">
                <div className="flex items-center gap-2 text-[12px] font-medium uppercase tracking-[0.06em] text-[var(--accent)]"><Megaphone size={14} /> Course announcement</div>
                <input ref={titleRef} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={TITLE_MAX} placeholder="Title" aria-label="Title" disabled={busy}
                  className="mt-2 w-full bg-transparent font-[family-name:var(--font-display)] text-[24px] font-semibold leading-tight tracking-tight outline-none placeholder:text-[var(--border-strong)]" />
              </div>
              <div className="mt-3 flex items-center gap-1 border-b border-[var(--border)] px-4">
                <button type="button" className={clsx('btn btn-ghost btn-sm rounded-b-none', !preview && 'border-b-2 border-[var(--accent)] text-[var(--text)]')} onClick={() => setPreview(false)} aria-pressed={!preview}><Pencil size={13} /> Write</button>
                <button type="button" className={clsx('btn btn-ghost btn-sm rounded-b-none', preview && 'border-b-2 border-[var(--accent)] text-[var(--text)]')} onClick={() => setPreview(true)} aria-pressed={preview}><Eye size={13} /> Preview</button>
                <span className="flex-1" />
                <span className="text-[12px] text-[var(--muted)]">Markdown · LaTeX maths</span>
              </div>
              {preview ? (
                <div className="min-h-[280px] px-6 py-5">
                  {content.trim() ? <Markdown text={content} className="text-[15px]" /> : <p className="text-[14px] text-[var(--muted)]">Nothing to preview yet.</p>}
                </div>
              ) : (
                <textarea value={content} onChange={(e) => setContent(e.target.value)} disabled={busy} aria-label="Announcement" placeholder={'What do students need to know?\n\nMarkdown works: **bold**, lists, links, code and $\\LaTeX$.'}
                  rows={Math.min(30, Math.max(12, content.split('\n').length + 3))} className="w-full resize-y bg-transparent px-6 py-5 text-[15px] leading-relaxed outline-none placeholder:text-[var(--muted)]" />
              )}
              <div className="border-t border-[var(--border)] px-5 py-3.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy || kept.length + files.length >= FILES_MAX} onClick={() => picker.current?.click()}><Paperclip size={13} /> Attach files</button>
                  <span className="text-[12px] text-[var(--muted)]">Up to {FILES_MAX} files, 20 MB each. Recipients download them from the chat; the AI TA can read them.</span>
                  <input ref={picker} type="file" multiple hidden onChange={(e) => { setFiles((f) => [...f, ...(e.target.files ? [...e.target.files] : [])].slice(0, FILES_MAX + 1)); e.target.value = ''; }} />
                </div>
                {kept.length + files.length > 0 && (
                  <ul className="mt-2.5 flex flex-wrap gap-1.5">
                    {kept.map((f) => (
                      <li key={f.id} className="chip">
                        <Paperclip size={12} /> <a href={f.url} download={f.name} className="truncate hover:text-[var(--accent)]">{f.name}</a> <span className="text-[var(--muted)]">{fmtSize(f.size)}</span>
                        <button type="button" className="-mr-1 ml-0.5 rounded-full p-0.5 hover:bg-[var(--active)]" aria-label={`Remove ${f.name}`} disabled={busy} onClick={() => setKept((all) => all.filter((x) => x.id !== f.id))}><X size={12} /></button>
                      </li>
                    ))}
                    {files.map((f, i) => (
                      <li key={`${f.name}-${i}`} className={clsx('chip', f.size > FILE_MAX && 'border-[var(--danger)] text-[var(--danger)]')}>
                        <Paperclip size={12} /> <span className="truncate">{f.name}</span> <span className="text-[var(--muted)]">{fmtSize(f.size)}</span>
                        <button type="button" className="-mr-1 ml-0.5 rounded-full p-0.5 hover:bg-[var(--active)]" aria-label={`Remove ${f.name}`} disabled={busy} onClick={() => setFiles((all) => all.filter((_, j) => j !== i))}><X size={12} /></button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
            {problems.map((p) => <p key={p} className="mt-3 text-[13px] text-[var(--danger)]">{p}</p>)}
            {error && <p className="mt-3 rounded-lg bg-[var(--danger-soft)] px-3 py-2 text-[13px] text-[var(--danger)]">{error}</p>}
            {progress !== null && (
              <div className="mt-4">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--hover)]"><div className="h-full rounded-full bg-[var(--accent)] transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} /></div>
                <div className="mt-1 text-[12px] text-[var(--muted)]">{progress >= 1 ? 'Sent. Delivering to every recipient…' : `Uploading… ${Math.round(progress * 100)}%`}</div>
              </div>
            )}
          </div>

          {/* Delivery settings */}
          <aside className="min-w-0 lg:sticky lg:top-0 lg:self-start">
            <div className="card overflow-hidden">
              {editing ? (
                <Panel title="Delivery" hint="as published">
                  <p className="text-[13px] leading-relaxed text-[var(--text-2)]">
                    {original ? <>To {original.audienceLabel}{original.stats ? ` (${original.stats.recipients})` : ''} · {attendance ? 'attendance check' : aiEnabled ? 'AI TA replies' : 'replies go to staff'}</> : 'Loading…'}
                  </p>
                  <p className="mt-1 text-[12px] leading-snug text-[var(--muted)]">Who receives it and how replies work can’t change after publishing. Pin and archive from the announcement’s menu.</p>
                  {aiEnabled && (
                    <label className="mt-3 block text-[12.5px] font-medium text-[var(--text-2)]">Instructions for the AI TA <span className="font-normal text-[var(--muted)]">(hidden from students)</span>
                      <textarea value={aiInstructions} onChange={(e) => setAiInstructions(e.target.value)} rows={4} maxLength={ANNOUNCEMENT_LIMITS.instructionChars} disabled={busy} className="input mt-1 text-[13px] leading-relaxed" />
                    </label>
                  )}
                </Panel>
              ) : <>
              <Panel title="Audience" hint={options.isPending ? 'loading…' : undefined}>
                <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Audience">
                  {isAdmin && <Choice value="everyone" current={audienceType} set={setAudienceType}>Everyone{opts ? ` · ${opts.everyone}` : ''}</Choice>}
                  <Choice value="institutes" current={audienceType} set={setAudienceType}>{isAdmin ? 'Institutes' : me.instituteLabel ?? 'My institute'}</Choice>
                  {isAdmin && <Choice value="groups" current={audienceType} set={setAudienceType} disabled={opts?.groups.length === 0}>Groups</Choice>}
                  <Choice value="users" current={audienceType} set={setAudienceType}>People</Choice>
                </div>
                {audienceType === 'institutes' && opts && (
                  <div className="mt-3 -mx-2">
                    {opts.institutes.map((i) => <CheckRow key={i.code} checked={institutes.includes(i.code)} onChange={(on) => setInstitutes((l) => toggle(l, i.code, on))} label={i.label} meta={`${i.count}`} />)}
                  </div>
                )}
                {audienceType === 'groups' && opts && <p className="mb-2 text-[12px] text-[var(--muted)]">Each group receives one shared chat that all its members read and reply in.</p>}
                {audienceType === 'groups' && opts && (
                  <div className="mt-3 -mx-2 max-h-56 overflow-y-auto">
                    {opts.groups.map((g) => <CheckRow key={g.id} checked={groupIds.includes(g.id)} onChange={(on) => setGroupIds((l) => toggle(l, g.id, on))} label={g.name} meta={`${g.count}`} />)}
                  </div>
                )}
                {audienceType === 'users' && opts && (
                  <div className="mt-3">
                    <label className="flex items-center gap-2 rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-[13px] focus-within:border-[var(--accent)]">
                      <Search size={13} className="shrink-0 text-[var(--muted)]" />
                      <input value={peopleQuery} onChange={(e) => setPeopleQuery(e.target.value)} placeholder="Search by name or email" className="w-full bg-transparent outline-none placeholder:text-[var(--muted)]" />
                    </label>
                    <div className="mt-1.5 flex items-center justify-between px-1 text-[12px] text-[var(--muted)]">
                      <span>{emails.length ? `${emails.length} selected` : 'Nobody selected'}</span>
                      {emails.length > 0 && <button type="button" className="hover:text-[var(--text)]" onClick={() => setEmails([])}>Clear</button>}
                    </div>
                    <div className="-mx-2 mt-1 max-h-64 overflow-y-auto">
                      {people.slice(0, 200).map((p) => <CheckRow key={p.userId} checked={emails.includes(p.email)} onChange={(on) => setEmails((l) => toggle(l, p.email, on))} label={`${p.displayName}${p.isStaff ? ' (staff)' : ''}`} meta={p.instituteLabel ?? p.email} />)}
                      {people.length === 0 && <div className="px-2 py-3 text-[13px] text-[var(--muted)]">No one matches.</div>}
                    </div>
                  </div>
                )}
              </Panel>

              <Panel title="Student replies">
                <div className="grid gap-2" role="radiogroup" aria-label="Reply mode">
                  <OptionCard selected={replyMode === 'staff'} onSelect={() => setReplyMode('staff')} icon={<MessageSquareText size={16} />} title="Saved for course staff" description="Acknowledgements and questions reach you; the AI TA stays quiet." />
                  <OptionCard selected={aiEnabled} onSelect={() => setReplyMode('ai')} icon={<Bot size={16} />} title="Answered by the AI TA" description="Each reply gets an AI turn that knows the announcement and your instructions." />
                  <OptionCard selected={attendance} onSelect={() => setReplyMode('attendance')} icon={<MapPin size={16} />} title="Attendance" description="A student must share their location to reply; it is recorded once with their IP address." />
                </div>
                {attendance && (
                  <div className="mt-3 space-y-3">
                    <p className="text-[12.5px] leading-snug text-[var(--muted)]">Students who do not allow location access cannot reply. Replies are saved for course staff, who see each check-in next to it. Staff replies are not checked.</p>
                    <div>
                      <div className="text-[12.5px] font-medium text-[var(--text-2)]">Venue <span className="font-normal text-[var(--muted)]">(optional)</span></div>
                      {venue ? (
                        <div className="mt-1 flex items-center gap-2 rounded-lg border border-[var(--border)] py-1 pl-2.5 pr-1 text-[13px]">
                          <MapPinCheck size={14} className="shrink-0 text-[var(--ok)]" />
                          <span className="min-w-0 flex-1 truncate">{venue.latitude.toFixed(5)}, {venue.longitude.toFixed(5)}{venue.accuracyM !== null && <span className="text-[var(--muted)]"> ±{fmtMetres(venue.accuracyM)}</span>}</span>
                          <button type="button" className="icon-btn h-7 w-7 shrink-0" aria-label="Clear the venue" disabled={busy} onClick={() => setVenue(null)}><X size={14} /></button>
                        </div>
                      ) : (
                        <button type="button" className="btn btn-secondary btn-sm mt-1" disabled={busy || locating.pending} onClick={() => void locateVenue()}>
                          {locating.pending ? <Loader2 size={13} className="spin" /> : <MapPin size={13} />} {locating.pending ? 'Waiting for your browser…' : 'Use my current location'}
                        </button>
                      )}
                      <p className={clsx('mt-1 text-[12px] leading-snug', locating.failure ? 'text-[var(--danger)]' : 'text-[var(--muted)]')}>
                        {locating.failure ? LOCATION_MESSAGES[locating.failure] : venue ? 'Each check-in shows how far from this point it was. Students never see it.' : 'Set it from the room the class meets in, and each check-in shows how far away it was.'}
                      </p>
                    </div>
                    {venue && (
                      <div>
                        <div className="text-[12.5px] font-medium text-[var(--text-2)]">Counts as at the venue within</div>
                        <div className="mt-1 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Venue radius">
                          {RADIUS_CHOICES.map((r) => <Choice key={r} value={r} current={radius} set={setRadius} disabled={busy}>{fmtMetres(Number(r))}</Choice>)}
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {aiEnabled && (
                  <label className="mt-3 block text-[12.5px] font-medium text-[var(--text-2)]">Instructions for the AI TA <span className="font-normal text-[var(--muted)]">(hidden from students)</span>
                    <textarea value={aiInstructions} onChange={(e) => setAiInstructions(e.target.value)} rows={4} maxLength={ANNOUNCEMENT_LIMITS.instructionChars} disabled={busy} placeholder="e.g. Confirm each attendance reply and remind students the quiz is on Friday." className="input mt-1 text-[13px] leading-relaxed" />
                  </label>
                )}
              </Panel>
              </>}

              <Panel title="Deadline" hint="optional">
                <div className="flex items-center gap-2">
                  <input type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} disabled={busy} aria-label="Deadline" className="input" />
                  {deadline && <button type="button" className="icon-btn shrink-0" aria-label="Clear deadline" onClick={() => setDeadline('')}><X size={15} /></button>}
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {([['In 3 days', 3], ['In 1 week', 7], ['In 2 weeks', 14]] as const).map(([label, days]) => (
                    <button key={label} type="button" className="chip" onClick={() => setDeadline(endOfDayIn(days))}>{label}</button>
                  ))}
                </div>
              </Panel>

              {!editing && <>
              <Panel title="Pin to the top" hint="of every recipient's chat list">
                <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Pin">
                  {PIN_CHOICES.map(([k, label]) => <Choice key={k} value={k} current={pin} set={setPin} disabled={k === 'deadline' && !deadline}>{label}</Choice>)}
                </div>
              </Panel>

              <Panel title="Auto-archive" hint="moves it to Archived for everyone">
                <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Auto-archive">
                  {ARCHIVE_CHOICES.map(([k, label]) => <Choice key={k} value={k} current={archive} set={setArchive} disabled={k === 'deadline' && !deadline}>{label}</Choice>)}
                </div>
              </Panel>
              </>}

              <div className={clsx('px-5 py-4 transition-colors', confirming ? 'bg-[var(--accent-soft)]' : 'bg-[var(--tool-bg)]')}>
                {editing ? (
                  confirming ? (
                    <div className="fade-up">
                      <p className="text-[13.5px] font-medium">Update it for {original?.stats?.recipients ?? 'every'} recipient{original?.stats?.recipients === 1 ? '' : 's'}?</p>
                      <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">Their chats show the new text and files right away, marked as edited. Replies already sent are kept. Removed files can no longer be downloaded.</p>
                      <div className="mt-3 flex gap-2">
                        <button type="button" className="btn btn-secondary flex-1" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
                        <button type="button" className="btn btn-primary flex-1" disabled={busy} onClick={submit}>{busy ? <Loader2 size={15} className="spin" /> : <Save size={15} />} {busy ? 'Saving…' : 'Yes, save'}</button>
                      </div>
                    </div>
                  ) : <button type="button" className="btn btn-primary w-full" disabled={!ready || busy} onClick={submit}><Save size={15} /> Save changes</button>
                ) : <>
                <div className="text-[13px] leading-relaxed text-[var(--text-2)]">{summary}</div>
                {confirming ? (
                  <div className="fade-up mt-3">
                    <p className="text-[13.5px] font-medium">Publish to {recipientCount} recipient{recipientCount === 1 ? '' : 's'} now?</p>
                    <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">Each of them gets it as a chat. You can edit the text, deadline and files later, but not the audience or reply mode.{attendance && ' Students will have to share their location to reply.'}</p>
                    <div className="mt-3 flex gap-2">
                      <button type="button" className="btn btn-secondary flex-1" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
                      <button type="button" className="btn btn-primary flex-1" disabled={busy} onClick={submit}>{busy ? <Loader2 size={15} className="spin" /> : <Send size={15} />} {busy ? 'Publishing…' : 'Yes, publish'}</button>
                    </div>
                  </div>
                ) : (
                  <button type="button" className="btn btn-primary mt-3 w-full" disabled={!ready || busy} onClick={submit}><Send size={15} /> Publish announcement</button>
                )}
                {recipientCount === 0 && <p className="mt-2 text-[12.5px] text-[var(--danger)]">Nobody would receive this.</p>}
                </>}
              </div>
            </div>
          </aside>
        </div>
      </div>
    </AppShell>
  );
}
