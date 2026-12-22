import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Archive, ArchiveRestore, ArrowRight, Bot, CalendarClock, ChevronDown, ChevronRight, Download, Loader2, MapPin, Megaphone, MoreHorizontal, Paperclip, Pencil, Pin, PinOff, Plus, Search, Trash2 } from 'lucide-react';
import type { Announcement, AnnouncementPatch, AnnouncementReply, AttendanceCheckin } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { useChat } from '../chat/context.tsx';
import { Menu } from '../ui/Menu.tsx';
import { Page } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';
import { fmtMetres } from '../chat/geolocation.ts';
import { VENUE_LABEL, attendanceCsv, deadlineLabel, excerpt, fmtDate, fmtDateTime, fmtSize, mapUrl, scheduleLabels } from './format.ts';

/** Where and from which address a reply to an attendance check came, as staff read it under the person's name. */
function Checkin({ checkin }: { checkin: AttendanceCheckin }) {
  const verdict = checkin.venue ? VENUE_LABEL[checkin.venue] : null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-[var(--text-2)]">
      {verdict
        ? <span className={clsx('badge gap-1', verdict.tone === 'ok' ? 'badge-ok' : verdict.tone === 'warn' ? 'badge-warn' : 'badge-danger')}><MapPin size={11} /> {verdict.text}</span>
        : <span className="badge badge-muted gap-1"><MapPin size={11} /> Checked in</span>}
      {checkin.distanceM !== null && <span>{fmtMetres(checkin.distanceM)} away</span>}
      <a href={mapUrl(checkin)} target="_blank" rel="noreferrer noopener" className="hover:text-[var(--accent)] hover:underline" title="Open this point on OpenStreetMap">
        {checkin.latitude.toFixed(5)}, {checkin.longitude.toFixed(5)}
      </a>
      {checkin.accuracyM !== null && <span className="text-[var(--muted)]" title="How precisely the student’s browser could place them">±{fmtMetres(checkin.accuracyM)}</span>}
      <span className="text-[var(--muted)]">·</span>
      <span>IP {checkin.ip ?? 'unknown'}{checkin.ipCountry ? ` (${checkin.ipCountry})` : ''}</span>
    </div>
  );
}

