import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { MessageState, ThreadAssistantMessagePart } from '@assistant-ui/react';
import clsx from 'clsx';
import { AlertTriangle, Check, Paperclip, Pencil, Split, Trash2 } from 'lucide-react';
import { isDiscussion, type ThreadSummary, type ToolKind } from '@coursedock/contracts';
import { Markdown, CopyButton } from './Markdown.tsx';
import { Timeline, formatWorked, type TimelineStep } from './Timeline.tsx';
import { useChat } from './context.tsx';
import { branchPointId } from './family.ts';
import type { MessageMeta } from './runtime.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { BrandMark } from '../ui/BrandMark.tsx';
import { timeAgo } from '../ui/time.ts';
import { fmtSize } from '../announcements/format.ts';
import type { MessageAttachment } from '@coursedock/contracts';

type Block = { kind: 'text'; text: string } | { kind: 'timeline'; steps: TimelineStep[] };

/** Consecutive reasoning/tool parts become one activity group; text parts stay text. */
export function toBlocks(parts: readonly ThreadAssistantMessagePart[], running: boolean): Block[] {
  const blocks: Block[] = [];
  parts.forEach((p, idx) => {
    if (p.type === 'text') {
      if (!p.text) return;
      const last = blocks[blocks.length - 1];
      if (last?.kind === 'text') last.text += p.text; else blocks.push({ kind: 'text', text: p.text });
      return;
    }
    let step: TimelineStep | null = null;
    if (p.type === 'reasoning') step = { kind: 'thinking', id: `r${idx}`, text: p.text, running: running && idx === parts.length - 1 };
    else if (p.type === 'tool-call') {
      const args = (p.args ?? {}) as { title?: string; command?: string; path?: string; query?: string; changes?: never[]; args?: unknown };
      const done = p.result !== undefined;
      step = {
        kind: 'tool', id: p.toolCallId, tool: (p.toolName as ToolKind) ?? 'other',
        title: String(args.title ?? args.command ?? args.path ?? args.query ?? p.toolName),
        input: args, output: p.result as never,
        status: !done ? 'running' : p.isError ? 'failed' : 'completed',
      };
    }
    if (!step) return;
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'timeline') last.steps.push(step); else blocks.push({ kind: 'timeline', steps: [step] });
  });
  return blocks;
}

const metaOf = (message: MessageState): MessageMeta => ({
  author: null, endorsed: false, editedAt: null, deleted: false, permissions: null, inherited: false, attachments: [],
  ...((message.metadata?.custom ?? {}) as Partial<MessageMeta>),
});

/**
 * In a branch, the messages copied in at the fork open the transcript. After
 * the last of them a divider says where this chat's own conversation begins.
 */
function BranchPoint({ threadId, messageId }: { threadId: number | null; messageId: number }) {
  const store = useChat();
  const thread = store.thread(threadId);
  const messages = threadId !== null ? store.messagesById[threadId] : undefined;
  if (!thread?.branch || !messages || branchPointId(messages) !== messageId) return null;
  const b = thread.branch;
  const from = b.inheritedFromTitle ? ` from “${b.inheritedFromTitle}”` : '';
  return (
    <div className="mx-auto w-full max-w-3xl px-4 sm:px-6">
      <div className="branch-divider" role="separator" aria-label={`Branched here: ${b.inheritedCount} messages carried over${from}`}>
        <div />
        <span><Split size={13} /> Branched here · {b.inheritedCount} message{b.inheritedCount === 1 ? '' : 's'} carried over{from}</span>
        <div />
      </div>
    </div>
  );
}

/** Hover action on an AI reply: fork the chat here (v1's "Branch in new chat"). */
function BranchButton({ thread, messageId }: { thread: ThreadSummary; messageId: number }) {
  const store = useChat();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    const created = await store.branch(thread.id, messageId).finally(() => setBusy(false));
    if (created) { store.notify('Branched into a new chat.', 'info'); navigate(`/chat/${created.id}`); }
  };
  return (
    <button type="button" className="icon-btn h-7 w-7" disabled={busy} onClick={() => void go()} title="Branch in new chat: continue from this reply in a separate chat that shares this one's files" aria-label="Branch in new chat">
      <Split size={14} />
    </button>
  );
}
const textOf = (message: MessageState) => message.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('\n');

/**
 * A message in a discussion: one card among many, labelled with who wrote it,
 * with the moderation the server allows this viewer (edit and delete inside the
 * author's window, endorse and delete for staff) on hover.
 */
