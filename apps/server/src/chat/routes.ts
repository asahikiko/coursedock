import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { ChatRow } from '../db/threads.ts';
import type { Actor } from '../auth/actor.ts';
import {
  BranchThreadRequestSchema, CHAT_UPLOAD_LIMITS, CopyThreadRequestSchema, CreateThreadRequestSchema, MessagePatchSchema, SendMessageRequestSchema, ThreadPatchSchema, ThreadVisibilitySchema,
  EXAM_IN_PROGRESS, LOCATION_REQUIRED, isDiscussion, mentionsAi, type TurnStreamEvent,
} from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import { requireAuth, type AuthEnv } from '../auth/middleware.ts';
import { authorize, type Decision } from '../policy/authorize.ts';
import { findRoute, routesForActor } from '../config/load.ts';
import { TurnError, type TurnRunner } from './turn-runner.ts';
import { adminIdsOf, copyRefusal, messageDto, messageResource, moderationRefusal, notifyThread, plainText, threadResource, threadSummary, titleFromContent } from './threads.ts';
import { clearWorkspace, deleteWorkspacePath, directoryBytes, listWorkspaceFiles, removeThreadWorkspaces, workspaceDirFor } from '../sandbox/workspace.ts';
import { stripLegacyOpening } from '../db/announcements.ts';
import { announcementJson, locationRequired } from '../announcements/service.ts';
import { clientAddress } from '../util/client-ip.ts';
import { branchRefusal, branchTitle, familyRoot } from './branches.ts';
import { attachmentsRepo } from '../db/attachments.ts';
import { UploadError, attachmentRows, discardUploads, receiveUploads, type StoredUpload } from './uploads.ts';
import { examForChat, examLockFor, handleExamMessage } from '../exams/service.ts';
import type { ExamClarifier } from '../exams/clarifier.ts';

const IdParam = z.coerce.number().int().positive();
const ListQuery = z.object({ visibility: ThreadVisibilitySchema.optional(), institute: z.string().trim().toLowerCase().optional() });

/**
 * Threads of every visibility share these routes: a private chat, a group
 * chat, a public post and an institute TA question are the same rows and the
 * same messages. What differs is who may read and do what, which
 * `policy/authorize.ts` decides from the loaded thread, and whether the AI
 * answers: always in a private or group chat, only when summoned by name in a
 * discussion.
 */
