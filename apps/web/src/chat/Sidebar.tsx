import { Fragment, useCallback, useMemo, useState, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Archive, ArchiveRestore, Award, BarChart3, BookOpen, ChevronDown, ChevronRight, ClipboardList, Copy, GraduationCap, LifeBuoy, Library, Loader2, LogOut, LogOut as Leave, Megaphone, MessagesSquare, MoreHorizontal, PanelLeftClose, Pencil, Pin, PinOff, Plus, Search, Settings, Split, SunMoon, Trash2, Users, UsersRound } from 'lucide-react';
import { api, ApiError } from '../api/client.ts';
import type { Group } from '@coursedock/contracts';
import { useChat } from './context.tsx';
import { Menu, type MenuItem } from '../ui/Menu.tsx';
import { Avatar } from '../ui/Avatar.tsx';
import { BrandMark, BrandWordmark } from '../ui/BrandMark.tsx';
import { useTheme } from '../ui/theme.ts';
import { fmtShortDate, parseTime } from '../announcements/format.ts';
import type { ThreadAssignment, ThreadExam, ThreadSummary } from '@coursedock/contracts';
import { assignmentBadge } from '../assignments/status.ts';
import { familyTree, type Family } from './family.ts';

function groupLabel(iso: string): string {
  const d = parseTime(iso);
  const now = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(now) - start(d)) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return 'Previous 7 days';
  if (days < 30) return 'Previous 30 days';
  return 'Older';
}

/** A section's fold state survives reloads per browser under `d8-fold:<id>`; nothing is stored server-side. */
function useFold(id: string, defaultOpen: boolean): [boolean, () => void] {
  const key = `d8-fold:${id}`;
  const [open, setOpen] = useState<boolean>(() => {
    try { const v = localStorage.getItem(key); if (v === 'open') return true; if (v === 'closed') return false; } catch { /* private mode */ }
    return defaultOpen;
  });
  const toggle = useCallback(() => setOpen((o) => { const next = !o; try { localStorage.setItem(key, next ? 'open' : 'closed'); } catch { /* ignore */ } return next; }), [key]);
  return [open, toggle];
}

/**
 * One foldable block of the chat list: Assignments, Announcements, Chats and Archived today, and
 * whatever the list grows next. The header is a button with a chevron (right when folded, down
 * when open), the count shows while folded so a student knows what is hidden, and `forceOpen`
 * keeps every match visible while a search is typed without touching the saved state.
 */
export function SidebarSection({ id, label, icon, count, defaultOpen = true, forceOpen = false, actions, children }: { id: string; label: string; icon?: ReactNode; count: number; defaultOpen?: boolean; forceOpen?: boolean; /** Controls beside the header (a group's new-chat button and menu). */ actions?: ReactNode; children: ReactNode }) {
  const [open, toggle] = useFold(id, defaultOpen);
  const expanded = open || forceOpen;
  return (
    <section className="mb-2">
      <div className="group/section flex items-center gap-0.5">
        <button type="button" onClick={toggle} aria-expanded={expanded} aria-controls={`sidebar-section-${id}`} aria-label={expanded || count === 0 ? label : `${label}, ${count} hidden`}
          className="menu-label flex min-w-0 flex-1 items-center gap-1 rounded-md text-left transition-colors hover:text-[var(--text)]">
          {icon}
          <span className="truncate">{label}</span>
          <ChevronRight size={12} className={clsx('shrink-0 transition-transform duration-150', expanded && 'rotate-90')} aria-hidden />
          {!expanded && count > 0 && <span className="ml-auto tabular-nums normal-case tracking-normal">{count}</span>}
        </button>
        {actions}
      </div>
      {expanded && <div id={`sidebar-section-${id}`}>{children}</div>}
    </section>
  );
}

/**
 * One project group's block: its shared chats, a button to start another, and
 * a menu to leave the group or (its creator and admins) delete it with its chats.
 */
