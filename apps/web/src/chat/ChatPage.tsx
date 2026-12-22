import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ChevronDown, ChevronLeft, FolderOpen, Loader2, Lock, LockOpen, MoreHorizontal, Pencil, Pin, PinOff, Split, Trash2, Users } from 'lucide-react';
import clsx from 'clsx';
import { isDiscussion } from '@coursedock/contracts';
import { useChat } from './context.tsx';
import { AppShell } from './AppShell.tsx';
import { Thread } from './Thread.tsx';
import { WorkspacePanel } from './WorkspacePanel.tsx';
import { ChangesPanel, collectChanges } from './ChangesPanel.tsx';
import { QuestionDialog } from './QuestionDialog.tsx';
import { AnnouncementCard } from './AnnouncementCard.tsx';
import { AssignmentCard } from '../assignments/AssignmentCard.tsx';
import { ExamPaper } from '../exams/ExamPaper.tsx';
import { boardPath } from './paths.ts';
import { familyOf } from './family.ts';
import { Menu, type MenuItem } from '../ui/Menu.tsx';

export function ChatPage() {
  const store = useChat();
  const params = useParams();
  const navigate = useNavigate();
  const [filesOpen, setFilesOpen] = useState<boolean>(() => { if (window.innerWidth < 1024) return false; try { return localStorage.getItem('d8-files') !== 'closed'; } catch { return true; } });
  const [tab, setTab] = useState<'files' | 'changes'>('files');
  useEffect(() => { try { localStorage.setItem('d8-files', filesOpen ? 'open' : 'closed'); } catch { /* ignore */ } }, [filesOpen]);

  // The URL is the source of truth for the selected thread.
  const paramId = params.threadId ? Number(params.threadId) : null;
  useEffect(() => {
    if (paramId === null) { store.setCurrentId(null); return; }
    if (!Number.isFinite(paramId)) { navigate('/'); return; }
    store.setCurrentId(paramId);
    if (!store.messagesById[paramId]) void store.loadThread(paramId).catch(() => navigate('/'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramId]);

  const current = store.currentId;
  const thread = store.thread(current);
  const discussion = thread !== null && isDiscussion(thread.visibility);
  const running = current !== null && Boolean(store.running[current]);
  // An exam's own chat shows the exam instead of a conversation: the rules and the problems, each with a session of its
  // own. Nothing runs in a sandbox for it, so there is no workspace panel either.
  const exam = store.examOf(current);
  // A problem's session opened by its address belongs on the exam page, where it has its answer box.
  useEffect(() => {
    if (exam && exam.problem !== null && exam.hubChatId !== current) navigate(`/chat/${exam.hubChatId}`, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [exam?.problem, exam?.hubChatId, current]);
  // The chat's branch family (root first): one shared workspace, switched between from the top bar.
  const family = thread && !discussion ? familyOf(store.threads, thread) : [];
  const onSuggestion = useCallback(async (text: string) => {
    let id = store.currentId;
    if (id === null) { id = (await store.createThread()).id; navigate(`/chat/${id}`); }
    await store.send(id, text);
  }, [store, navigate]);

  // Someone deleted the discussion this tab had open.
  useEffect(() => {
    if (current !== null && store.gone[current]) { store.notify('This post was deleted.', 'info'); navigate(thread && isDiscussion(thread.visibility) ? boardPath(thread.visibility) : '/'); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, store.gone]);

  const moderation: MenuItem[] = thread && discussion ? [
    ...(thread.permissions.rename ? [{ label: 'Rename', icon: <Pencil size={14} />, onSelect: () => { const t = prompt('New title', thread.title); if (t?.trim() && t.trim() !== thread.title) void store.rename(thread.id, t.trim()); } }] : []),
    ...(thread.permissions.moderate ? [
      { label: thread.pinnedGlobal ? 'Unpin for everyone' : 'Pin for everyone', icon: thread.pinnedGlobal ? <PinOff size={14} /> : <Pin size={14} />, onSelect: () => void store.moderate(thread.id, { pinnedGlobal: !thread.pinnedGlobal }) },
      { label: thread.locked ? 'Unlock thread' : 'Lock thread', icon: thread.locked ? <LockOpen size={14} /> : <Lock size={14} />, onSelect: () => void store.moderate(thread.id, { locked: !thread.locked }) },
    ] : []),
    ...(thread.permissions.delete ? [
      'divider' as const,
      { label: 'Delete post', icon: <Trash2 size={14} />, danger: true, disabled: running, onSelect: () => { if (confirm(`Delete "${thread.title}" for everyone?`)) { const back = boardPath(thread.visibility as 'course' | 'institute'); void store.remove(thread.id).then(() => navigate(back)); } } },
    ] : []),
  ] : [];

  return (
    <AppShell
      topbar={
        <>
          {thread && discussion && (
            <button type="button" className="icon-btn" onClick={() => navigate(boardPath(thread.visibility as 'course' | 'institute'))} title={thread.visibility === 'course' ? 'Back to public posts' : 'Back to the TA queue'} aria-label="Back"><ChevronLeft size={18} /></button>
          )}
          <div className="min-w-0 flex-1 truncate px-1 text-[13.5px] font-medium">{thread?.title ?? (current !== null ? 'Chat' : 'New chat')}</div>
          {thread && discussion && (
            <span className="hidden items-center gap-1.5 sm:flex">
              <span className="badge badge-muted">{thread.visibility === 'course' ? 'Public post' : `${thread.instituteLabel ?? thread.institute} TA queue`}</span>
              {thread.pinnedGlobal && <span className="badge badge-muted gap-1" title="Pinned by course staff"><Pin size={11} /> Pinned</span>}
              {thread.locked && <span className="badge badge-warn gap-1" title="Locked by course staff"><Lock size={11} /> Locked</span>}
            </span>
          )}
          {thread?.group && (
            <span className="badge badge-muted hidden gap-1 sm:inline-flex" title={`Shared with every member of ${thread.group.name}`}><Users size={11} /> {thread.group.name}</span>
          )}
          {thread && family.length > 1 && (
            <Menu align="right"
              trigger={(open) => (
                <button type="button" className="chip max-w-[220px]" data-active={open ? 'true' : undefined}
                  title={thread.branch ? `Branch of “${thread.branch.rootTitle}”: both chats work in the same folder` : `${family.length - 1} branch${family.length === 2 ? '' : 'es'} work in this chat's folder`}>
                  <Split size={13} />
                  <span className="truncate">{thread.branch ? `Branch of ${thread.branch.rootTitle}` : `${family.length - 1} branch${family.length === 2 ? '' : 'es'}`}</span>
                  <ChevronDown size={12} className="text-[var(--muted)]" />
                </button>
              )}
              items={[
                { heading: 'Chats sharing this workspace' },
                ...family.map((m) => ({ label: m.title, icon: m.branch ? <Split size={13} /> : undefined, hint: m.id === thread.id ? '✓' : m.branch ? undefined : 'original', onSelect: () => navigate(`/chat/${m.id}`) })),
              ]} />
          )}
          {running && <span className="badge badge-muted gap-1"><Loader2 size={11} className="spin" /> answering</span>}
          {moderation.length > 0 && (
            <Menu align="right" trigger={() => <button type="button" className="icon-btn" aria-label="Post options" title="Post options"><MoreHorizontal size={17} /></button>} items={moderation} />
          )}
          {current !== null && !exam && (
            <button type="button" className={clsx('icon-btn', filesOpen && 'bg-[var(--hover)] text-[var(--text)]')} onClick={() => setFilesOpen((o) => !o)} title="Workspace files" aria-label="Toggle workspace panel"><FolderOpen size={17} /></button>
          )}
        </>
      }
      aside={current !== null && !exam ? (
        <div className="flex h-full flex-col">
          <div className="flex h-12 items-center gap-1 border-b border-[var(--border)] px-2">
            {(['files', 'changes'] as const).map((t) => {
              const count = t === 'changes' ? collectChanges(store.messagesById[current] ?? []).length : 0;
              return (
                <button key={t} type="button" onClick={() => setTab(t)} className={clsx('btn btn-ghost btn-sm', tab === t && 'bg-[var(--hover)] text-[var(--text)]')}>
                  {t === 'files' ? 'Workspace' : 'Changes'}{count > 0 && <span className="badge badge-muted ml-1">{count}</span>}
                </button>
              );
            })}
            <span className="flex-1" />
            <button type="button" className="icon-btn md:hidden" onClick={() => setFilesOpen(false)} aria-label="Close">✕</button>
          </div>
          <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
            {tab === 'files' ? <WorkspacePanel threadId={current} version={store.filesVersion} sharedBy={family.length} note={thread?.group ? 'Your own folder: each member of the group has one.' : undefined} /> : <ChangesPanel messages={store.messagesById[current] ?? []} />}
          </div>
        </div>
      ) : undefined}
      asideOpen={current !== null && !exam && filesOpen}
    >
      {/* The assignment and announcement cards scroll with the messages; only the sidebar, top bar and composer stay put. */}
      {current !== null && exam && exam.problem === null ? <ExamPaper key={exam.id} examId={exam.id} threadId={current} /> : <Thread store={store} onSuggestion={onSuggestion} header={current !== null && thread?.assignment ? <AssignmentCard assignmentId={thread.assignment.id} threadId={current} /> : current !== null && thread?.announcement ? <AnnouncementCard thread={thread} announcement={store.announcements[current] ?? null} /> : undefined} />}
      {store.question && current !== null && <QuestionDialog q={store.question} onAnswer={(a) => store.answer(current, store.question!.requestId, a)} />}
    </AppShell>
  );
}