function downloadAttendance(announcement: Announcement, replies: AnnouncementReply[]) {
  // The byte-order mark makes Excel read the file as UTF-8, so names outside ASCII survive.
  const url = URL.createObjectURL(new Blob(['\ufeff', attendanceCsv(replies)], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `attendance-${announcement.id}-${announcement.title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) || 'announcement'}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function Replies({ announcement }: { announcement: Announcement }) {
  const q = useQuery({ queryKey: ['announcements', announcement.id, 'replies'], queryFn: () => api.announcementReplies(announcement.id) });
  if (q.isPending) return <div className="px-1 py-2 text-[13px] text-[var(--muted)]"><Loader2 size={13} className="spin mr-1 inline" /> Loading replies…</div>;
  if (q.isError) return <div className="px-1 py-2 text-[13px] text-[var(--danger)]">Could not load the replies.</div>;
  const replies = q.data.replies;
  if (!replies.length) return <div className="px-1 py-2 text-[13px] text-[var(--muted)]">No replies yet.</div>;
  const attendance = announcement.attendance;
  return (
    <>
    {attendance && (
      <div className="flex flex-wrap items-center gap-2 px-1 pb-1 pt-2 text-[12.5px] text-[var(--muted)]">
        <span className="min-w-0 flex-1">{attendance.venue ? `Check-ins are measured against the venue; within ${fmtMetres(attendance.radiusM ?? 0)} counts as at the venue.` : 'No venue was set, so check-ins are listed without a verdict.'}</span>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => downloadAttendance(announcement, replies)}><Download size={13} /> Download CSV</button>
      </div>
    )}
    <ul className="divide-y divide-[var(--border)]">
      {replies.map((r) => (
        <li key={r.userId} className="py-3">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[13px]">
            <span className="font-medium">{r.displayName}</span>
            <span className="text-[var(--muted)]">{r.email}{r.instituteLabel ? ` · ${r.instituteLabel}` : ''}</span>
            <span className="flex-1" />
            <span className="text-[12px] text-[var(--muted)]">{fmtDateTime(r.firstReplyAt)}</span>
            {r.late && <span className="badge badge-warn">after the deadline</span>}
          </div>
          {r.checkin ? <Checkin checkin={r.checkin} /> : attendance && <div className="mt-1 text-[12.5px] text-[var(--muted)]">No check-in: course staff reply without one.</div>}
          <div className="mt-1.5 space-y-1.5">
            {r.messages.map((m, i) => <div key={i} className="whitespace-pre-wrap rounded-xl bg-[var(--bubble)] px-3 py-2 text-[13.5px] leading-relaxed">{m.content}</div>)}
          </div>
        </li>
      ))}
    </ul>
    </>
  );
}

function AnnouncementItem({ a, staff }: { a: Announcement; staff: boolean }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const store = useChat();
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['announcements'] }); void store.refreshThreads(); };
  const patch = useMutation({
    mutationFn: (p: AnnouncementPatch) => api.patchAnnouncement(a.id, p),
    onSuccess: refresh,
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not update the announcement.', 'error'),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteAnnouncement(a.id),
    onSuccess: (r) => { notify(r.retainedChats ? `Withdrawn. ${r.retainedChats} chat${r.retainedChats === 1 ? '' : 's'} with replies ${r.retainedChats === 1 ? 'was' : 'were'} kept.` : 'Withdrawn.', 'info'); refresh(); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not withdraw the announcement.', 'error'),
  });
  const due = a.deadline && !a.archivedBy ? deadlineLabel(a.deadline) : null;
  const schedule = scheduleLabels(a);
  const busy = patch.isPending || remove.isPending;
  const stats = a.stats;
  return (
    <article className={clsx('card fade-up relative p-5 has-[[role=menu]]:z-10', a.archivedBy && 'opacity-75')}>
      <div className="flex items-start gap-3.5">
        <span className={clsx('mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-xl', a.pinned ? 'bg-[var(--accent-soft)] text-[var(--accent)]' : 'bg-[var(--hover)] text-[var(--text-2)]')}><Megaphone size={17} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h2 className="text-[16px] font-semibold leading-snug">
              {a.chatId !== null ? <Link to={`/chat/${a.chatId}`} className="text-[var(--text)] hover:text-[var(--accent)]">{a.title}</Link> : a.title}
            </h2>
            {a.pinned && <span className="badge badge-muted gap-1"><Pin size={11} /> Pinned</span>}
            {due && <span className={clsx('badge gap-1', due.tone === 'danger' ? 'badge-danger' : due.tone === 'warn' ? 'badge-warn' : 'badge-ok')}><CalendarClock size={11} /> {due.text}</span>}
            {a.archivedBy && <span className="badge badge-muted gap-1"><Archive size={11} /> Archived</span>}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[12.5px] text-[var(--muted)]">
            <span>{a.author.displayName}</span><span>·</span><span>{fmtDate(a.createdAt)}</span>{a.editedAt && <span title={fmtDateTime(a.editedAt)}>(edited)</span>}<span>·</span><span>to {a.audienceLabel}</span>
            <span>·</span>
            {a.attendance
              ? <span className="inline-flex items-center gap-1"><MapPin size={12} /> Attendance check</span>
              : <span className="inline-flex items-center gap-1"><Bot size={12} /> {a.aiEnabled ? 'AI TA replies' : 'Replies go to staff'}</span>}
            {schedule.map((s) => <span key={s}>· {s}</span>)}
          </div>
          <p className="mt-2 text-[14px] leading-relaxed text-[var(--text-2)]">{excerpt(a.content)}</p>
          {a.attachments.length > 0 && (
            <ul className="mt-2.5 flex flex-wrap gap-1.5">
              {a.attachments.map((f) => (
                <li key={f.id}><a href={f.url} download={f.name} className="chip hover:text-[var(--accent)]"><Paperclip size={12} /> <span className="truncate">{f.name}</span> <span className="text-[var(--muted)]">{fmtSize(f.size)}</span></a></li>
              ))}
            </ul>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3 text-[13px]">
            {staff && stats && (
              <button type="button" className="btn btn-ghost btn-sm -ml-2" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span><span className="font-medium">{stats.replied}</span> of {stats.recipients} replied{a.attendance?.checkedIn !== undefined && <> · <span className="font-medium">{a.attendance.checkedIn}</span> checked in</>}</span>
              </button>
            )}
            <span className="flex-1" />
            {a.chatId !== null && <Link to={`/chat/${a.chatId}`} className="btn btn-secondary btn-sm">Open chat <ArrowRight size={13} /></Link>}
            {a.canManage && (
              <Menu align="right" trigger={() => <button type="button" className="icon-btn h-8 w-8" aria-label="Announcement options" disabled={busy}><MoreHorizontal size={16} /></button>}
                items={[
                  { label: 'Edit', icon: <Pencil size={14} />, onSelect: () => navigate(`/announcements/${a.id}/edit`) },
                  a.pinned
                    ? { label: 'Unpin for everyone', icon: <PinOff size={14} />, onSelect: () => patch.mutate({ pinUntil: null }) }
                    : { label: 'Pin for everyone', icon: <Pin size={14} />, onSelect: () => patch.mutate({ pinUntil: 'forever' }) },
                  a.archivedBy
                    ? { label: 'Unarchive', icon: <ArchiveRestore size={14} />, onSelect: () => patch.mutate({ archived: false }) }
                    : { label: 'Archive for everyone', icon: <Archive size={14} />, onSelect: () => patch.mutate({ archived: true }) },
                  'divider',
                  { label: 'Withdraw', icon: <Trash2 size={14} />, danger: true, onSelect: () => { if (confirm(`Withdraw “${a.title}”? Chats nobody replied in are removed; chats with replies are kept.`)) remove.mutate(); } },
                ]} />
            )}
          </div>
          {open && staff && <div className="mt-1">{<Replies announcement={a} />}</div>}
        </div>
      </div>
    </article>
  );
}

/**
 * Announcements: what course staff published, newest first. Students see the
 * ones delivered to them and open the chat; staff see everything in their
 * scope with reply counts and the pin/archive/withdraw controls.
 */
export function AnnouncementsPage() {
  const { me } = useMe();
  const staff = me.role !== 'student';
  const q = useQuery({ queryKey: ['announcements'], queryFn: api.announcements });
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'active' | 'archived'>('active');
  const items = q.data?.announcements ?? [];
  const counts = useMemo(() => ({ active: items.filter((a) => !a.archivedBy).length, archived: items.filter((a) => a.archivedBy).length }), [items]);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items
      .filter((a) => (filter === 'active' ? !a.archivedBy : Boolean(a.archivedBy)))
      .filter((a) => !needle || [a.title, a.content, a.audienceLabel, a.author.displayName].join(' ').toLowerCase().includes(needle))
      .sort((x, y) => Number(y.pinned) - Number(x.pinned));
  }, [items, filter, query]);

  return (
    <Page title="Announcements" width="max-w-3xl">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <label className="flex min-w-[200px] flex-1 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[13.5px] focus-within:border-[var(--accent)]">
          <Search size={15} className="shrink-0 text-[var(--muted)]" />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search announcements" className="w-full bg-transparent outline-none placeholder:text-[var(--muted)]" />
        </label>
        <div role="group" aria-label="Filter announcements" className="flex gap-1">
          {(['active', 'archived'] as const).map((k) => (
            <button key={k} type="button" className="chip" data-active={filter === k} aria-pressed={filter === k} onClick={() => setFilter(k)}>{k === 'active' ? 'Active' : 'Archived'} <span className="opacity-70">{counts[k]}</span></button>
          ))}
        </div>
        {staff && <Link to="/announcements/new" className="btn btn-primary"><Plus size={15} /> New announcement</Link>}
      </div>
      {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading announcements…</div>}
      {q.isError && <div className="card p-5 text-[13.5px] text-[var(--danger)]">Could not load the announcements.</div>}
      {q.data && visible.length === 0 && (
        <div className="card px-6 py-10 text-center">
          <Megaphone size={26} className="mx-auto text-[var(--border-strong)]" />
          <div className="mt-3 text-[14.5px] font-medium">{items.length ? (filter === 'archived' ? 'Nothing archived' : 'No active announcements') : 'No announcements yet'}</div>
          <div className="mt-1 text-[13px] text-[var(--muted)]">
            {items.length ? 'Nothing here matches.' : staff ? 'Publish one and every recipient gets it as a chat at the top of their list.' : 'Course announcements will appear here and at the top of your chat list.'}
          </div>
          {staff && !items.length && <Link to="/announcements/new" className="btn btn-primary mt-5"><Plus size={15} /> Write the first announcement</Link>}
        </div>
      )}
      <div className="space-y-3">
        {visible.map((a) => <AnnouncementItem key={a.id} a={a} staff={staff} />)}
      </div>
    </Page>
  );
}
