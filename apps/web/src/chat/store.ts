import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AgentEvent, Announcement, Author, ChatMessage, CreateThreadInput, GeoPoint, MessageAttachment, MessagePart, ThreadPatch, ThreadSummary, TurnStreamEvent } from '@coursedock/contracts';
import { LOCATION_REQUIRED, isDiscussion, mentionsAi } from '@coursedock/contracts';
import { api, ApiError, messageBody, streamTurn, type MeResponse, type ThreadDetail } from '../api/client.ts';
import { LocationError, currentPosition, positionForReply, type KnownLocation, type LocationFailure } from './geolocation.ts';
import type { ToastLevel } from '../ui/Toast.tsx';

/**
 * Chat state independent of the UI library: threads, per-thread messages, the
 * running attempt, and the reducer that folds `AgentEvent`s into message parts
 * exactly as the server persists them, so live and reloaded chats look alike.
 *
 * Discussions (public posts, institute TA questions) are threads too. A message
 * there is a post to other people, sent as plain JSON, unless it mentions the
 * AI; then it is a turn like any private chat's. Other readers learn of changes
 * through the `thread` event and refetch, attaching to a reply mid-stream.
 */
export type UiMessage = ChatMessage & { error?: string };
export type PendingQuestion = { requestId: string; questions: Extract<AgentEvent, { type: 'user_input_request' }>['questions'] };

export function applyAgentEvent(parts: MessagePart[], ev: AgentEvent): MessagePart[] {
  const next = parts.slice();
  const last = next[next.length - 1];
  switch (ev.type) {
    case 'text_delta':
      if (last?.type === 'text') next[next.length - 1] = { ...last, text: last.text + ev.delta };
      else next.push({ type: 'text', text: ev.delta });
      return next;
    case 'reasoning_delta':
      if (last?.type === 'reasoning') next[next.length - 1] = { ...last, text: last.text + ev.delta };
      else next.push({ type: 'reasoning', text: ev.delta });
      return next;
    case 'tool_started':
      next.push({ type: 'tool', toolCallId: ev.toolCallId, kind: ev.kind, title: ev.title, input: ev.input, status: 'running' });
      return next;
    case 'tool_delta':
      return next.map((p) => {
        if (p.type !== 'tool' || p.toolCallId !== ev.toolCallId) return p;
        return {
          ...p,
          input: ev.changes ? { ...p.input, changes: ev.changes } : p.input,
          output: ev.outputDelta ? { ...(p.output ?? {}), text: ((p.output?.text ?? '') + ev.outputDelta).slice(-12_000) } : p.output,
        };
      });
    case 'tool_completed':
      return next.map((p) => (p.type === 'tool' && p.toolCallId === ev.toolCallId ? { ...p, status: ev.status, output: { ...(p.output ?? {}), ...(ev.output ?? {}) } } : p));
    default:
      return parts;
  }
}

export type ChatStore = ReturnType<typeof useChatStore>;

