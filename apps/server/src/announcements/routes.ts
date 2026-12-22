import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ANNOUNCEMENT_LIMITS, AnnouncementEditSchema, AnnouncementInputSchema, AnnouncementPatchSchema, type AnnouncementReply, type AudienceOptions } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import type { Actor } from '../auth/actor.ts';
import { deriveActor } from '../auth/actor.ts';
import { requireAuth, type AuthEnv } from '../auth/middleware.ts';
import { authorize } from '../policy/authorize.ts';
import { nowIso } from '../db/index.ts';
import { removeThreadWorkspaces } from '../sandbox/workspace.ts';
import { logger } from '../util/log.ts';
import { parseAttendance } from '../db/announcements.ts';
import { checkinJson } from './attendance.ts';
import { announcementJson, announcementResource, resolveRecipients } from './service.ts';

const log = logger('announcements');
const { files: FILES_MAX, fileBytes: FILE_MAX_BYTES } = ANNOUNCEMENT_LIMITS;

const fileNameOf = (f: File) => path.basename(String(f.name || 'file')).slice(0, 200) || 'file';
const toIso = (s: string) => new Date(s).toISOString();
const sqliteToIso = (s: string) => new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z').toISOString();

/**
 * Announcements: course staff publish to an audience, every recipient gets a
 * chat that opens with it, students read their own, staff manage what they
 * may (docs/announcements.md).
 */