function DiscussionMessage({ message, threadId, role, children }: { message: MessageState; threadId: number; role: 'user' | 'assistant'; children?: ReactNode }) {
  const store = useChat();
  const meta = metaOf(message);
  const text = textOf(message);
  const id = Number(message.id);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const running = message.status?.type === 'running';
  const name = role === 'assistant' ? 'AI TA' : meta.author?.name ?? 'Someone';
  const perms = meta.permissions;
  const actions = id > 0 && !running && !meta.deleted && perms && (perms.edit || perms.delete || perms.endorse);
  const save = async () => {
    setEditing(false);
    const v = draft.trim();
    if (v && v !== text) await store.editMessage(threadId, id, v);
  };
  return (
    <div className="group mx-auto w-full max-w-3xl px-4 py-2 sm:px-6">
      <div className={clsx('rounded-2xl border px-4 py-3', meta.endorsed ? 'border-[var(--ok)]/50 bg-[var(--ok-soft)]/40' : 'border-[var(--border)] bg-[var(--surface)]')}>
        <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px]">
          {role === 'assistant' ? <BrandMark size={22} /> : <Avatar name={name} src={meta.author?.avatarUrl} size={22} />}
          <span className={clsx('font-medium', meta.author?.staff && 'text-[var(--alt)]')}>{name}{meta.author?.me && <span className="font-normal text-[var(--muted)]"> (you)</span>}</span>
          {meta.author?.staff && <span className="badge" style={{ background: 'color-mix(in srgb, var(--alt) 14%, transparent)', color: 'var(--alt)' }}>Course staff</span>}
          <span className="text-[var(--muted)]" title={message.createdAt?.toLocaleString()}>{message.createdAt ? timeAgo(message.createdAt) : ''}</span>
          {meta.editedAt && <span className="text-[var(--muted)]">(edited)</span>}
          {meta.endorsed && <span className="badge badge-ok gap-1"><Check size={11} /> Instructor endorsed</span>}
          <span className="flex-1" />
          {actions && (
            <div className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
              {perms.endorse && <button type="button" className={clsx('icon-btn h-7 w-7', meta.endorsed && 'text-[var(--ok)]')} title={meta.endorsed ? 'Remove endorsement' : 'Endorse (instructor)'} onClick={() => void store.endorseMessage(threadId, id, !meta.endorsed)}><Check size={14} /></button>}
              {perms.edit && <button type="button" className="icon-btn h-7 w-7" title="Edit (within 15 minutes)" onClick={() => { setDraft(text); setEditing(true); }}><Pencil size={14} /></button>}
              {perms.delete && <button type="button" className="icon-btn h-7 w-7" title="Delete message" onClick={() => { if (confirm('Delete this message?')) void store.deleteMessage(threadId, id); }}><Trash2 size={14} /></button>}
            </div>
          )}
        </div>
        {meta.deleted ? (
          <div className="text-[13.5px] italic text-[var(--muted)]">Message deleted</div>
        ) : editing ? (
          <div>
            <textarea autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setEditing(false); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void save(); }} className="input min-h-[90px] resize-y text-[14.5px]" />
            <div className="mt-2 flex justify-end gap-2">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>Cancel</button>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void save()}>Save</button>
            </div>
          </div>
        ) : role === 'user' ? (
          <>
            <Markdown text={text} />
            <AttachmentChips attachments={meta.attachments} align="left" />
          </>
        ) : children}
      </div>
    </div>
  );
}