function GroupSection({ group, families, searching, family, onNavigate }: { group: Group; families: Family[]; searching: boolean; family: (f: Family) => ReactNode; onNavigate?: () => void }) {
  const store = useChat();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { me } = store.me;
  const [busy, setBusy] = useState(false);
  const size = families.reduce((n, f) => n + 1 + f.branches.length, 0);
  const inGroup = (id: number | null) => id !== null && store.threads.some((t) => t.id === id && t.group?.id === group.id);
  const newChat = async () => {
    setBusy(true);
    try {
      const t = await store.createThread({ visibility: 'group', groupId: group.id });
      navigate(`/chat/${t.id}`);
      onNavigate?.();
    } catch (e) {
      store.notify(e instanceof ApiError ? e.message : 'Could not start a chat in this group.', 'error');
    } finally {
      setBusy(false);
    }
  };
  const leave = async () => {
    const note = group.mine ? '\n\nIf other members remain, one of them becomes the group’s creator.' : '';
    if (!confirm(`Leave the group "${group.name}"?\n\nYou will immediately lose access to its shared chats.${note}`)) return;
    try {
      await api.leaveGroup(group.id);
      if (inGroup(store.currentId)) navigate('/');
      await Promise.all([store.refreshThreads(), qc.invalidateQueries({ queryKey: ['groups'] })]);
      store.notify(`Left group “${group.name}”.`, 'success');
    } catch (e) {
      store.notify(e instanceof ApiError ? e.message : 'Could not leave the group.', 'error');
    }
  };
  const remove = async () => {
    if (!confirm(`Delete the group "${group.name}"?\n\nIts shared chats are deleted for all members.`)) return;
    try {
      await api.deleteGroup(group.id);
      if (inGroup(store.currentId)) navigate('/');
      await Promise.all([store.refreshThreads(), qc.invalidateQueries({ queryKey: ['groups'] })]);
      store.notify(`Deleted group “${group.name}”.`, 'success');
    } catch (e) {
      store.notify(e instanceof ApiError ? e.message : 'Could not delete the group.', 'error');
    }
  };
  const items: MenuItem[] = [
    { heading: `${group.members.length} member${group.members.length === 1 ? '' : 's'}` },
    { label: 'Classmates and invitations', icon: <Users size={14} />, onSelect: () => { navigate('/classmates'); onNavigate?.(); } },
    { label: 'Leave group', icon: <Leave size={14} />, onSelect: () => void leave() },
    ...(group.mine || me.role === 'admin' ? ['divider' as const, { label: 'Delete group and its chats', icon: <Trash2 size={14} />, danger: true, onSelect: () => void remove() } as MenuItem] : []),
  ];
  return (
    <SidebarSection id={`group-${group.id}`} label={group.name} icon={<UsersRound size={12} />} count={size} forceOpen={searching}
      actions={<>
        <button type="button" className="icon-btn h-6 w-6 opacity-0 transition-opacity focus:opacity-100 group-hover/section:opacity-100" onClick={() => void newChat()} disabled={busy} title={`New shared chat in ${group.name}`} aria-label={`New shared chat in ${group.name}`}><Plus size={13} /></button>
        <Menu align="right" className="opacity-0 transition-opacity focus-within:opacity-100 group-hover/section:opacity-100" trigger={() => <button type="button" className="icon-btn h-6 w-6" aria-label={`Options for group ${group.name}`}><MoreHorizontal size={13} /></button>} items={items} />
      </>}>
      {families.length === 0 && <div className="px-2.5 py-1.5 text-[12px] text-[var(--muted)]">No shared chats yet. Start one with +.</div>}
      {families.map(family)}
    </SidebarSection>
  );
}