export function announcementRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));
  const filesDir = path.join(deps.env.dataDir, 'announcements');
  fs.mkdirSync(filesDir, { recursive: true });

  type StoredFile = { name: string; mime: string; size: number; storedPath: string; sha256: string };
  /** Writes uploads under data/announcements, pushing each onto `into` so a caller can remove them on failure. */
  const storeFiles = async (files: File[], into: StoredFile[]) => {
    for (const f of files) {
      const name = fileNameOf(f);
      const bytes = Buffer.from(await f.arrayBuffer());
      const storedPath = path.join(filesDir, crypto.randomBytes(12).toString('hex') + path.extname(name).slice(0, 12));
      fs.writeFileSync(storedPath, bytes, { mode: 0o600 });
      into.push({ name, mime: f.type || 'application/octet-stream', size: bytes.length, storedPath, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
    }
  };
  const uploadLimit = bodyLimit({ maxSize: FILES_MAX * FILE_MAX_BYTES + 1024 * 1024, onError: (c) => c.json({ error: 'too_large', message: `Attachments may be up to ${FILES_MAX} files of 20 MB each.` }, 413) });
  /** The JSON `payload` and the `files` of a multipart announcement request. */
  const readForm = async (c: any) => {
    const body = await c.req.parseBody({ all: true }).catch(() => null);
    if (!body) return null;
    let payload: unknown;
    try { payload = JSON.parse(String(body['payload'] ?? '')); } catch { payload = null; }
    const raw = body['files'];
    return { payload, files: (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((f: unknown): f is File => f instanceof File) };
  };

  const notFound = (c: any) => c.json({ error: 'not_found', message: 'Announcement not found.' }, 404);
  const isStaff = (actor: Actor) => authorize(actor, 'announcement.list') === 'allow';
  /** Loads one announcement for a staff action; students never reach these routes' management paths. */
  const loadForStaff = (c: any, action: 'announcement.read' | 'announcement.manage') => {
    const actor: Actor = c.get('actor');
    const id = Number(c.req.param('id'));
    const row = Number.isInteger(id) ? deps.announcements.get(id) : null;
    if (!row) return { error: notFound(c) };
    const decision = authorize(actor, action, announcementResource(deps, row));
    if (decision === 'notFound') return { error: notFound(c) };
    if (decision === 'forbidden') return { error: c.json({ error: 'forbidden', message: action === 'announcement.manage' ? 'Only a course admin can change an announcement you did not publish.' : 'Not allowed.' }, 403) };
    return { row, actor };
  };

  // Everyone: the announcements delivered to me; staff additionally see what they may read, with stats.
  app.get('/', (c) => {
    const actor = c.get('actor');
    deps.announcements.deliverPending(actor.id, actor.institute);
    const own = deps.announcements.chatIdsFor(actor.id);
    const files = deps.announcements.attachmentsByAnnouncement();
    const staff = isStaff(actor);
    const rows = deps.announcements.list().filter((r) => own.has(r.id) || (staff && authorize(actor, 'announcement.read', announcementResource(deps, r)) === 'allow'));
    return c.json({ announcements: rows.map((r) => announcementJson(deps, actor, r, files.get(r.id) ?? [], own.get(r.id) ?? null)) });
  });

  // The composer's picker: what this staff member may address, with recipient counts.
  app.get('/audience', (c) => {
    const actor = c.get('actor');
    if (!isStaff(actor)) return c.json({ error: 'forbidden', message: 'Course staff only.' }, 403);
    const scope = actor.role === 'admin' ? null : actor.institute;
    const adminIds = deps.users.platformAdminIds();
    const active = deps.users.listActive().filter((u) => scope === null || u.affiliation === scope);
    const options: AudienceOptions = {
      everyone: active.length,
      institutes: Object.values(deps.config.institutes)
        .filter((i) => scope === null || i.id === scope)
        .map((i) => ({ code: i.id, label: i.label, count: active.filter((u) => u.affiliation === i.id).length })),
      groups: scope === null ? deps.announcements.groups() : [],
      people: active
        .map((u) => {
          const a = deriveActor(u, { adminEmails: deps.env.adminEmails, isPlatformAdmin: adminIds.has(u.id), config: deps.config });
          return { userId: u.id, email: u.email, displayName: a.displayName, institute: a.institute, instituteLabel: a.instituteLabel, isStaff: a.role !== 'student' };
        })
        .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.email.localeCompare(b.email)),
    };
    return c.json(options);
  });

  // Publish: multipart with `payload` (JSON, AnnouncementInputSchema) and up to five `files`.
  app.post('/', uploadLimit, async (c) => {
    const actor = c.get('actor');
    if (!isStaff(actor)) return c.json({ error: 'forbidden', message: 'Only course staff can publish announcements.' }, 403);
    const form = await readForm(c);
    if (!form) return c.json({ error: 'bad_request', message: 'Malformed request.' }, 400);
    if (form.payload === null) return c.json({ error: 'bad_request', message: 'The announcement is missing.' }, 400);
    const parsed = AnnouncementInputSchema.safeParse(form.payload);
    if (!parsed.success) return c.json({ error: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Check the announcement.' }, 400);
    const input = parsed.data;
    if (input.attendance && input.aiEnabled) return c.json({ error: 'bad_request', message: 'Replies to an attendance check are saved for course staff; the AI TA cannot answer them.' }, 400);
    const files = form.files;
    if (files.length > FILES_MAX) return c.json({ error: 'bad_request', message: `Attach at most ${FILES_MAX} files.` }, 400);
    const big = files.find((f) => f.size > FILE_MAX_BYTES);
    if (big) return c.json({ error: 'too_large', message: `${fileNameOf(big)} is over 20 MB.` }, 413);

    const resolved = resolveRecipients(deps, input.audience);
    if (!resolved.ok) return c.json({ error: 'bad_request', message: resolved.message }, 400);
    if (authorize(actor, 'announcement.publish', { kind: 'announcement', authorId: actor.id, institutes: resolved.value.institutes }) !== 'allow') {
      return c.json({ error: 'forbidden', message: `Institute TAs announce to ${actor.instituteLabel ?? 'their institute'} students only.` }, 403);
    }
    const recipientCount = new Set([...resolved.value.userIds, ...resolved.value.groups.flatMap((g) => g.memberIds)]).size;
    if (!recipientCount) return c.json({ error: 'bad_request', message: 'Nobody would receive this announcement.' }, 400);
    const now = nowIso();
    const autoArchiveAt = input.autoArchiveAt ? toIso(input.autoArchiveAt) : null;
    if (autoArchiveAt && autoArchiveAt <= now) return c.json({ error: 'bad_request', message: 'The auto-archive time must be in the future.' }, 400);
    const pinUntil = input.pinUntil === 'forever' ? 'forever' : input.pinUntil ? toIso(input.pinUntil) : null;

    const stored: StoredFile[] = [];
    try {
      await storeFiles(files, stored);
      const { id, chats } = deps.announcements.publish({
        authorId: actor.id, title: input.title, content: input.content, aiEnabled: input.aiEnabled, aiInstructions: input.aiInstructions,
        audience: input.audience, audienceLabel: resolved.value.label, deadline: input.deadline ? toIso(input.deadline) : null,
        pinUntil: pinUntil && pinUntil !== 'forever' && pinUntil <= now ? null : pinUntil, autoArchiveAt, attendance: input.attendance, attachments: stored,
      }, { userIds: resolved.value.userIds, groups: resolved.value.groups });
      for (const userId of chats.keys()) deps.bus.emit(userId, { type: 'chats' });
      log.info('published', { id, by: actor.id, recipients: chats.size, audience: input.audience.type, files: stored.length, attendance: input.attendance !== null });
      const row = deps.announcements.get(id)!;
      return c.json({ announcement: announcementJson(deps, actor, row, deps.announcements.attachmentsOf(id), chats.get(actor.id) ?? null) }, 201);
    } catch (err) {
      for (const s of stored) fs.rmSync(s.storedPath, { force: true });
      throw err;
    }
  });

  app.patch('/:id', async (c) => {
    const loaded = loadForStaff(c, 'announcement.manage');
    if ('error' in loaded) return loaded.error;
    const body = AnnouncementPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Nothing to change.' }, 400);
    if (body.data.archived !== undefined) deps.announcements.setArchived(loaded.row.id, body.data.archived);
    if (body.data.pinUntil !== undefined) deps.announcements.setPinUntil(loaded.row.id, body.data.pinUntil === 'forever' ? 'forever' : body.data.pinUntil ? toIso(body.data.pinUntil) : null);
    for (const userId of deps.announcements.recipientIds(loaded.row.id)) deps.bus.emit(userId, { type: 'chats' }); // pin and archive state shows in every recipient's list
    const row = deps.announcements.get(loaded.row.id)!;
    return c.json({ announcement: announcementJson(deps, loaded.actor, row, deps.announcements.attachmentsOf(row.id), deps.announcements.chatIdsFor(loaded.actor.id).get(row.id) ?? null) });
  });

  // Edit: multipart like publishing, with `payload` (AnnouncementEditSchema) and any new `files`. Every delivery chat shows the new version.
  app.put('/:id', uploadLimit, async (c) => {
    const loaded = loadForStaff(c, 'announcement.manage');
    if ('error' in loaded) return loaded.error;
    const { row, actor } = loaded;
    if (row.assignment_id !== null) return notFound(c); // an assignment's announcement changes with the assignment
    const form = await readForm(c);
    if (!form || form.payload === null) return c.json({ error: 'bad_request', message: 'The announcement is missing.' }, 400);
    const parsed = AnnouncementEditSchema.safeParse(form.payload);
    if (!parsed.success) return c.json({ error: 'bad_request', message: parsed.error.issues[0]?.message ?? 'Check the announcement.' }, 400);
    const input = parsed.data;
    const kept = deps.announcements.attachmentsOf(row.id).filter((f) => input.keepAttachmentIds.includes(f.id));
    if (kept.length + form.files.length > FILES_MAX) return c.json({ error: 'bad_request', message: `Attach at most ${FILES_MAX} files.` }, 400);
    const big = form.files.find((f) => f.size > FILE_MAX_BYTES);
    if (big) return c.json({ error: 'too_large', message: `${fileNameOf(big)} is over 20 MB.` }, 413);

    const stored: StoredFile[] = [];
    try {
      await storeFiles(form.files, stored);
      const { chats, orphanedFiles } = deps.announcements.edit(row.id, {
        title: input.title, content: input.content, deadline: input.deadline ? toIso(input.deadline) : null,
        aiInstructions: input.aiInstructions, keepAttachmentIds: kept.map((f) => f.id), add: stored,
      });
      for (const file of orphanedFiles) fs.rm(file, { force: true }, () => {});
      // Open chats refetch the new opening message and files; sidebars pick up the new title.
      const recipients = new Set(deps.announcements.recipientIds(row.id));
      for (const userId of recipients) deps.bus.emit(userId, { type: 'chats' });
      for (const chat of chats) {
        const owners = chat.groupId === null ? [chat.userId] : deps.announcements.activeMembersOf(chat.groupId).map((m) => m.id);
        for (const userId of owners) deps.bus.emit(userId, { type: 'thread', chatId: chat.id, visibility: chat.groupId === null ? 'private' : 'group' });
      }
      log.info('edited', { id: row.id, by: actor.id, chats: chats.length, added: stored.length, removed: orphanedFiles.length });
      const fresh = deps.announcements.get(row.id)!;
      return c.json({ announcement: announcementJson(deps, actor, fresh, deps.announcements.attachmentsOf(row.id), deps.announcements.chatIdsFor(actor.id).get(row.id) ?? null) });
    } catch (err) {
      for (const s of stored) fs.rmSync(s.storedPath, { force: true });
      throw err;
    }
  });

  // Retract: chats without a student reply disappear; replied ones are kept for their owners.
  app.delete('/:id', (c) => {
    const loaded = loadForStaff(c, 'announcement.manage');
    if ('error' in loaded) return loaded.error;
    const recipients = deps.announcements.recipientIds(loaded.row.id);
    const { removedChats, orphanedFiles } = deps.announcements.retract(loaded.row.id);
    // A group's shared chat has one workspace per member who used the AI; all of them go with it.
    for (const chat of removedChats) removeThreadWorkspaces(deps.env.dataDir, chat.id);
    for (const file of orphanedFiles) fs.rm(file, { force: true }, () => {});
    for (const userId of recipients) deps.bus.emit(userId, { type: 'chats' });
    const retainedChats = recipients.length - new Set(removedChats.map((chat) => chat.user_id)).size;
    log.info('retracted', { id: loaded.row.id, by: loaded.actor.id, removedChats: removedChats.length, retainedChats });
    return c.json({ ok: true, removedChats: removedChats.length, retainedChats });
  });

  app.get('/:id/replies', (c) => {
    const loaded = loadForStaff(c, 'announcement.read');
    if ('error' in loaded) return loaded.error;
    const deadline = loaded.row.deadline;
    const attendance = parseAttendance(loaded.row.attendance);
    const checkins = attendance ? deps.announcements.checkins(loaded.row.id) : null;
    const replies: AnnouncementReply[] = deps.announcements.replies(loaded.row.id).map((r) => {
      const firstReplyAt = sqliteToIso(r.messages[0]!.createdAt);
      const checkin = checkins?.get(r.userId);
      return {
        userId: r.userId, email: r.email, displayName: r.displayName || r.email.split('@')[0] || r.email,
        instituteLabel: r.institute ? deps.config.institutes[r.institute]?.label ?? null : null,
        chatId: r.chatId, firstReplyAt, late: deadline ? firstReplyAt > deadline : null,
        messages: r.messages.map((m) => ({ content: m.content, createdAt: sqliteToIso(m.createdAt) })),
        checkin: attendance && checkin ? checkinJson(attendance, checkin) : null,
      };
    });
    return c.json({ replies });
  });

  // One attachment: recipients open their own, staff open what they may read. Others see nothing.
  app.get('/:id/attachments/:attachmentId', (c) => {
    const actor = c.get('actor');
    const id = Number(c.req.param('id'));
    const file = deps.announcements.attachment(c.req.param('attachmentId'));
    if (!file || file.announcement_id !== id) return notFound(c);
    const row = deps.announcements.get(id);
    if (!row) return notFound(c);
    const allowed = deps.announcements.isRecipient(id, actor.id) || authorize(actor, 'announcement.read', announcementResource(deps, row)) === 'allow';
    if (!allowed) return notFound(c);
    let stat: fs.Stats;
    try { stat = fs.statSync(file.stored_path); } catch { return c.json({ error: 'not_found', message: 'The file is no longer on the server.' }, 404); }
    const inline = c.req.query('inline') === '1' && (file.mime === 'application/pdf' || file.mime.startsWith('image/'));
    const safe = encodeURIComponent(file.name).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
    const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
    return c.body(Readable.toWeb(fs.createReadStream(file.stored_path)) as ReadableStream, 200, {
      'Content-Type': file.mime || 'application/octet-stream',
      'Content-Length': String(stat.size),
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${safe}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  return app;
}