/** The files sent with a message: download links, or plain chips while the message is still on its way. */
function AttachmentChips({ attachments, align }: { attachments: MessageAttachment[]; align: 'left' | 'right' }) {
  if (!attachments.length) return null;
  return (
    <ul className={clsx('mt-1.5 flex flex-wrap gap-1.5', align === 'right' && 'justify-end')}>
      {attachments.map((f) => (
        <li key={f.id}>
          {f.url ? (
            <a href={f.url} download={f.name} className="chip hover:text-[var(--accent)]" title={`Download ${f.name} (also in the workspace at ${f.path})`}>
              <Paperclip size={12} /> <span className="max-w-[16rem] truncate">{f.name}</span> <span className="text-[var(--muted)]">{fmtSize(f.size)}</span>
            </a>
          ) : (
            <span className="chip cursor-default"><Paperclip size={12} /> <span className="max-w-[16rem] truncate">{f.name}</span> <span className="text-[var(--muted)]">{fmtSize(f.size)}</span></span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function UserMessage({ message }: { message: MessageState }) {
  const store = useChat();
  const thread = store.thread(store.currentId);
  if (thread && isDiscussion(thread.visibility)) return <DiscussionMessage message={message} threadId={thread.id} role="user" />;
  const text = textOf(message);
  const meta = metaOf(message);
  // In a group chat every message carries its sender (v1's rule): your own stay right, groupmates' sit left with their avatar.
  const shared = thread?.visibility === 'group';
  const theirs = shared && meta.author !== null && !meta.author.me;
  const sender = shared ? (meta.author?.me ? store.me.me.displayName : meta.author?.name ?? 'A groupmate') : null;
  return (
    <>
      <div className={clsx('group mx-auto flex w-full max-w-3xl px-4 py-2 sm:px-6', theirs ? 'justify-start' : 'justify-end')}>
        {theirs && <Avatar name={sender ?? '?'} src={meta.author?.avatarUrl} size={26} className="mr-2.5 mt-1 shrink-0" />}
        <div className="relative max-w-[85%]">
          {sender && <div className={clsx('mb-0.5 text-[11.5px] font-medium text-[var(--muted)]', theirs ? 'text-left' : 'text-right')}>{sender}{meta.author?.me && ' (you)'}</div>}
          <div className={clsx('whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-[15px] leading-relaxed', theirs ? 'rounded-bl-md border border-[var(--border)] bg-[var(--surface)]' : 'rounded-br-md bg-[var(--bubble)]')}>{text}</div>
          <div className={clsx('absolute top-1 opacity-0 transition-opacity group-hover:opacity-100', theirs ? '-right-9' : '-left-9')}><CopyButton text={text} /></div>
          <AttachmentChips attachments={meta.attachments} align={theirs ? 'left' : 'right'} />
        </div>
      </div>
      <BranchPoint threadId={store.currentId} messageId={Number(message.id)} />
    </>
  );
}

/** The reply itself: activity timelines, Markdown text, the error state, and the copy and branch controls. */
function AssistantBody({ message, threadId, thread }: { message: MessageState; threadId: number | null; thread?: ThreadSummary | null }) {
  const running = message.status?.type === 'running';
  const id = Number(message.id);
  const blocks = useMemo(() => toBlocks(message.content as readonly ThreadAssistantMessagePart[], running), [message.content, running]);
  const plainText = textOf(message);
  const incomplete = message.status?.type === 'incomplete';
  const errorText = incomplete ? String((message.status as { error?: unknown }).error ?? (message.status as { reason?: string }).reason ?? 'error') : null;
  const durationMs = (message.metadata?.custom as { durationMs?: number } | undefined)?.durationMs;
  const lastTimelineIdx = blocks.reduce((acc, b, i) => (b.kind === 'timeline' ? i : acc), -1);
  const finalTextIdx = blocks.length - 1 >= 0 && blocks[blocks.length - 1]!.kind === 'text' && lastTimelineIdx >= 0 && lastTimelineIdx < blocks.length - 1 ? blocks.length - 1 : -1;
  const worked = formatWorked(durationMs);
  const anyRunningTool = blocks.some((b) => b.kind === 'timeline' && b.steps.some((s) => s.kind === 'tool' && s.status === 'running'));
  const persistBase = threadId !== null && !String(message.id).startsWith('-') ? `d8-act:${threadId}:${message.id}` : null;

  return (
    <>
      {blocks.map((b, i) => {
        if (b.kind === 'timeline') return <Timeline key={i} steps={b.steps} running={running && i === blocks.length - 1} persistKey={persistBase ? `${persistBase}:${i}` : null} />;
        const divider = i === finalTextIdx && !running ? <div className="worked-for-divider"><span>{worked ? `Worked for ${worked}` : 'Worked'}</span><div /></div> : null;
        return <div key={i}>{divider}<Markdown text={b.text} className={running && i === blocks.length - 1 ? 'stream-cursor' : ''} /></div>;
      })}
      {running && (blocks.length === 0 || blocks[blocks.length - 1]!.kind === 'timeline') && !anyRunningTool && !blocks.some((b) => b.kind === 'timeline' && b.steps.some((s) => s.kind === 'thinking' && s.running)) && (
        <div className="activity-group active" aria-live="polite"><span className="activity-summary"><span className="activity-summary-copy loading-shimmer">{blocks.length === 0 ? 'Thinking' : 'Working'}</span></span></div>
      )}
      {incomplete && errorText !== 'cancelled' && (
        <div className="mt-2 flex items-start gap-2 rounded-lg border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-3 py-2 text-[13px] text-[var(--danger)]"><AlertTriangle size={15} className="mt-0.5 shrink-0" /><span>{errorText}</span></div>
      )}
      {incomplete && errorText === 'cancelled' && <div className="mt-1 text-[12.5px] text-[var(--muted)]">Stopped.</div>}
      {!running && (plainText || (thread?.permissions.branch && id > 0)) && (
        <div className="mt-1 flex items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
          {plainText && <CopyButton text={plainText} />}
          {thread?.permissions.branch && id > 0 && <BranchButton thread={thread} messageId={id} />}
        </div>
      )}
    </>
  );
}

export function AssistantMessage({ message, threadId }: { message: MessageState; threadId: number | null }) {
  const store = useChat();
  const thread = store.thread(threadId);
  if (thread && isDiscussion(thread.visibility)) {
    // In a discussion the AI is one participant among many: its reply is a card like everyone else's.
    return <DiscussionMessage message={message} threadId={thread.id} role="assistant"><AssistantBody message={message} threadId={threadId} /></DiscussionMessage>;
  }
  return (
    <>
      <div className="group mx-auto w-full max-w-3xl px-4 py-3 sm:px-6">
        <AssistantBody message={message} threadId={threadId} thread={thread} />
      </div>
      <BranchPoint threadId={threadId} messageId={Number(message.id)} />
    </>
  );
}