export function useChatStore(me: MeResponse, notify: (message: string, level?: ToastLevel) => void) {
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadsLoaded, setThreadsLoaded] = useState(false);
  /** Every thread this tab has opened or created, discussions included; the sidebar list holds private chats only. */
  const [threadsById, setThreadsById] = useState<Record<number, ThreadSummary>>({});
  const [gone, setGone] = useState<Record<number, true>>({});
  /** Per chat: the announcement it delivers, once the chat has been loaded (null for ordinary or retracted ones). */
  const [announcements, setAnnouncements] = useState<Record<number, Announcement | null>>({});
  const [currentId, setCurrentId] = useState<number | null>(null);
  const [messagesById, setMessagesById] = useState<Record<number, UiMessage[]>>({});
  const [loading, setLoading] = useState<Record<number, boolean>>({});
  const [running, setRunning] = useState<Record<number, string>>({}); // chatId -> attemptId
  const [question, setQuestion] = useState<PendingQuestion | null>(null);
  /** The running reply's live cost and what the student has left, from the relay's usage; cleared when the reply ends. */
  const [quota, setQuota] = useState<{ chatId: number; costUsd?: number; remainingUsd?: number | null } | null>(null);
  const queryClient = useQueryClient();
  const firstAvailable = me.routes.find((r) => r.available) ?? me.routes[0];
  const [routeId, setRouteId] = useState<string | null>(firstAvailable?.id ?? null);
  const [effort, setEffort] = useState<string>(firstAvailable?.defaultEffort ?? 'medium');
  const [filesVersion, setFilesVersion] = useState(0);
  /** Files picked in the composer, sent with the next message (whichever chat it lands in) and placed in that chat's workspace. */
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  /** Attendance checks, per chat: the position the student shared in this tab, or why sharing failed. Kept in memory only; it reaches the server with the reply. */
  const [locations, setLocations] = useState<Record<number, { known?: KnownLocation; failure?: LocationFailure; pending?: boolean }>>({});
  /** Set while this tab drives a turn or a human post in a chat; other tabs' events do not refetch it meanwhile. */
  const aborts = useRef<Record<number, AbortController>>({});
  const pendingUserText = useRef<Record<number, string>>({});
  const loaded = useRef(new Set<number>());
  const self: Author = { id: me.me.id, name: me.me.displayName, avatarUrl: me.me.avatarUrl, staff: me.me.role !== 'student', me: true };

  const rememberThread = useCallback((t: ThreadSummary) => setThreadsById((all) => ({ ...all, [t.id]: t })), []);
  const thread = useCallback((id: number | null): ThreadSummary | null => (id === null ? null : threadsById[id] ?? threads.find((t) => t.id === id) ?? null), [threadsById, threads]);

  /**
   * The exam a chat belongs to, from the sidebar list first: that list is refetched when the exam opens,
   * closes or progresses, while the copy kept from opening the chat is not. A problem's session is not in
   * the list (it is reached through the exam), so for it the copy from opening it is all there is.
   */
  const examOf = useCallback((id: number | null) => {
    if (id === null) return null;
    const listed = threads.find((t) => t.id === id);
    // Once the list knows the chat, its word stands, including "no longer an exam" after staff deleted one.
    return listed ? listed.exam ?? null : threadsById[id]?.exam ?? null;
  }, [threads, threadsById]);

  const refreshThreads = useCallback(async () => {
    const r = await api.threads();
    setThreads(r.threads);
    setThreadsLoaded(true);
    return r.threads;
  }, []);

  useEffect(() => { void refreshThreads().catch(() => setThreadsLoaded(true)); }, [refreshThreads]);

  const patchAssistant = useCallback((chatId: number, assistantId: number, fn: (m: UiMessage) => UiMessage) => {
    setMessagesById((all) => ({ ...all, [chatId]: (all[chatId] ?? []).map((m) => (m.id === assistantId ? fn(m) : m)) }));
  }, []);

  const consume = useCallback(async (chatId: number, events: AsyncGenerator<{ index: number; event: TurnStreamEvent }>) => {
    let assistantId: number | null = null;
    for await (const { event } of events) {
      switch (event.type) {
        case 'accepted':
          assistantId = event.assistantMessageId;
          setRunning((r) => ({ ...r, [chatId]: event.attemptId }));
          setMessagesById((all) => {
            // A reader who attached after refetching already holds both rows; only the sender has placeholders to replace.
            const list = (all[chatId] ?? []).filter((m) => m.id !== -1 && m.id !== -2);
            const has = (id: number) => list.some((m) => m.id === id);
            if (!has(event.userMessageId)) list.push({ id: event.userMessageId, role: 'user', content: pendingUserText.current[chatId] ?? '', parts: null, createdAt: new Date().toISOString(), status: 'complete', author: self });
            if (!has(event.assistantMessageId)) list.push({ id: event.assistantMessageId, role: 'assistant', content: '', parts: [], createdAt: new Date().toISOString(), status: 'running' });
            return { ...all, [chatId]: list };
          });
          break;
        case 'agent':
          if (event.event.type === 'user_input_request') setQuestion({ requestId: event.event.requestId, questions: event.event.questions });
          else if (event.event.type === 'notice') notify(event.event.message, event.event.level === 'warning' ? 'error' : 'info');
          else if (assistantId !== null) {
            const ev = event.event;
            patchAssistant(chatId, assistantId, (m) => ({ ...m, parts: applyAgentEvent(m.parts ?? [], ev), content: ev.type === 'text_delta' ? m.content + ev.delta : m.content }));
          }
          break;
        case 'quota':
          setQuota({ chatId, costUsd: event.costUsd, remainingUsd: event.remainingUsd });
          break;
        case 'done':
          if (assistantId !== null) patchAssistant(chatId, assistantId, (m) => ({ ...m, content: event.content, parts: event.parts, status: 'complete', durationMs: event.durationMs ?? m.durationMs ?? null }));
          setFilesVersion((v) => v + 1);
          break;
        case 'error':
          if (assistantId !== null) patchAssistant(chatId, assistantId, (m) => ({ ...m, status: 'error', error: event.message }));
          if (event.code !== 'cancelled') notify(event.message, 'error');
          break;
      }
    }
    setRunning((r) => { const { [chatId]: _, ...rest } = r; return rest; });
    delete aborts.current[chatId];
    void refreshThreads();
    // The ledger now holds the reply's final cost; what is left comes from there again.
    setQuota((q) => (q?.chatId === chatId ? null : q));
    void queryClient.invalidateQueries({ queryKey: ['usage', 'me'] });
  }, [patchAssistant, refreshThreads, notify, self, queryClient]);

  const attach = useCallback(async (chatId: number, attemptId: string, lastIndex: number) => {
    const ac = new AbortController();
    aborts.current[chatId] = ac;
    setRunning((r) => ({ ...r, [chatId]: attemptId }));
    try {
      await consume(chatId, streamTurn(`/api/threads/${chatId}/stream?attempt=${encodeURIComponent(attemptId)}&from=${lastIndex}`, { method: 'GET' }, ac.signal));
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) notify(err instanceof Error ? err.message : 'Connection lost', 'error');
      setRunning((r) => { const { [chatId]: _, ...rest } = r; return rest; });
      delete aborts.current[chatId];
    }
  }, [consume, notify]);

  const applyDetail = useCallback((id: number, d: ThreadDetail) => {
    loaded.current.add(id);
    setMessagesById((m) => ({ ...m, [id]: d.messages }));
    setAnnouncements((a) => ({ ...a, [id]: d.announcement }));
    rememberThread(d.thread);
    if (d.runningAttempt && !aborts.current[id]) void attach(id, d.runningAttempt, -1);
  }, [attach, rememberThread]);

  const loadThread = useCallback(async (id: number) => {
    setLoading((l) => ({ ...l, [id]: true }));
    try {
      const d = await api.thread(id);
      applyDetail(id, d);
      if (d.thread.lastRouteId && me.routes.some((r) => r.id === d.thread.lastRouteId && r.available)) setRouteId(d.thread.lastRouteId);
      if (d.thread.lastEffort) setEffort(d.thread.lastEffort);
      return d;
    } finally {
      setLoading((l) => { const { [id]: _, ...rest } = l; return rest; });
    }
  }, [me.routes, applyDetail]);

  /** Someone else changed a thread this tab holds: refetch it quietly, unless this tab is mid-stream in it. */
  const refreshThread = useCallback(async (id: number) => {
    if (!loaded.current.has(id) || aborts.current[id]) return;
    try {
      applyDetail(id, await api.thread(id));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) { loaded.current.delete(id); setGone((g) => ({ ...g, [id]: true })); }
    }
  }, [applyDetail]);

  // Notification stream: ids only, refetch through the normal endpoints.
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (e) => {
      try {
        const ev = JSON.parse(e.data);
        if (ev.type === 'chats') void refreshThreads();
        if (ev.type === 'thread') {
          // Private and group chats live in the sidebar; discussions tell their board.
          if (ev.visibility === 'private' || ev.visibility === 'group') void refreshThreads();
          else window.dispatchEvent(new CustomEvent('d8:thread', { detail: ev }));
          if (typeof ev.chatId === 'number') void refreshThread(ev.chatId);
        }
        // Membership or invitations changed: the group sections, the Classmates page and the staff page refetch.
        if (ev.type === 'groups' || ev.type === 'invitations') { void queryClient.invalidateQueries({ queryKey: ['groups'] }); if (ev.type === 'groups') void refreshThreads(); }
        if (ev.type === 'repositories') window.dispatchEvent(new CustomEvent('d8:repositories', { detail: ev }));
        if (ev.type === 'assignment') window.dispatchEvent(new CustomEvent('d8:assignment', { detail: ev }));
        if (ev.type === 'exam') window.dispatchEvent(new CustomEvent('d8:exam', { detail: ev }));
      } catch { /* ping */ }
    };
    return () => es.close();
  }, [refreshThreads, refreshThread, queryClient]);

  const replaceMessage = useCallback((chatId: number, message: UiMessage, tempId = message.id) => {
    setMessagesById((all) => ({ ...all, [chatId]: (all[chatId] ?? []).map((m) => (m.id === tempId ? message : m)) }));
  }, []);

  /** Announcement chats published without AI, attendance checks among them, take replies for course staff; nothing streams back. */
  const repliesOnly = useCallback((chatId: number) => {
    const t = thread(chatId);
    return Boolean(t?.announcement) && (t!.announcement!.aiEnabled === false || t!.announcement!.attendance);
  }, [thread]);

  /** An attendance check this student has not answered yet: their reply must carry their location. */
  const locationRequired = useCallback((chatId: number) => {
    if (!thread(chatId)?.announcement?.attendance) return false;
    // The chat's detail knows whether they checked in already; until it arrives, a student is assumed not to have.
    return announcements[chatId]?.attendance?.locationRequired ?? me.me.role === 'student';
  }, [thread, announcements, me.me.role]);

  /** Asks the browser where the device is, which prompts the student the first time; the composer opens once it answers. */
  const shareLocation = useCallback(async (chatId: number) => {
    setLocations((all) => ({ ...all, [chatId]: { ...all[chatId], pending: true, failure: undefined } }));
    try {
      const point = await currentPosition();
      setLocations((all) => ({ ...all, [chatId]: { known: { point, at: Date.now() } } }));
    } catch (err) {
      setLocations((all) => ({ ...all, [chatId]: { failure: err instanceof LocationError ? err.reason : 'unavailable' } }));
    }
  }, []);

  const send = useCallback(async (chatId: number, content: string, files: File[] = []) => {
    const t = threadsById[chatId] ?? threads.find((x) => x.id === chatId);
    const pending: MessageAttachment[] = files.map((f, i) => ({ id: `pending-${i}`, name: f.name, mime: f.type, size: f.size, path: '', url: '' }));
    const optimistic: UiMessage = { id: -1, role: 'user', content, parts: null, attachments: pending, createdAt: new Date().toISOString(), status: 'complete', author: self };
    if ((t && isDiscussion(t.visibility) && !mentionsAi(content)) || repliesOnly(chatId)) {
      // A post to people: no reply to stream, the server answers with the saved message.
      setMessagesById((all) => ({ ...all, [chatId]: [...(all[chatId] ?? []), optimistic] }));
      const unsend = () => setMessagesById((all) => ({ ...all, [chatId]: (all[chatId] ?? []).filter((m) => m.id !== -1) }));
      let checkin: GeoPoint | undefined;
      if (locationRequired(chatId)) {
        try {
          checkin = await positionForReply(locations[chatId]?.known);
        } catch (err) {
          unsend();
          const failure = err instanceof LocationError ? err.reason : 'unavailable';
          setLocations((all) => ({ ...all, [chatId]: { failure } }));
          notify(err instanceof Error ? err.message : 'Could not read your location.', 'error');
          return;
        }
      }
      try {
        const r = await api.postMessage(chatId, content, checkin, files);
        replaceMessage(chatId, r.message, -1);
        if (files.length) setFilesVersion((v) => v + 1); // the uploads are in the workspace now
        if (checkin) {
          // Checked in: the position has done its work and is dropped, and further replies need none.
          setLocations((all) => { const { [chatId]: _, ...rest } = all; return rest; });
          setAnnouncements((all) => (all[chatId]?.attendance ? { ...all, [chatId]: { ...all[chatId]!, attendance: { ...all[chatId]!.attendance!, locationRequired: false, checkedInAt: r.message.createdAt } } } : all));
        }
      } catch (err) {
        unsend();
        // The server asks for a location this tab thought unnecessary (the check-in is per account): ask for it from here on.
        if (err instanceof ApiError && err.code === LOCATION_REQUIRED) void refreshThread(chatId);
        notify(err instanceof ApiError ? err.message : 'Could not post the message.', 'error');
      }
      return;
    }
    pendingUserText.current[chatId] = content;
    const exam = examOf(chatId);
    const ac = new AbortController();
    aborts.current[chatId] = ac;
    setMessagesById((all) => ({ ...all, [chatId]: [...(all[chatId] ?? []), optimistic, { id: -2, role: 'assistant', content: '', parts: [], createdAt: new Date().toISOString(), status: 'running' }] }));
    setRunning((r) => ({ ...r, [chatId]: 'pending' }));
    try {
      await consume(chatId, streamTurn(`/api/threads/${chatId}/messages`, { method: 'POST', body: messageBody({ content, routeId, effort }, files) }, ac.signal));
      // Uploads landed in the workspace: the panel shows them.
      if (files.length) setFilesVersion((v) => v + 1);
    } catch (err) {
      setMessagesById((all) => ({ ...all, [chatId]: (all[chatId] ?? []).filter((m) => m.id !== -1 && m.id !== -2) }));
      setRunning((r) => { const { [chatId]: _, ...rest } = r; return rest; });
      delete aborts.current[chatId];
      if (err instanceof DOMException && err.name === 'AbortError') return;
      notify(err instanceof ApiError ? err.message : exam ? 'Could not reach the server. Check what this problem shows as your answer before sending it again.' : 'Could not send the message.', 'error');
      // A failed send in an exam may still have been recorded (the reply was lost on the way back): show what the server holds.
      if (exam) void api.thread(chatId).then((d) => applyDetail(chatId, d)).catch(() => { /* still offline: the next send says so */ });
    }
  }, [threadsById, threads, consume, routeId, effort, notify, replaceMessage, self, repliesOnly, locationRequired, locations, refreshThread, examOf, applyDetail]);

  const stop = useCallback(async (chatId: number) => { await api.stop(chatId).catch(() => {}); }, []);

  /** Fork a chat at one of its AI replies (v1's "Branch in new chat"); the new chat lands at the top of the sidebar under its root. */
  const branch = useCallback(async (chatId: number, messageId: number): Promise<ThreadSummary | null> => {
    try {
      const r = await api.branchThread(chatId, messageId);
      rememberThread(r.thread);
      setThreads((t) => [r.thread, ...t.filter((x) => x.id !== r.thread.id)]);
      void refreshThreads(); // the root's branch count changed
      return r.thread;
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not branch the chat.', 'error');
      return null;
    }
  }, [rememberThread, refreshThreads, notify]);

  const createThread = useCallback(async (input: CreateThreadInput = {}) => {
    const r = await api.createThread(input);
    rememberThread(r.thread);
    // Private and group chats go straight into the sidebar; a discussion lands on its board.
    if (!isDiscussion(r.thread.visibility)) {
      setThreads((t) => [r.thread, ...t]);
      setMessagesById((m) => ({ ...m, [r.thread.id]: [] }));
      // An empty chat is fully known, so changes others make to it (a groupmate's message) refetch it like a loaded one.
      loaded.current.add(r.thread.id);
    }
    return r.thread;
  }, [rememberThread]);

  /** Copy a private chat into one of the viewer's groups (v1's "Copy to <group>"); the shared copy opens under the group. */
  const copyToGroup = useCallback(async (chatId: number, groupId: number): Promise<ThreadSummary | null> => {
    try {
      const r = await api.copyThread(chatId, groupId);
      rememberThread(r.thread);
      setThreads((t) => [r.thread, ...t.filter((x) => x.id !== r.thread.id)]);
      return r.thread;
    } catch (e) {
      notify(e instanceof ApiError ? e.message : 'Could not copy the chat.', 'error');
      return null;
    }
  }, [rememberThread, notify]);

  const answer = useCallback(async (chatId: number, requestId: string, answers: Record<string, string[]>) => {
    setQuestion(null);
    await api.answer(chatId, requestId, answers).catch((e) => notify(e instanceof Error ? e.message : 'Could not send the answer', 'error'));
  }, [notify]);

  const patch = useCallback(async (id: number, p: ThreadPatch) => {
    setThreads((t) => t.map((x) => (x.id === id ? { ...x, ...p } : x)));
    try {
      const r = await api.patchThread(id, p);
      rememberThread(r.thread);
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Could not update the chat', 'error');
    }
    await refreshThreads();
  }, [refreshThreads, rememberThread, notify]);

  const messageAction = useCallback(async (chatId: number, messageId: number, act: () => Promise<UiMessage>, failure: string) => {
    try {
      replaceMessage(chatId, await act(), messageId);
    } catch (e) {
      notify(e instanceof Error ? e.message : failure, 'error');
    }
  }, [replaceMessage, notify]);

  return {
    me, threads, threadsLoaded, currentId, setCurrentId, messagesById, announcements, loading, running, question, quota, notify, gone,
    routeId, setRouteId, effort, setEffort, filesVersion, repliesOnly, locationRequired, locations, shareLocation,
    thread, examOf, refreshThreads, loadThread, refreshThread, send, stop, createThread, branch, copyToGroup, answer,
    pendingFiles, setPendingFiles,
    rename: (id: number, title: string) => patch(id, { title }),
    pin: (id: number, pinned: boolean) => patch(id, { pinned }),
    archive: (id: number, archived: boolean) => patch(id, { archived }),
    /** Pin for everyone or lock a discussion; the server checks the viewer moderates it. */
    moderate: (id: number, p: { pinnedGlobal?: boolean; locked?: boolean }) => patch(id, p),
    /** Deletes a chat; a root takes its branches with it, so their state goes too. Resolves false when the server refused. */
    remove: async (id: number): Promise<boolean> => {
      const family = [id, ...threads.filter((t) => t.branch?.rootId === id).map((t) => t.id)];
      const ok = await api.deleteThread(id).then(() => true, (e) => { notify(e instanceof Error ? e.message : 'Could not delete the chat', 'error'); return false; });
      if (!ok) return false;
      const drop = <T,>(all: Record<number, T>) => Object.fromEntries(Object.entries(all).filter(([k]) => !family.includes(Number(k)))) as Record<number, T>;
      setMessagesById(drop);
      setThreadsById(drop);
      setAnnouncements(drop);
      for (const cid of family) loaded.current.delete(cid);
      if (currentId !== null && family.includes(currentId)) setCurrentId(null);
      await refreshThreads();
      return true;
    },
    editMessage: (chatId: number, messageId: number, content: string) =>
      messageAction(chatId, messageId, async () => (await api.patchMessage(chatId, messageId, { content })).message, 'Could not edit the message.'),
    endorseMessage: (chatId: number, messageId: number, endorsed: boolean) =>
      messageAction(chatId, messageId, async () => (await api.patchMessage(chatId, messageId, { endorsed })).message, 'Could not change the endorsement.'),
    deleteMessage: (chatId: number, messageId: number) =>
      messageAction(chatId, messageId, async () => {
        await api.deleteMessage(chatId, messageId);
        const current = (messagesById[chatId] ?? []).find((m) => m.id === messageId);
        // The row stays as a tombstone, exactly as a reload would show it.
        return { ...(current ?? { id: messageId, role: 'user' as const, createdAt: new Date().toISOString(), status: 'complete' as const }), content: '', parts: null, deleted: true, endorsed: false, permissions: { edit: false, delete: false, endorse: false } };
      }, 'Could not delete the message.'),
  };
}