/** One row. `nested` draws a branch under its root; `branches` is how many a root would take with it when deleted; `groups` are the viewer's project groups, offered as copy targets on a private chat. */
function ThreadItem({ t, active, running, onNavigate, nested = false, branches = 0, groups = [] }: { t: ThreadSummary; active: boolean; running: boolean; onNavigate?: () => void; nested?: boolean; branches?: number; groups?: Group[] }) {
  const store = useChat();
  const { me } = store.me;
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(t.title);
  const commit = async () => { setEditing(false); const v = draft.trim(); if (v && v !== t.title) await store.rename(t.id, v); };
  const ann = t.announcement;
  const due = ann?.deadline && !t.archived ? parseTime(ann.deadline) : null;
  const overdue = due !== null && due.getTime() < Date.now();
  // Students keep announcements in their list (v1's rule); staff decide when one archives. Admins keep full control of their own copy.
  const locked = Boolean(ann) && me.role !== 'admin';
  const plural = (n: number) => `${n} branch${n === 1 ? '' : 'es'}`;
  const deleteLabel = branches > 0 ? `Delete with ${plural(branches)}` : t.branch ? 'Delete branch' : 'Delete';
  const deletePrompt = branches > 0 ? `Delete "${t.title}", its ${plural(branches)} and their shared workspace files?`
    : t.branch ? `Delete the branch "${t.title}"? The chat it came from and the shared workspace files stay.`
      : t.group ? `Delete "${t.title}" for every member of ${t.group.name}?` : `Delete "${t.title}" and its workspace files?`;
  const copyTo = async (g: Group) => {
    const created = await store.copyToGroup(t.id, g.id);
    if (created) { store.notify(`Copied to ${g.name}.`, 'success'); navigate(`/chat/${created.id}`); onNavigate?.(); }
  };
  // Deleting a root also closes any of its branches that is open in this tab.
  const affectsOpen = active || (store.currentId !== null && store.threads.some((x) => x.id === store.currentId && x.branch?.rootId === t.id));
  const items: MenuItem[] = [
    ...(!ann && !t.exam ? [{ label: 'Rename', icon: <Pencil size={14} />, onSelect: () => { setDraft(t.title); setEditing(true); } }] : []),
    { label: t.pinned && !ann?.pinnedByStaff ? 'Unpin' : 'Pin', icon: t.pinned && !ann?.pinnedByStaff ? <PinOff size={14} /> : <Pin size={14} />, disabled: Boolean(ann?.pinnedByStaff), onSelect: () => void store.pin(t.id, !(t.pinned && !ann?.pinnedByStaff)) },
    // An auto-archived assignment chat comes back on its own when an extension reopens it; nothing to toggle.
    ...(!locked && !t.assignment?.autoArchived ? [
      { label: t.archived ? 'Unarchive' : 'Archive', icon: t.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />, onSelect: () => void store.archive(t.id, !t.archived) } as MenuItem,
    ] : []),
    // v1's "Copy to <group>": a shared copy of a private chat, for each group the viewer is in.
    ...(t.permissions.copyToGroup && groups.length > 0 ? [
      'divider' as const,
      ...groups.map((g) => ({ label: `Copy to ${g.name}`, icon: <Copy size={14} />, disabled: running, onSelect: () => void copyTo(g) }) as MenuItem),
    ] : []),
    // Submissions reference the assignment chat, so it stays; a group chat is deleted by admins only (its creator deletes the group).
    ...(!locked && !t.assignment && !t.exam && t.permissions.delete ? [
      'divider' as const,
      { label: deleteLabel, icon: <Trash2 size={14} />, danger: true, disabled: running, onSelect: () => { if (confirm(deletePrompt)) { void store.remove(t.id).then((ok) => { if (ok && affectsOpen) navigate('/'); }); } } } as MenuItem,
    ] : []),
  ];
  return (
    <div className={clsx('group relative flex items-center rounded-lg pr-1 text-[13.5px] transition-colors', active ? 'bg-[var(--active)]' : 'hover:bg-[var(--hover)]')}>
      {editing ? (
        <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') void commit(); if (e.key === 'Escape') { setDraft(t.title); setEditing(false); } }}
          className="m-0.5 w-full rounded-md border border-[var(--accent)] bg-[var(--surface)] px-2 py-1 text-[13.5px] outline-none" />
      ) : (
        <Link to={`/chat/${t.id}`} onClick={onNavigate} className={clsx('flex min-w-0 flex-1 items-center gap-2 py-[7px] text-[var(--text)]', nested ? 'pl-7 pr-2.5' : 'px-2.5')}
          title={ann?.deadline ? `${t.title} — due ${fmtShortDate(ann.deadline)}` : t.branch ? `${t.title} — branch of “${t.branch.rootTitle}”, sharing its workspace` : branches > 0 ? `${t.title} — ${plural(branches)} share its workspace` : t.title}>
          {t.branch && <Split size={12} className="shrink-0 text-[var(--muted)]" aria-label="Branch" />}
          {ann && <Megaphone size={13} className={clsx('shrink-0', ann.pinnedByStaff ? 'text-[var(--accent)]' : 'text-[var(--muted)]')} />}
          {t.pinned && !ann?.pinnedByStaff && <Pin size={12} className="shrink-0 text-[var(--muted)]" />}
          <span className="min-w-0 flex-1 truncate">{t.title}</span>
          {due && <span className={clsx('shrink-0 text-[11px]', overdue ? 'text-[var(--danger)]' : 'text-[var(--muted)]')}>{fmtShortDate(ann!.deadline!)}</span>}
          {t.assignment && !running && <AssignmentDot a={t.assignment} />}
          {t.exam && !running && <ExamDot e={t.exam} />}
          {running && <Loader2 size={13} className="spin shrink-0 text-[var(--accent)]" />}
        </Link>
      )}
      {!editing && (
        <Menu align="right" className={clsx('shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100', active && 'opacity-100')}
          trigger={() => <button type="button" className="icon-btn h-7 w-7" aria-label="Chat options"><MoreHorizontal size={15} /></button>}
          items={items} />
      )}
    </div>
  );
}

