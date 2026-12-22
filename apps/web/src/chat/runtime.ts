import { useMemo } from 'react';
import { useExternalStoreRuntime, type AppendMessage, type ThreadMessageLike, type ExternalStoreThreadListAdapter } from '@assistant-ui/react';
import type { Author, MessageAttachment, MessagePermissions } from '@coursedock/contracts';
import { isDiscussion } from '@coursedock/contracts';
import type { ChatStore, UiMessage } from './store.ts';
import { parseServerDate } from '../ui/time.ts';

/** What a message carries beyond its parts: who wrote it and what the viewer may do to it, read back by the message components. */
export type MessageMeta = { author: Author | null; endorsed: boolean; editedAt: string | null; deleted: boolean; permissions: MessagePermissions | null; durationMs?: number; /** Copied in when the chat was branched. */ inherited: boolean; /** Files sent with a user message. */ attachments: MessageAttachment[] };

/** Maps the server's persisted message parts onto assistant-ui message parts. */
export function toThreadMessage(m: UiMessage): ThreadMessageLike {
  const meta: MessageMeta = { author: m.author ?? null, endorsed: m.endorsed ?? false, editedAt: m.editedAt ?? null, deleted: m.deleted ?? false, permissions: m.permissions ?? null, durationMs: m.durationMs ?? undefined, inherited: m.inherited ?? false, attachments: m.attachments ?? [] };
  const createdAt = parseServerDate(m.createdAt);
  if (m.role === 'user') {
    return { id: String(m.id), role: 'user', content: [{ type: 'text', text: m.content }], createdAt, metadata: { custom: meta } };
  }
  const parts = m.parts && m.parts.length
    ? m.parts.map((p) => {
        if (p.type === 'text') return { type: 'text' as const, text: p.text };
        if (p.type === 'reasoning') return { type: 'reasoning' as const, text: p.text };
        return {
          type: 'tool-call' as const,
          toolCallId: p.toolCallId,
          toolName: p.kind,
          args: { title: p.title, ...(p.input as Record<string, unknown>) } as never,
          result: p.status === 'running' ? undefined : (p.output ?? {}),
          isError: p.status === 'failed',
        };
      })
    : [{ type: 'text' as const, text: m.content }];
  const status =
    m.status === 'running' ? { type: 'running' as const }
      : m.status === 'error' ? { type: 'incomplete' as const, reason: 'error' as const, error: m.error ?? 'error' }
        : { type: 'complete' as const, reason: 'stop' as const };
  return { id: String(m.id), role: 'assistant', content: parts, status, createdAt, metadata: { custom: meta } };
}

export function useChatRuntime(store: ChatStore, navigate: (threadId: number | null) => void) {
  const currentId = store.currentId;
  const messages = currentId !== null ? store.messagesById[currentId] ?? [] : [];
  const isRunning = currentId !== null && Boolean(store.running[currentId]);
  const current = store.thread(currentId);
  const repliesOnly = currentId !== null && store.repliesOnly(currentId);
  // An attendance check stays closed until the student has shared their location.
  const awaitingLocation = currentId !== null && store.locationRequired(currentId) && !store.locations[currentId]?.known;
  // A discussion takes human posts whether or not the viewer has AI access; only a lock closes it. An announcement without AI takes replies for staff.
  const isDisabled = current && isDiscussion(current.visibility) ? !current.permissions.post : awaitingLocation || (!store.me.aiEnabled && !repliesOnly);

  const threadList = useMemo<ExternalStoreThreadListAdapter>(() => ({
    threadId: currentId !== null ? String(currentId) : undefined,
    threads: store.threads.filter((t) => !t.archived).map((t) => ({ status: 'regular' as const, id: String(t.id), title: t.title })),
    archivedThreads: store.threads.filter((t) => t.archived).map((t) => ({ status: 'archived' as const, id: String(t.id), title: t.title })),
    onSwitchToNewThread: async () => { navigate(null); store.setCurrentId(null); },
    onSwitchToThread: async (id) => { navigate(Number(id)); },
    onRename: (id, title) => store.rename(Number(id), title),
    onArchive: (id) => store.archive(Number(id), true),
    onUnarchive: (id) => store.archive(Number(id), false),
    onDelete: async (id) => { await store.remove(Number(id)); },
  }), [store, currentId, navigate]);

  const onNew = async (message: AppendMessage) => {
    const text = message.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('\n').trim();
    if (!text) return;
    const files = store.pendingFiles;
    store.setPendingFiles([]);
    let id = store.currentId;
    if (id === null) { id = (await store.createThread()).id; navigate(id); }
    await store.send(id, text, files);
  };

  return useExternalStoreRuntime<UiMessage>({
    messages,
    isRunning,
    isDisabled,
    convertMessage: toThreadMessage,
    onNew,
    onCancel: async () => { if (currentId !== null) await store.stop(currentId); },
    adapters: { threadList },
  });
}