export function chatRoutes(deps: AppDeps, runner: TurnRunner, clarifier: ExamClarifier) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));

  const notFound = (c: any) => c.json({ error: 'not_found', message: 'Chat not found' }, 404);
  /** While an exam a student received is open they write in their exam chat and nowhere else (docs/exams.md, "Closed book"). */
  const examLocked = (c: any) => {
    const exam = examLockFor(deps, c.get('actor'));
    return exam ? c.json({ error: EXAM_IN_PROGRESS, message: `“${exam.title}” is open. Until it closes you can only write in your exam chat.` }, 403) : null;
  };
  const refuse = (c: any, decision: Decision, message: string) =>
    decision === 'notFound' ? notFound(c) : c.json({ error: 'forbidden', message }, 403);

  /** The thread the URL names, if the actor may read it. */
  const loadThread = (c: any) => {
    const id = IdParam.safeParse(c.req.param('id'));
    if (!id.success) return null;
    const actor = c.get('actor');
    const thread = deps.threads.get(id.data, actor.id);
    if (!thread) return null;
    const adminIds = adminIdsOf(deps);
    const resource = threadResource(deps, thread, actor, adminIds);
    if (authorize(actor, 'thread.read', resource) !== 'allow') return null;
    return { actor, thread, resource, adminIds };
  };
  const summarize = (t: NonNullable<ReturnType<typeof deps.threads.get>>, actor: AuthEnv['Variables']['actor'], adminIds: Set<number>) =>
    threadSummary(deps, t, actor, { adminIds, running: deps.broker.runningForChat(t.id) !== null });
  /**
   * The folder a turn in this chat works in: the workspace is per chat and per
   * user (a discussion hands each participant their own files; a branch shares
   * its root's), unless a connector swaps in a repository checkout — then the
   * panel must list, size and delete there, since that is what the turn measures.
   */
  const workspaceOf = (thread: ChatRow, actor: Actor) => {
    const root = familyRoot(deps, thread);
    for (const k of deps.connectors.list()) {
      const dir = k.workspaceDir?.(actor, root.id);
      if (dir) return { dir, repository: true };
    }
    return { dir: workspaceDirFor(deps.env.dataDir, root.id, actor.id), repository: false };
  };
  // v1 lets students pin an announcement chat but not hide or rename it; staff decide when it archives. Assignment chats follow their own rules.
  const announcementLocked = (c: any, thread: { announcement_id: number | null; assignment_id: number | null }, what: string) =>
    thread.announcement_id !== null && thread.assignment_id === null && c.get('actor').role !== 'admin' ? c.json({ error: 'forbidden', message: what }, 403) : null;

  app.get('/', (c) => {
    const actor = c.get('actor');
    const q = ListQuery.safeParse(c.req.query());
    const adminIds = adminIdsOf(deps);
    let rows;
    if (q.success && q.data.visibility === 'course') rows = deps.threads.listDiscussions('course', null, actor.id);
    else if (q.success && q.data.visibility === 'institute') {
      // Admins read every institute's queue; everyone else only their own, whatever they ask for.
      const institute = actor.role === 'admin' ? (q.data.institute ?? actor.institute) : actor.institute;
      rows = institute && deps.config.institutes[institute] ? deps.threads.listDiscussions('institute', institute, actor.id) : [];
    } else {
      deps.announcements.deliverPending(actor.id, actor.institute);
      rows = deps.threads.listForUser(actor.id);
    }
    return c.json({ threads: rows.map((t) => summarize(t, actor, adminIds)) });
  });

  app.post('/', async (c) => {
    const actor = c.get('actor');
    const body = CreateThreadRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Invalid fields' }, 400);
    const adminIds = adminIdsOf(deps);
    if (body.data.visibility === 'group') {
      // A shared chat in one of the caller's groups; a group they are not in does not exist for them.
      const group = body.data.groupId ? deps.groups.get(body.data.groupId) : null;
      if (!group || !deps.groups.isMember(group.id, actor.id)) return c.json({ error: 'not_found', message: 'You are not in this group.' }, 404);
      const id = deps.threads.createInGroup(actor.id, group.id, body.data.title || 'New chat');
      const thread = deps.threads.get(id, actor.id)!;
      notifyThread(deps, thread);
      return c.json({ thread: summarize(thread, actor, adminIds) }, 201);
    }
    if (!isDiscussion(body.data.visibility)) {
      const id = deps.threads.create(actor.id, body.data.title || 'New chat');
      const thread = deps.threads.get(id, actor.id)!;
      notifyThread(deps, thread);
      return c.json({ thread: summarize(thread, actor, adminIds) }, 201);
    }
    // A discussion opens with its first post, so a board never lists an empty thread.
    const content = body.data.content ?? '';
    if (!content) return c.json({ error: 'bad_request', message: 'Write your post first.' }, 400);
    const locked = examLocked(c);
    if (locked) return locked;
    let institute: string | null = null;
    if (body.data.visibility === 'institute') {
      const requested = body.data.institute;
      institute = actor.role === 'admin' && requested && deps.config.institutes[requested] ? requested : actor.institute;
      if (!institute) {
        return c.json({ error: 'no_institute', message: actor.role === 'admin' ? 'Choose which institute’s TA queue to post into.' : 'Choose your institute before asking its TAs.' }, 409);
      }
    }
    deps.db.exec('BEGIN');
    let id: number;
    try {
      id = deps.threads.create(actor.id, body.data.title || titleFromContent(content), { visibility: body.data.visibility, institute });
      deps.messages.insertUser(id, actor.id, content);
      deps.db.exec('COMMIT');
    } catch (err) {
      deps.db.exec('ROLLBACK');
      throw err;
    }
    const thread = deps.threads.get(id, actor.id)!;
    notifyThread(deps, thread);
    return c.json({ thread: summarize(thread, actor, adminIds) }, 201);
  });

  app.get('/:id', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const { actor, thread, resource, adminIds } = loaded;
    const ann = thread.announcement_id === null || thread.assignment_id !== null ? null : deps.announcements.forChat(thread.id);
    const messages = deps.messages.listForChat(thread.id).map((m, i) => {
      const dto = messageDto(deps, resource, m, actor, adminIds);
      // v1 delivered announcements as an assistant opening that repeated the title; show the body alone.
      if (i === 0 && m.role === 'assistant' && ann) dto.content = stripLegacyOpening(m.content, ann.title);
      return dto;
    });
    const runningAttempt = deps.broker.runningForChat(thread.id);
    const announcement = ann ? announcementJson(deps, actor, ann, deps.announcements.attachmentsOf(ann.id), thread.id) : null;
    return c.json({ thread: { ...summarize(thread, actor, adminIds), lastRouteId: thread.last_route_id, lastEffort: thread.last_effort }, messages, runningAttempt, announcement });
  });

  app.patch('/:id', async (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const { actor, thread, resource, adminIds } = loaded;
    const body = ThreadPatchSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Invalid fields' }, 400);
    const { title, pinned, archived, pinnedGlobal, locked } = body.data;
    let changed = false;
    if (title !== undefined) {
      const locked = announcementLocked(c, thread, 'Announcement titles are set by course staff.');
      if (locked) return locked;
      const decision = authorize(actor, 'thread.rename', resource);
      if (decision !== 'allow') return refuse(c, decision, 'Only the author or course staff can rename this post.');
      deps.threads.setTitle(thread.id, title, false);
      changed = true;
    }
    // Pin and archive are the viewer's own sidebar preferences, never anyone else's.
    if (archived !== undefined) {
      const locked = announcementLocked(c, thread, 'Course announcements stay in your chat list until course staff archive them.');
      if (locked) return locked;
    }
    if (pinned !== undefined || archived !== undefined) deps.threads.setPrefs(actor.id, thread.id, pinned ?? Boolean(thread.pinned), archived ?? Boolean(thread.archived));
    if (pinnedGlobal !== undefined || locked !== undefined) {
      const decision = authorize(actor, 'thread.moderate', resource);
      if (decision !== 'allow') return refuse(c, decision, moderationRefusal(actor, resource));
      deps.threads.setModeration(thread.id, { pinnedGlobal, locked, adminMark: actor.role === 'admin' });
      changed = true;
    }
    const updated = deps.threads.get(thread.id, actor.id)!;
    if (changed) notifyThread(deps, updated);
    return c.json({ thread: summarize(updated, actor, adminIds) });
  });

  app.delete('/:id', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const { actor, thread, resource } = loaded;
    const decision = authorize(actor, 'thread.delete', resource);
    if (decision !== 'allow') {
      const message = resource.visibility === 'private' ? 'Not allowed'
        : resource.visibility === 'group' ? 'Group chats can only be deleted by a course admin; the group’s creator can delete the whole group.'
        : actor.role === 'institute_ta' && resource.adminReplied && !resource.adminTouched ? 'This thread has a course admin reply. Ask an admin to delete it.'
          : actor.role === 'student' ? 'Only the post author or course staff can delete a post.' : moderationRefusal(actor, resource);
      return refuse(c, decision, message);
    }
    if (deps.broker.runningForChat(thread.id)) return c.json({ error: 'turn_in_progress', message: 'Stop the running reply first.' }, 409);
    const locked = announcementLocked(c, thread, 'Course announcements stay in your chat list until course staff archive them.');
    if (locked) return locked;
    // Submissions reference the assignment chat, so it stays; archiving is the way out.
    if (thread.assignment_id !== null) return c.json({ error: 'assignment_chat', message: 'An assignment chat cannot be deleted; archive it instead.' }, 409);
    // The chats of an exam are the record of what a student was asked, said and answered.
    if (examForChat(deps, thread)) return c.json({ error: 'exam_chat', message: 'An exam chat cannot be deleted.' }, 409);
    // A root takes its branches with it (they share its workspace); a v1-era database has no cascade, so they go explicitly.
    const branches = deps.threads.branchIds(thread.id);
    if (branches.some((id) => deps.broker.runningForChat(id))) return c.json({ error: 'turn_in_progress', message: 'A branch of this chat is still answering. Stop it first.' }, 409);
    deps.threads.delete(thread.id);
    for (const id of branches) { deps.threads.delete(id); removeThreadWorkspaces(deps.env.dataDir, id); }
    removeThreadWorkspaces(deps.env.dataDir, thread.id);
    notifyThread(deps, thread);
    return c.json({ ok: true });
  });

  /**
   * Copies a private chat into one of the caller's project groups (v1's "Copy
   * to <group>"): a new shared chat with the same conversation, which the whole
   * group can continue; the original stays private and untouched.
   */
  app.post('/:id/copy', async (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const { actor, thread, adminIds } = loaded;
    const body = CopyThreadRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Choose a group.' }, 400);
    const refusal = copyRefusal(deps, thread, actor);
    if (refusal) return c.json({ error: 'not_copyable', message: refusal }, 400);
    const group = deps.groups.get(body.data.groupId);
    if (!group || !deps.groups.isMember(group.id, actor.id)) return c.json({ error: 'not_found', message: 'You are not in this group.' }, 404);
    if (deps.broker.runningForChat(thread.id)) return c.json({ error: 'turn_in_progress', message: 'Wait for the reply to finish before copying the chat.' }, 409);
    deps.db.exec('BEGIN');
    let id: number;
    try {
      id = deps.threads.createInGroup(actor.id, group.id, thread.title);
      deps.messages.copyAll(thread.id, id);
      deps.db.exec('COMMIT');
    } catch (err) {
      deps.db.exec('ROLLBACK');
      throw err;
    }
    const created = deps.threads.get(id, actor.id)!;
    notifyThread(deps, created);
    return c.json({ thread: summarize(created, actor, adminIds) }, 201);
  });

  /**
   * Forks the chat at one of its AI replies (v1's "Branch in new chat"): a new
   * chat under the same root that inherits the conversation through that reply
   * and shares the root's workspace and repository. Branching a branch makes a
   * sibling, so a family stays one level deep.
   */
  app.post('/:id/branches', async (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const { actor, thread, adminIds } = loaded;
    const body = BranchThreadRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Choose an AI reply to branch from.' }, 400);
    const refusal = branchRefusal(thread);
    if (refusal) return c.json({ error: 'not_branchable', message: refusal }, 400);
    const m = deps.messages.get(body.data.messageId);
    if (!m || m.chat_id !== thread.id || m.deleted) return c.json({ error: 'not_found', message: 'That message is no longer in this chat.' }, 404);
    if (m.role !== 'assistant') return c.json({ error: 'bad_request', message: 'Branches start from an AI reply.' }, 400);
    if (m.status === 'running') return c.json({ error: 'turn_in_progress', message: 'Wait for this reply to finish before branching from it.' }, 409);
    const root = familyRoot(deps, thread);
    const title = body.data.title ?? branchTitle(plainText(m.content), deps.threads.branchIds(root.id).length);
    deps.db.exec('BEGIN');
    let id: number;
    try {
      id = deps.threads.createBranch(actor.id, root.id, title, { routeId: thread.last_route_id, effort: thread.last_effort });
      deps.messages.copyThrough(thread.id, id, m.id);
      deps.db.exec('COMMIT');
    } catch (err) {
      deps.db.exec('ROLLBACK');
      throw err;
    }
    const created = deps.threads.get(id, actor.id)!;
    notifyThread(deps, created);
    return c.json({ thread: summarize(created, actor, adminIds) }, 201);
  });

  const streamAttempt = (c: any, attemptId: string, fromIndex: number) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      stream.onAbort(() => { closed = true; });
      const keepalive = setInterval(() => { if (!closed) void stream.writeSSE({ data: '', event: 'ping' }); }, 20_000);
      try {
        await new Promise<void>((resolve) => {
          const unsubscribe = deps.broker.subscribe(attemptId, fromIndex, (event: TurnStreamEvent, index: number) => {
            if (closed) return;
            void stream.writeSSE({ data: JSON.stringify(event), id: String(index) });
            if (event.type === 'done' || event.type === 'error') {
              // `done` is always followed by an optional `error`; give it a tick to land.
              setTimeout(() => { unsubscribe?.(); resolve(); }, 50);
            }
          });
          if (!unsubscribe || deps.broker.isDone(attemptId)) resolve();
        });
      } finally {
        clearInterval(keepalive);
      }
    });

  /** A reply the server already holds in full (an exam answer's acknowledgement), sent in the shape of a finished turn. */
  const streamInstant = (c: any, events: TurnStreamEvent[]) =>
    streamSSE(c, async (stream) => {
      let index = 0;
      for (const event of events) await stream.writeSSE({ data: JSON.stringify(event), id: String(index++) });
    });

  /**
   * Adds a message. In a private or group chat the AI always answers and the
   * response is the turn's SSE stream. In a discussion the message is a post to
   * other people, answered as JSON, unless it summons the AI by name; a reply
   * inside an announcement published without AI is likewise saved for course staff.
   * A student's first reply to an attendance check must carry their location,
   * which is recorded with the address it came from; without one nothing is saved.
   */
  /**
   * A message is JSON, or multipart when it carries files (`content`, `routeId`,
   * `effort`, `checkin` as JSON, and up to five `files`). The files go into the
   * folder the AI TA works in and are recorded against the message once it is
   * saved; a refused message leaves nothing behind.
   */
  const readMessage = async (c: any): Promise<{ fields: unknown; files: File[] } | null> => {
    if (!c.req.header('content-type')?.includes('multipart/form-data')) return { fields: await c.req.json().catch(() => null), files: [] };
    const body = await c.req.parseBody({ all: true }).catch(() => null);
    if (!body) return null;
    const raw = body['files'];
    const files = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((f: unknown): f is File => f instanceof File);
    let checkin: unknown;
    try { checkin = body['checkin'] ? JSON.parse(String(body['checkin'])) : undefined; } catch { checkin = undefined; }
    const str = (k: string) => (typeof body[k] === 'string' && body[k] ? body[k] : undefined);
    return { fields: { content: str('content') ?? '', routeId: str('routeId'), effort: str('effort'), checkin }, files };
  };
  const messageLimit = bodyLimit({ maxSize: CHAT_UPLOAD_LIMITS.files * CHAT_UPLOAD_LIMITS.fileBytes + 1024 * 1024, onError: (c) => c.json({ error: 'too_large', message: `A message may carry up to ${CHAT_UPLOAD_LIMITS.files} files of 20 MB each.` }, 413) });
  const attachments = attachmentsRepo(deps.db);
  app.post('/:id/messages', messageLimit, async (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const { actor, thread, resource, adminIds } = loaded;
    const read = await readMessage(c);
    const body = SendMessageRequestSchema.safeParse(read?.fields ?? null);
    if (!body.success) return c.json({ error: 'bad_request', message: 'A message is required.' }, 400);
    const decision = authorize(actor, 'thread.post', resource);
    if (decision !== 'allow') return refuse(c, decision, 'This thread was locked by course staff.');
    // A chat of an exam never starts an ordinary turn: the server keeps the paper and records the answers itself, and
    // only what a student writes to the exam assistant reaches a model, through the clarifier (docs/exams.md).
    const exam = examForChat(deps, thread);
    if (exam) {
      if (read!.files.length) return c.json({ error: 'exam_no_files', message: 'Files cannot be sent in an exam.' }, 400);
      const attemptId = crypto.randomUUID();
      const outcome = handleExamMessage(deps, { actor, thread, exam, content: body.data.content, attemptId, replyRunning: deps.broker.runningForChat(thread.id) !== null, assistantBusy: clarifier.busyFor(actor.id) });
      if (outcome.kind === 'refused') return c.json({ error: outcome.code, message: outcome.message }, outcome.status as 400);
      notifyThread(deps, thread);
      deps.bus.emit(actor.id, { type: 'exam', examId: exam.id });
      if (outcome.kind === 'clarification') {
        clarifier.start(outcome.request, actor, thread);
        return streamAttempt(c, attemptId, 0);
      }
      return streamInstant(c, [
        { type: 'accepted', userMessageId: outcome.userMessageId, assistantMessageId: outcome.assistantMessageId, attemptId },
        { type: 'agent', event: { type: 'text_delta', delta: outcome.text } },
        { type: 'done', messageId: outcome.assistantMessageId, content: outcome.text, parts: [{ type: 'text', text: outcome.text }], durationMs: 0 },
      ]);
    }
    // Replies that only course staff read (an attendance check, an announcement without AI) stay open during an exam.
    const staffReply = thread.announcement_id !== null && thread.assignment_id === null && (thread.announcement_attendance === 1 || thread.announcement_ai_enabled === 0);
    if (!staffReply) {
      const locked = examLocked(c);
      if (locked) return locked;
    }
    let uploads: StoredUpload[] = [];
    const workspace = workspaceOf(thread, actor).dir;
    try {
      uploads = await receiveUploads({ dataDir: deps.env.dataDir, workspaceDir: workspace, limitBytes: deps.env.SANDBOX_WORKSPACE_MAX_BYTES, files: read!.files });
    } catch (err) {
      if (err instanceof UploadError) return c.json({ error: err.code, message: err.message }, err.status as 400);
      throw err;
    }
    const record = (messageId: number) => { for (const row of attachmentRows(uploads, messageId, actor.id)) attachments.insert(row); };
    const attendance = thread.announcement_id !== null && thread.assignment_id === null && thread.announcement_attendance === 1;
    const humanOnly = (isDiscussion(thread.visibility) && !mentionsAi(body.data.content)) || attendance
      || (thread.announcement_id !== null && thread.assignment_id === null && thread.announcement_ai_enabled === 0);
    if (attendance && locationRequired(deps, actor, thread.announcement_id!)) {
      const point = body.data.checkin;
      if (!point) return c.json({ error: LOCATION_REQUIRED, message: 'This is an attendance check: allow this site to use your location, then reply.' }, 403);
      const from = clientAddress(c);
      deps.db.exec('BEGIN');
      let id: number;
      try {
        id = deps.messages.insertUser(thread.id, actor.id, body.data.content);
        record(id);
        deps.announcements.recordCheckin({ announcementId: thread.announcement_id!, userId: actor.id, chatId: thread.id, messageId: id, point, ip: from.ip, ipCountry: from.country });
        deps.threads.touch(thread.id);
        deps.db.exec('COMMIT');
      } catch (err) {
        deps.db.exec('ROLLBACK');
        discardUploads(workspace, uploads);
        throw err;
      }
      notifyThread(deps, thread);
      return c.json({ message: messageDto(deps, resource, deps.messages.get(id)!, actor, adminIds) }, 201);
    }
    if (humanOnly) {
      const id = deps.messages.insertUser(thread.id, actor.id, body.data.content);
      record(id);
      deps.threads.touch(thread.id);
      notifyThread(deps, thread);
      return c.json({ message: messageDto(deps, resource, deps.messages.get(id)!, actor, adminIds) }, 201);
    }
    const routes = routesForActor(deps.config, actor);
    const route = findRoute(deps.config, routes, body.data.routeId ?? thread.last_route_id ?? undefined) ?? findRoute(deps.config, routes, undefined);
    if (!route) { discardUploads(workspace, uploads); return c.json({ error: 'no_route', message: 'No AI model is enabled for your institute yet.' }, 403); }
    try {
      const started = runner.start({ actor, thread, content: body.data.content, route, effort: body.data.effort ?? thread.last_effort ?? '', uploads });
      return streamAttempt(c, started.attemptId, 0);
    } catch (err) {
      discardUploads(workspace, uploads);
      if (err instanceof TurnError) return c.json({ error: err.code, message: err.message }, err.status as 400);
      throw err;
    }
  });

  /** The durable copy of a file sent with a message of this thread, whatever became of the workspace copy. */
  app.get('/:id/attachments/:aid', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const att = attachments.get(String(c.req.param('aid')));
    const m = att ? deps.messages.get(att.message_id) : null;
    if (!att || !m || m.chat_id !== loaded.thread.id) return c.json({ error: 'not_found', message: 'File not found' }, 404);
    let st: fs.Stats;
    try { st = fs.statSync(att.stored_path); } catch { return c.json({ error: 'not_found', message: 'File not found' }, 404); }
    c.header('content-type', att.mime || 'application/octet-stream');
    c.header('content-disposition', `attachment; filename="${encodeURIComponent(att.name)}"`);
    c.header('content-length', String(st.size));
    return c.body(fs.createReadStream(att.stored_path) as never);
  });

  const loadMessage = (c: any, loaded: NonNullable<ReturnType<typeof loadThread>>) => {
    const id = IdParam.safeParse(c.req.param('mid'));
    const m = id.success ? deps.messages.get(id.data) : null;
    return m && m.chat_id === loaded.thread.id ? m : null;
  };

  app.patch('/:id/messages/:mid', async (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const m = loadMessage(c, loaded);
    if (!m) return c.json({ error: 'not_found', message: 'Message not found' }, 404);
    const { actor, thread, resource, adminIds } = loaded;
    const body = MessagePatchSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: 'bad_request', message: body.error.issues[0]?.message ?? 'Invalid fields' }, 400);
    if (m.deleted) return c.json({ error: 'deleted', message: 'This message was deleted.' }, 400);
    const target = messageResource(resource, m, adminIds);
    if (body.data.content !== undefined) {
      const decision = authorize(actor, 'message.edit', target);
      if (decision !== 'allow') {
        return refuse(c, decision, !isDiscussion(thread.visibility) ? 'Editing is available in discussions only.'
          : m.user_id !== actor.id ? 'You can only edit your own messages.' : 'Messages can only be edited within 15 minutes.');
      }
      deps.messages.edit(m.id, body.data.content);
    }
    if (body.data.endorsed !== undefined) {
      const decision = authorize(actor, 'message.endorse', target);
      if (decision !== 'allow') return refuse(c, decision, moderationRefusal(actor, resource, target.adminTouched));
      deps.messages.setEndorsed(m.id, body.data.endorsed, actor.role === 'admin');
    }
    notifyThread(deps, thread);
    return c.json({ message: messageDto(deps, resource, deps.messages.get(m.id)!, actor, adminIds) });
  });

  app.delete('/:id/messages/:mid', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const m = loadMessage(c, loaded);
    if (!m) return c.json({ error: 'not_found', message: 'Message not found' }, 404);
    const { actor, thread, resource, adminIds } = loaded;
    if (m.status === 'running') return c.json({ error: 'turn_in_progress', message: 'Stop the running reply first.' }, 409);
    const target = messageResource(resource, m, adminIds);
    const decision = authorize(actor, 'message.delete', target);
    if (decision !== 'allow') {
      return refuse(c, decision, !isDiscussion(thread.visibility) ? 'Deleting is available in discussions only.'
        : actor.role === 'student' ? 'You can only delete your own messages, within 15 minutes.' : moderationRefusal(actor, resource, target.adminTouched));
    }
    deps.messages.softDelete(m.id, actor.role === 'admin');
    notifyThread(deps, thread);
    return c.json({ ok: true });
  });

  app.get('/:id/stream', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const attemptId = c.req.query('attempt') ?? deps.broker.runningForChat(loaded.thread.id);
    if (!attemptId) return c.json({ error: 'not_running', message: 'Nothing is running in this chat.' }, 404);
    const a = deps.broker.get(attemptId);
    if (!a || a.chatId !== loaded.thread.id) return c.json({ error: 'not_found', message: 'Unknown attempt' }, 404);
    const from = Number(c.req.header('last-event-id') ?? c.req.query('from') ?? -1) + 1;
    return streamAttempt(c, attemptId, Number.isFinite(from) && from > 0 ? from : 0);
  });

  // Only whoever summoned the AI, or a moderator of the thread, may stop it.
  app.post('/:id/stop', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const attemptId = deps.broker.runningForChat(loaded.thread.id);
    const attempt = attemptId ? deps.broker.get(attemptId) : null;
    if (attempt && attempt.userId !== loaded.actor.id && authorize(loaded.actor, 'thread.moderate', loaded.resource) !== 'allow') {
      return c.json({ error: 'forbidden', message: 'Only the person who asked the AI can stop its reply.' }, 403);
    }
    if (attemptId) runner.stop(attemptId);
    return c.json({ ok: true, stopped: Boolean(attemptId) });
  });

  app.post('/:id/answer', async (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const body = z.object({ requestId: z.string(), answers: z.record(z.string(), z.array(z.string())) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'requestId and answers are required' }, 400);
    const pending = runner.pendingQuestions.get(body.data.requestId);
    const attempt = pending ? deps.broker.get(pending.attemptId) : null;
    if (!pending || attempt?.chatId !== loaded.thread.id || attempt.userId !== loaded.actor.id) return c.json({ error: 'not_found', message: 'That question has expired.' }, 404);
    runner.answer(body.data.requestId, body.data.answers);
    return c.json({ ok: true });
  });

  app.get('/:id/files', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const { dir, repository } = workspaceOf(loaded.thread, loaded.actor);
    // Bytes and the limit travel with the listing so the panel can show how full the folder is before a turn is refused for it.
    return c.json({ files: listWorkspaceFiles(dir), bytes: directoryBytes(dir), limitBytes: deps.env.SANDBOX_WORKSPACE_MAX_BYTES, repository });
  });

  /**
   * A workspace that passed its size limit stops every turn as it starts, so the
   * agent can never shrink it; the student deletes from the panel instead. The
   * folder belongs to the whole branch family, so any member mid-answer refuses.
   */
  const familyBusy = (thread: ChatRow) => {
    const root = familyRoot(deps, thread);
    return deps.broker.runningForChat(root.id) || deps.threads.branchIds(root.id).some((id) => deps.broker.runningForChat(id));
  };
  app.delete('/:id/files', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    if (familyBusy(loaded.thread)) return c.json({ error: 'turn_in_progress', message: 'Wait for the reply to finish before changing the workspace.' }, 409);
    const { dir } = workspaceOf(loaded.thread, loaded.actor);
    const rel = c.req.query('path');
    if (rel === undefined) {
      const removed = clearWorkspace(dir);
      return c.json({ ok: true, removed, bytes: directoryBytes(dir) });
    }
    if (!deleteWorkspacePath(dir, rel)) return c.json({ error: 'not_found', message: 'File not found' }, 404);
    return c.json({ ok: true, removed: 1, bytes: directoryBytes(dir) });
  });

  app.get('/:id/files/download', (c) => {
    const loaded = loadThread(c);
    if (!loaded) return notFound(c);
    const rel = c.req.query('path') ?? '';
    const base = workspaceOf(loaded.thread, loaded.actor).dir;
    const target = path.resolve(base, rel);
    if (!rel || !target.startsWith(base + path.sep) || target.includes('/.git/')) return c.json({ error: 'not_found', message: 'File not found' }, 404);
    let st: fs.Stats;
    try { st = fs.lstatSync(target); } catch { return c.json({ error: 'not_found', message: 'File not found' }, 404); }
    if (!st.isFile()) return c.json({ error: 'not_found', message: 'File not found' }, 404);
    const name = path.basename(target);
    c.header('content-type', 'application/octet-stream');
    c.header('content-disposition', `attachment; filename="${encodeURIComponent(name)}"`);
    c.header('content-length', String(st.size));
    return c.body(fs.createReadStream(target) as never);
  });

  return app;
}