/** The sidebar's one-glance standing of an assignment chat: due soon, submitted, late, closed. */
function AssignmentDot({ a }: { a: ThreadAssignment }) {
  const b = assignmentBadge(a);
  return <span className={clsx('badge shrink-0', b.className)} title={b.title}>{b.short}</span>;
}

/** The sidebar's one-glance standing of an exam chat: when it opens, how far the student is, or that it is over. */
function ExamDot({ e }: { e: ThreadExam }) {
  const b = e.phase === 'closed' ? { text: 'Closed', className: 'badge-muted', title: 'The exam is closed' }
    : e.phase === 'scheduled' ? { text: fmtShortDate(e.opensAt), className: 'badge-muted', title: 'The exam has not opened yet' }
      : e.started ? { text: `${e.answered}/${e.total}`, className: 'badge-ok', title: 'Questions answered' } : { text: 'Open', className: 'badge-danger', title: 'The exam is open: start when you are ready' };
  return <span className={clsx('badge shrink-0 tabular-nums', b.className)} title={b.title}>{b.text}</span>;
}

export function Sidebar({ onCollapse, onNavigate }: { onCollapse?: () => void; onNavigate?: () => void }) {
  const store = useChat();
  const { me } = store.me;
  const navigate = useNavigate();
  const { theme, setTheme } = useTheme();
  const [query, setQuery] = useState('');
  // The viewer's project groups: one sidebar section each, and the copy targets of a private chat's menu.
  const myGroups = useQuery({ queryKey: ['groups'], queryFn: api.groups, staleTime: 60_000 });
  const projectGroups = myGroups.data?.groups ?? [];

  // Assignments sit above everything, soonest deadline first, then announcements, then the private chats, then one section per
  // project group with its shared chats; archived ones of any kind drop to the bottom. Branches nest under their root wherever
  // the root sits, and a family is placed by its latest activity.
  const searching = query.trim().length > 0;
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = store.threads.filter((t) => !q || t.title.toLowerCase().includes(q));
    const visible = familyTree(matches.filter((t) => !t.archived));
    const byLatest = (x: Family, y: Family) => y.latest.localeCompare(x.latest) || y.root.id - x.root.id;
    const all = visible.filter((f) => !f.root.group);
    // An exam the student can still sit comes first of all; a closed one stays visible below it until they archive the chat.
    const exams = all.filter((f) => f.root.exam).sort((x, y) => x.root.exam!.opensAt.localeCompare(y.root.exam!.opensAt) || x.root.id - y.root.id);
    const own = all.filter((f) => !f.root.exam);
    const assignments = own.filter((f) => f.root.assignment).sort((x, y) => x.root.assignment!.effectiveDueAt.localeCompare(y.root.assignment!.effectiveDueAt) || x.root.id - y.root.id);
    const announcements = own.filter((f) => f.root.announcement && !f.root.assignment);
    const chats = own.filter((f) => !f.root.announcement && !f.root.assignment);
    const pinned = chats.filter((f) => f.root.pinned);
    const rest = chats.filter((f) => !f.root.pinned).sort(byLatest);
    const byLabel = new Map<string, Family[]>();
    for (const f of rest) { const l = groupLabel(f.latest); if (!byLabel.has(l)) byLabel.set(l, []); byLabel.get(l)!.push(f); }
    const order = ['Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', 'Older'];
    // A group's chats, pinned first then latest; a chat of a group the viewer just left is gone from the list already.
    const shared = new Map<number, Family[]>();
    for (const f of visible.filter((f) => f.root.group)) { const id = f.root.group!.id; if (!shared.has(id)) shared.set(id, []); shared.get(id)!.push(f); }
    for (const list of shared.values()) list.sort((x, y) => Number(y.root.pinned) - Number(x.root.pinned) || byLatest(x, y));
    const archived = familyTree(matches.filter((t) => t.archived));
    const size = (fs: Family[]) => fs.reduce((n, f) => n + 1 + f.branches.length, 0);
    return { exams, assignments, announcements, chats, pinned, sections: order.filter((l) => byLabel.has(l)).map((l) => [l, byLabel.get(l)!] as const), shared, archived, total: matches.length, size };
  }, [store.threads, query]);

  const newChat = async () => { const id = (await store.createThread()).id; navigate(`/chat/${id}`); onNavigate?.(); };
  // The TA queue needs an institute to post into; admins read every queue.
  const pages = [
    { to: '/announcements', label: 'Announcements', icon: <Megaphone size={15} /> },
    { to: '/course', label: 'Course info', icon: <BookOpen size={15} /> },
    { to: '/library', label: 'Library', icon: <Library size={15} /> },
    { to: '/grades', label: 'Grades', icon: <Award size={15} /> },
    { to: '/classmates', label: 'Classmates', icon: <Users size={15} /> },
    { to: '/posts', label: 'Public posts', icon: <MessagesSquare size={15} /> },
    ...(me.institute || me.role === 'admin' ? [{ to: '/ask-ta', label: 'Ask a human TA', icon: <LifeBuoy size={15} /> }] : []),
    ...(me.role !== 'student' ? [{ to: '/staff/assignments', label: 'Assignments', icon: <ClipboardList size={15} /> }] : []),
    ...(me.role !== 'student' ? [{ to: '/staff/exams', label: 'Exams', icon: <GraduationCap size={15} /> }] : []),
    ...(me.role === 'admin' ? [{ to: '/staff/groups', label: 'Project groups', icon: <UsersRound size={15} /> }] : []),
  ];
  const item = (t: ThreadSummary, nested = false, branches = 0) => <ThreadItem key={t.id} t={t} active={t.id === store.currentId} running={Boolean(store.running[t.id])} onNavigate={onNavigate} nested={nested} branches={branches} groups={projectGroups} />;
  const family = (f: Family) => <Fragment key={f.root.id}>{item(f.root, false, f.branches.length)}{f.branches.map((b) => item(b, true))}</Fragment>;

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 items-center gap-2 px-3">
        <BrandMark size={22} />
        <BrandWordmark className="text-[15px]" />
        <span className="flex-1" />
        {onCollapse && <button type="button" className="icon-btn" onClick={onCollapse} aria-label="Hide sidebar" title="Hide sidebar (⌘B)"><PanelLeftClose size={17} /></button>}
      </div>
      <div className="px-3 pb-2">
        <button type="button" onClick={() => void newChat()} className="btn btn-primary w-full justify-start"><Plus size={16} /> New chat</button>
        <label className="mt-2 flex items-center gap-2 rounded-lg border border-transparent bg-[var(--hover)] px-2.5 py-1.5 text-[13px] focus-within:border-[var(--border-strong)]">
          <Search size={14} className="shrink-0 text-[var(--muted)]" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search chats" className="w-full bg-transparent outline-none placeholder:text-[var(--muted)]" />
        </label>
      </div>
      <nav className="px-2 pb-1" aria-label="Course">
        {pages.map((entry) => (
          <NavLink key={entry.to} to={entry.to} onClick={onNavigate}
            className={({ isActive }) => clsx('flex items-center gap-2.5 rounded-lg px-2.5 py-[6px] text-[13.5px] text-[var(--text)] transition-colors', isActive ? 'bg-[var(--active)]' : 'hover:bg-[var(--hover)]')}>
            <span className="text-[var(--muted)]">{entry.icon}</span>{entry.label}
          </NavLink>
        ))}
      </nav>
      <nav className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {!store.threadsLoaded && <div className="px-2.5 py-2 text-xs text-[var(--muted)]">Loading…</div>}
        {store.threadsLoaded && store.threads.length === 0 && projectGroups.length === 0 && <div className="px-2.5 py-6 text-center text-xs text-[var(--muted)]">No chats yet. Start one above.</div>}
        {store.threadsLoaded && store.threads.length > 0 && searching && groups.total === 0 && <div className="px-2.5 py-6 text-center text-xs text-[var(--muted)]">No chats match.</div>}
        {groups.exams.length > 0 && (
          <SidebarSection id="exams" label="Exams" icon={<GraduationCap size={12} />} count={groups.size(groups.exams)} forceOpen={searching}>
            {groups.exams.map(family)}
          </SidebarSection>
        )}
        {groups.assignments.length > 0 && (
          <SidebarSection id="assignments" label="Assignments" icon={<ClipboardList size={12} />} count={groups.size(groups.assignments)} forceOpen={searching}>
            {groups.assignments.map(family)}
          </SidebarSection>
        )}
        {groups.announcements.length > 0 && (
          <SidebarSection id="announcements" label="Announcements" count={groups.size(groups.announcements)} forceOpen={searching}>
            {groups.announcements.map(family)}
          </SidebarSection>
        )}
        {groups.chats.length > 0 && (
          <SidebarSection id="chats" label="Chats" count={groups.size(groups.chats)} forceOpen={searching}>
            {groups.pinned.length > 0 && (
              <div className="mb-2">
                <div className="menu-label">Pinned</div>
                {groups.pinned.map(family)}
              </div>
            )}
            {groups.sections.map(([label, items]) => (
              <div key={label} className="mb-2">
                <div className="menu-label">{label}</div>
                {items.map(family)}
              </div>
            ))}
          </SidebarSection>
        )}
        {projectGroups.map((g) => {
          const families = groups.shared.get(g.id) ?? [];
          // While searching, a group with no matching chat stays out of the way.
          if (searching && families.length === 0) return null;
          return <GroupSection key={g.id} group={g} families={families} searching={searching} family={family} onNavigate={onNavigate} />;
        })}
        {groups.archived.length > 0 && (
          <SidebarSection id="archived" label="Archived" count={groups.size(groups.archived)} defaultOpen={false} forceOpen={searching}>
            {groups.archived.map(family)}
          </SidebarSection>
        )}
      </nav>
      <div className="border-t border-[var(--border)] p-2">
        <Menu align="left" placement="top" className="w-full"
          trigger={(open) => (
            <button type="button" className={clsx('flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--hover)]', open && 'bg-[var(--hover)]')}>
              <Avatar name={me.displayName || me.email} src={me.avatarUrl} size={30} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-medium">{me.displayName}</span>
                <span className="block truncate text-[11.5px] text-[var(--muted)]">{me.instituteLabel ?? 'No institute'} · {me.role === 'admin' ? 'Admin' : me.role === 'institute_ta' ? 'Institute TA' : 'Student'}</span>
              </span>
              <ChevronDown size={14} className="text-[var(--muted)]" />
            </button>
          )}
          items={[
            { heading: me.email },
            { label: 'Settings', icon: <Settings size={14} />, onSelect: () => { navigate('/settings'); onNavigate?.(); } },
            { label: 'AI spending', icon: <BarChart3 size={14} />, onSelect: () => { navigate('/usage'); onNavigate?.(); } },
            'divider',
            { heading: 'Theme' },
            { label: 'System', icon: <SunMoon size={14} />, hint: theme === 'system' ? '✓' : undefined, onSelect: () => setTheme('system') },
            { label: 'Light', hint: theme === 'light' ? '✓' : undefined, onSelect: () => setTheme('light') },
            { label: 'Dark', hint: theme === 'dark' ? '✓' : undefined, onSelect: () => setTheme('dark') },
            'divider',
            { label: 'Sign out', icon: <LogOut size={14} />, onSelect: async () => { await api.logout(); window.location.assign('/login'); } },
          ]} />
      </div>
    </div>
  );
}
