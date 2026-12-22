import crypto from 'node:crypto';
import path from 'node:path';
import { ATTENDANCE_RADIUS, type AnnouncementAudience, type GeoPoint } from '@coursedock/contracts';
import type { Db } from './index.ts';
import { nowIso } from './index.ts';

/**
 * Announcements: v1's `announcements`, `announcement_attachments` and
 * `announcement_deliveries` rows, read and written in place. An announcement is
 * delivered as the opening message of one private chat per recipient
 * (`chats.announcement_id`), or of one shared chat per project group when the
 * audience is groups (as v1 did), so it reads like any other chat and student
 * replies land where staff can see them. Pinning and archiving are properties
 * of the announcement (`pin_until`, `archived`, v2's `auto_archive_at`) and are
 * computed at read time, so no scheduler is needed.
 */
export type AnnouncementRow = {
  id: number;
  user_id: number;
  title: string;
  content: string;
  backend_instruction: string | null;
  ai_enabled: number;
  audience: string | null;
  deadline: string | null;
  pin_until: string | null;
  archived: number;
  auto_archive_at: string | null;
  /** JSON attendance settings; null unless replying is an attendance check. */
  attendance: string | null;
  created_at: string;
  edited_at: string | null;
  assignment_id: number | null;
  author_name: string | null;
  author_email: string;
  recipients: number;
  replied: number;
};

export type AnnouncementAttachmentRow = { id: string; announcement_id: number; name: string; mime: string; size: number; stored_path: string; position: number };

/** What an attendance check measures replies against: the venue, when staff named one, and the radius that counts as inside. */
export type AttendanceSettings = { venue: GeoPoint | null; radiusM: number };

export type CheckinRow = {
  announcement_id: number;
  user_id: number;
  chat_id: number | null;
  message_id: number | null;
  latitude: number;
  longitude: number;
  accuracy_m: number | null;
  ip: string | null;
  ip_country: string | null;
  created_at: string;
};

export type AnnouncementDraft = {
  authorId: number;
  title: string;
  content: string;
  aiEnabled: boolean;
  aiInstructions: string | null;
  audience: AnnouncementAudience;
  audienceLabel: string;
  deadline: string | null;
  pinUntil: string | null;
  autoArchiveAt: string | null;
  attendance: AttendanceSettings | null;
  attachments: Array<{ name: string; mime: string; size: number; storedPath: string; sha256: string }>;
};

/** v1's stored JSON: institutes live under `affiliations`, and a display `label` rides along for v1's admin list. */
type StoredAudience =
  | { type: 'everyone'; label?: string }
  | { type: 'affiliations'; affiliations: string[]; label?: string }
  | { type: 'groups'; groupIds: number[]; label?: string }
  | { type: 'users'; emails: string[]; label?: string };

export function parseAudience(json: string | null): AnnouncementAudience {
  if (!json) return { type: 'everyone' };
  let raw: StoredAudience;
  try { raw = JSON.parse(json) as StoredAudience; } catch { return { type: 'everyone' }; }
  switch (raw?.type) {
    case 'affiliations': {
      const institutes = [...new Set((raw.affiliations ?? []).map((a) => String(a).trim().toLowerCase()).filter(Boolean))];
      return institutes.length ? { type: 'institutes', institutes } : { type: 'everyone' };
    }
    case 'groups': {
      const groupIds = [...new Set((raw.groupIds ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
      return groupIds.length ? { type: 'groups', groupIds } : { type: 'everyone' };
    }
    case 'users': {
      const emails = [...new Set((raw.emails ?? []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
      return emails.length ? { type: 'users', emails } : { type: 'everyone' };
    }
    default:
      return { type: 'everyone' };
  }
}

/** The attendance settings of a row, or null when it is not an attendance check. Unreadable JSON still counts as one, without a venue. */
export function parseAttendance(json: string | null): AttendanceSettings | null {
  if (json === null) return null;
  let raw: { venue?: Partial<GeoPoint> | null; radiusM?: unknown } = {};
  try { raw = JSON.parse(json) ?? {}; } catch { /* keep the defaults */ }
  const v = raw.venue;
  const venue = v && Number.isFinite(v.latitude) && Number.isFinite(v.longitude)
    ? { latitude: Number(v.latitude), longitude: Number(v.longitude), accuracyM: Number.isFinite(v.accuracyM) ? Number(v.accuracyM) : null }
    : null;
  return { venue, radiusM: Number.isFinite(raw.radiusM) ? Number(raw.radiusM) : ATTENDANCE_RADIUS.default };
}

export function serializeAudience(audience: AnnouncementAudience, label: string): string {
  const stored: StoredAudience =
    audience.type === 'institutes' ? { type: 'affiliations', affiliations: audience.institutes, label }
      : audience.type === 'groups' ? { type: 'groups', groupIds: audience.groupIds, label }
        : audience.type === 'users' ? { type: 'users', emails: audience.emails, label }
          : { type: 'everyone', label };
  return JSON.stringify(stored);
}

/** Whether an `everyone`/institute announcement reaches an account with this institute (late registrants inherit these, as in v1). */
export function audienceIncludesInstitute(audience: AnnouncementAudience, institute: string | null): boolean {
  if (audience.type === 'everyone') return true;
  if (audience.type === 'institutes') return institute !== null && audience.institutes.includes(institute);
  return false;
}

/**
 * v1 seeded the opening message as `**title**\n\ncontent` plus a `⏰ **Deadline:**`
 * line; v2 stores the body alone and shows title and deadline in the chat
 * header, so legacy openings are trimmed to the body when displayed.
 */
export function stripLegacyOpening(content: string, title: string): string {
  let body = content;
  const heading = `**${title.trim()}**`;
  if (body.startsWith(heading)) body = body.slice(heading.length).replace(/^\s+/, '');
  body = body.replace(/\n+⏰ \*\*Deadline:\*\*[^\n]*\s*$/, '');
  return body;
}

export const chatTitleFor = (title: string) => title.slice(0, 60);

const COLS = `a.id, a.user_id, a.title, a.content, a.backend_instruction, a.ai_enabled, a.audience, a.deadline, a.pin_until,
  a.archived, a.auto_archive_at, a.attendance, a.created_at, a.edited_at, a.assignment_id,
  COALESCE(u.nickname, u.legal_name) AS author_name, u.email AS author_email,
  (SELECT COUNT(DISTINCT d.user_id) FROM announcement_deliveries d WHERE d.announcement_id = a.id) AS recipients,
  (SELECT COUNT(DISTINCT COALESCE(m.user_id, c.user_id)) FROM chats c JOIN messages m ON m.chat_id = c.id
     WHERE c.announcement_id = a.id AND m.role = 'user' AND m.deleted = 0) AS replied`;
const FROM = 'FROM announcements a JOIN users u ON u.id = a.user_id';

export function announcementsRepo(db: Db) {
  const list = db.prepare(`SELECT ${COLS} ${FROM} WHERE a.assignment_id IS NULL ORDER BY a.id DESC`);
  const get = db.prepare(`SELECT ${COLS} ${FROM} WHERE a.id = ?`);
  const forChat = db.prepare(`SELECT ${COLS} ${FROM} JOIN chats c ON c.announcement_id = a.id WHERE c.id = ?`);
  // The chat that delivered each announcement to this account: their own private one, or the shared chat of a group they are in.
  const chatIdsFor = db.prepare(
    `SELECT announcement_id, MIN(id) AS chat_id FROM (
       SELECT c.announcement_id, c.id FROM chats c WHERE c.user_id = ? AND c.announcement_id IS NOT NULL AND c.group_id IS NULL
       UNION ALL
       SELECT c.announcement_id, c.id FROM chats c JOIN group_members gm ON gm.group_id = c.group_id AND gm.user_id = ? WHERE c.announcement_id IS NOT NULL
     ) GROUP BY announcement_id`,
  );
  const delivered = db.prepare(
    `SELECT 1 FROM announcement_deliveries WHERE announcement_id = ? AND user_id = ?
     UNION SELECT 1 FROM chats WHERE announcement_id = ? AND user_id = ? LIMIT 1`,
  );
  const pending = db.prepare(
    `SELECT ${COLS} ${FROM}
      WHERE a.assignment_id IS NULL AND a.archived = 0 AND (a.auto_archive_at IS NULL OR a.auto_archive_at > ?)
        AND NOT EXISTS (SELECT 1 FROM announcement_deliveries d WHERE d.announcement_id = a.id AND d.user_id = ?)
        AND NOT EXISTS (SELECT 1 FROM chats c WHERE c.announcement_id = a.id AND c.user_id = ?)
      ORDER BY a.id`,
  );
  const attachments = db.prepare(
    'SELECT id, announcement_id, name, mime, size, stored_path, position FROM announcement_attachments WHERE announcement_id = ? ORDER BY position, rowid',
  );
  const allAttachments = db.prepare('SELECT id, announcement_id, name, mime, size, stored_path, position FROM announcement_attachments ORDER BY announcement_id, position, rowid');
  const attachment = db.prepare('SELECT id, announcement_id, name, mime, size, stored_path, position FROM announcement_attachments WHERE id = ?');
  const insert = db.prepare(
    `INSERT INTO announcements (user_id, title, content, backend_instruction, ai_enabled, audience, deadline, pin_until, archived, auto_archive_at, attendance)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  );
  const insertAttachment = db.prepare(
    `INSERT INTO announcement_attachments (id, announcement_id, name, mime, size, stored_path, extracted_text, sha256, position) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  );
  const insertChat = db.prepare('INSERT INTO chats (user_id, title, announcement_id, announcement_ai_enabled) VALUES (?, ?, ?, ?)');
  // A group delivery is one chat shared by the group; v1 recorded the publishing admin as its owner.
  const insertGroupChat = db.prepare('INSERT INTO chats (user_id, group_id, title, announcement_id, announcement_ai_enabled) VALUES (?, ?, ?, ?, ?)');
  const insertOpening = db.prepare("INSERT INTO messages (chat_id, role, content, status) VALUES (?, 'assistant', ?, 'complete')");
  // v1 shows attachments from per-message rows that share the announcement's file, so a chat opened in v1 still lists them.
  const insertChatAttachment = db.prepare('INSERT INTO attachments (id, message_id, user_id, name, mime, size, stored_path) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insertDelivery = db.prepare(
    `INSERT OR IGNORE INTO announcement_deliveries (announcement_id, user_id, chat_id, status, attempts, delivered_at) VALUES (?, ?, ?, 'delivered', 1, datetime('now'))`,
  );
  const setArchived = db.prepare('UPDATE announcements SET archived = ? WHERE id = ?');
  const setPinUntil = db.prepare('UPDATE announcements SET pin_until = ? WHERE id = ?');
  const update = db.prepare(
    `UPDATE announcements SET title = ?, content = ?, deadline = ?, backend_instruction = CASE WHEN ai_enabled = 1 THEN ? ELSE backend_instruction END, edited_at = ? WHERE id = ?`,
  );
  const deleteAttachment = db.prepare('DELETE FROM announcement_attachments WHERE id = ?');
  const setChatTitles = db.prepare('UPDATE chats SET title = ? WHERE announcement_id = ?');
  // Each delivery chat's opening message: the announcement as the recipient first read it.
  const openings = db.prepare(
    `SELECT c.id AS chat_id, c.user_id, c.group_id, m.id AS message_id FROM chats c
       JOIN messages m ON m.id = (SELECT MIN(id) FROM messages WHERE chat_id = c.id) AND m.role = 'assistant'
      WHERE c.announcement_id = ?`,
  );
  const setOpening = db.prepare('UPDATE messages SET content = ? WHERE id = ?');
  const deleteOpeningFiles = db.prepare('DELETE FROM attachments WHERE message_id = ?');
  const unrepliedChats = db.prepare(
    `SELECT c.id, c.user_id, c.group_id FROM chats c WHERE c.announcement_id = ?
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND m.role = 'user' AND m.deleted = 0)`,
  );
  const deleteChat = db.prepare('DELETE FROM chats WHERE id = ?');
  const deleteAnnouncement = db.prepare('DELETE FROM announcements WHERE id = ?');
  const pathReferenced = db.prepare('SELECT 1 FROM attachments WHERE stored_path = ? LIMIT 1');
  const replies = db.prepare(
    `SELECT c.id AS chat_id, u.id AS user_id, u.email, COALESCE(u.nickname, u.legal_name) AS display_name, u.affiliation, m.content, m.created_at
       FROM chats c JOIN messages m ON m.chat_id = c.id JOIN users u ON u.id = COALESCE(m.user_id, c.user_id)
      WHERE c.announcement_id = ? AND m.role = 'user' AND m.deleted = 0
      ORDER BY u.id, m.id`,
  );
  const recipientIds = db.prepare('SELECT DISTINCT user_id FROM announcement_deliveries WHERE announcement_id = ? UNION SELECT DISTINCT user_id FROM chats WHERE announcement_id = ?');
  const groups = db.prepare(
    `SELECT g.id, g.name, (SELECT COUNT(*) FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = g.id AND u.disabled = 0) AS count
       FROM groups g ORDER BY g.name`,
  );
  // The first check-in stands: a second reply, or the same reply sent twice, changes nothing.
  const insertCheckin = db.prepare(
    `INSERT OR IGNORE INTO announcement_checkins (announcement_id, user_id, chat_id, message_id, latitude, longitude, accuracy_m, ip, ip_country, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const CHECKIN_COLS = 'announcement_id, user_id, chat_id, message_id, latitude, longitude, accuracy_m, ip, ip_country, created_at';
  const checkin = db.prepare(`SELECT ${CHECKIN_COLS} FROM announcement_checkins WHERE announcement_id = ? AND user_id = ?`);
  const checkins = db.prepare(`SELECT ${CHECKIN_COLS} FROM announcement_checkins WHERE announcement_id = ?`);
  const checkinCount = db.prepare('SELECT COUNT(*) AS n FROM announcement_checkins WHERE announcement_id = ?');
  const activeMembers = db.prepare(
    'SELECT u.id, u.affiliation FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? AND u.disabled = 0',
  );

  type Seedable = { id: number; user_id: number; title: string; content: string; ai_enabled: number };
  const open = (ann: Seedable, files: AnnouncementAttachmentRow[], chatId: number) => {
    const messageId = Number(insertOpening.run(chatId, ann.content).lastInsertRowid);
    for (const f of files) {
      insertChatAttachment.run(crypto.randomBytes(12).toString('hex') + path.extname(f.stored_path).slice(0, 12), messageId, ann.user_id, f.name, f.mime, f.size, f.stored_path);
    }
  };
  /** Seeds one recipient's chat with the opening message, its attachment references and the ledger row. */
  const seed = (ann: Seedable, files: AnnouncementAttachmentRow[], userId: number): number => {
    const chatId = Number(insertChat.run(userId, chatTitleFor(ann.title), ann.id, ann.ai_enabled === 0 ? 0 : 1).lastInsertRowid);
    open(ann, files, chatId);
    insertDelivery.run(ann.id, userId, chatId);
    return chatId;
  };
  /** Seeds one shared chat for a group (v1's group delivery), with a ledger row per member pointing at it. */
  const seedGroup = (ann: Seedable, files: AnnouncementAttachmentRow[], groupId: number, memberIds: number[]): number => {
    const chatId = Number(insertGroupChat.run(ann.user_id, groupId, chatTitleFor(ann.title), ann.id, ann.ai_enabled === 0 ? 0 : 1).lastInsertRowid);
    open(ann, files, chatId);
    for (const userId of memberIds) insertDelivery.run(ann.id, userId, chatId);
    return chatId;
  };

  const transaction = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  return {
    list: () => list.all() as AnnouncementRow[],
    get: (id: number) => (get.get(id) as AnnouncementRow | undefined) ?? null,
    /** The announcement a chat delivers, or null for ordinary chats and for retracted announcements. */
    forChat: (chatId: number) => (forChat.get(chatId) as AnnouncementRow | undefined) ?? null,
    /** The chat that delivered each announcement to the caller: their own, or their group's shared one. */
    chatIdsFor: (userId: number) => new Map((chatIdsFor.all(userId, userId) as Array<{ announcement_id: number; chat_id: number }>).map((r) => [r.announcement_id, r.chat_id])),
    isRecipient: (announcementId: number, userId: number) => Boolean(delivered.get(announcementId, userId, announcementId, userId)),
    /** Everyone who holds a chat for this announcement, for change notifications. */
    recipientIds: (announcementId: number) => (recipientIds.all(announcementId, announcementId) as Array<{ user_id: number }>).map((r) => r.user_id),
    attachmentsOf: (announcementId: number) => attachments.all(announcementId) as AnnouncementAttachmentRow[],
    attachmentsByAnnouncement: () => {
      const out = new Map<number, AnnouncementAttachmentRow[]>();
      for (const r of allAttachments.all() as AnnouncementAttachmentRow[]) {
        if (!out.has(r.announcement_id)) out.set(r.announcement_id, []);
        out.get(r.announcement_id)!.push(r);
      }
      return out;
    },
    attachment: (id: string) => (attachment.get(id) as AnnouncementAttachmentRow | undefined) ?? null,
    groups: () => groups.all() as Array<{ id: number; name: string; count: number }>,
    activeMembersOf: (groupId: number) => activeMembers.all(groupId) as Array<{ id: number; affiliation: string | null }>,

    /**
     * Inserts the announcement, its attachment templates and the delivery chats,
     * atomically: one private chat per person in `userIds`, and one shared chat
     * per group in `groups` with a ledger row for each of its members. Returns
     * the chat each recipient received it in.
     */
    publish: (draft: AnnouncementDraft, recipients: { userIds: number[]; groups?: Array<{ id: number; memberIds: number[] }> }) =>
      transaction(() => {
        const id = Number(insert.run(
          draft.authorId, draft.title, draft.content, draft.aiEnabled ? draft.aiInstructions : null, draft.aiEnabled ? 1 : 0,
          serializeAudience(draft.audience, draft.audienceLabel), draft.deadline, draft.pinUntil, draft.autoArchiveAt,
          draft.attendance ? JSON.stringify(draft.attendance) : null,
        ).lastInsertRowid);
        draft.attachments.forEach((f, i) => insertAttachment.run(crypto.randomBytes(12).toString('hex'), id, f.name, f.mime, f.size, f.storedPath, f.sha256, i));
        const files = attachments.all(id) as AnnouncementAttachmentRow[];
        const ann = { id, user_id: draft.authorId, title: draft.title, content: draft.content, ai_enabled: draft.aiEnabled ? 1 : 0 };
        const chats = new Map<number, number>();
        for (const userId of new Set(recipients.userIds)) chats.set(userId, seed(ann, files, userId));
        for (const g of recipients.groups ?? []) {
          const chatId = seedGroup(ann, files, g.id, g.memberIds);
          for (const userId of g.memberIds) if (!chats.has(userId)) chats.set(userId, chatId);
        }
        return { id, chats };
      }),

    /**
     * Delivers every active `everyone` / matching-institute announcement this
     * account has not received yet: accounts created after a publish inherit
     * them, as in v1, but not archived ones.
     */
    deliverPending: (userId: number, institute: string | null): number[] => {
      const rows = (pending.all(nowIso(), userId, userId) as AnnouncementRow[]).filter((a) => audienceIncludesInstitute(parseAudience(a.audience), institute));
      if (!rows.length) return [];
      return transaction(() => rows.map((a) => seed(a, attachments.all(a.id) as AnnouncementAttachmentRow[], userId)));
    },

    setArchived: (id: number, archived: boolean) => setArchived.run(archived ? 1 : 0, id).changes > 0,
    setPinUntil: (id: number, pinUntil: string | null) => setPinUntil.run(pinUntil, id).changes > 0,

    /**
     * Edits a published announcement in place: the row, every delivery chat's
     * title and opening message, and the files (kept ones by id, then the new
     * ones). Returns the chats it touched and the stored files nothing
     * references any more.
     */
    edit: (id: number, change: { title: string; content: string; deadline: string | null; aiInstructions: string | null; keepAttachmentIds: string[]; add: AnnouncementDraft['attachments'] }) =>
      transaction(() => {
        const row = get.get(id) as AnnouncementRow;
        const before = attachments.all(id) as AnnouncementAttachmentRow[];
        const removed = before.filter((f) => !change.keepAttachmentIds.includes(f.id));
        for (const f of removed) deleteAttachment.run(f.id);
        change.add.forEach((f, i) => insertAttachment.run(crypto.randomBytes(12).toString('hex'), id, f.name, f.mime, f.size, f.storedPath, f.sha256, before.length + i));
        update.run(change.title, change.content, change.deadline, change.aiInstructions, nowIso(), id);
        setChatTitles.run(chatTitleFor(change.title), id);
        const files = attachments.all(id) as AnnouncementAttachmentRow[];
        const chats = openings.all(id) as Array<{ chat_id: number; user_id: number; group_id: number | null; message_id: number }>;
        for (const c of chats) {
          setOpening.run(change.content, c.message_id);
          deleteOpeningFiles.run(c.message_id);
          for (const f of files) insertChatAttachment.run(crypto.randomBytes(12).toString('hex') + path.extname(f.stored_path).slice(0, 12), c.message_id, row.user_id, f.name, f.mime, f.size, f.stored_path);
        }
        const orphanedFiles = [...new Set(removed.map((f) => f.stored_path))].filter((p) => !pathReferenced.get(p) && !files.some((f) => f.stored_path === p));
        return { chats: chats.map((c) => ({ id: c.chat_id, userId: c.user_id, groupId: c.group_id })), orphanedFiles };
      }),

    /**
     * Retracts an announcement: delivery chats nobody replied in are deleted,
     * chats with a student reply stay (their `announcement_id` dangles, as in
     * v1, and the reply mode stays snapshotted on the chat). A group's shared
     * chat follows the same rule. Returns the chats removed and the stored files
     * no retained chat references any more.
     */
    retract: (id: number) =>
      transaction(() => {
        const files = attachments.all(id) as AnnouncementAttachmentRow[];
        const removed = unrepliedChats.all(id) as Array<{ id: number; user_id: number; group_id: number | null }>;
        for (const c of removed) deleteChat.run(c.id);
        deleteAnnouncement.run(id);
        const orphanedFiles = [...new Set(files.map((f) => f.stored_path))].filter((p) => !pathReferenced.get(p));
        return { removedChats: removed, orphanedFiles };
      }),

    /** One account's check-in for an attendance check, or null while they have not replied. */
    checkin: (announcementId: number, userId: number) => (checkin.get(announcementId, userId) as CheckinRow | undefined) ?? null,
    /** Every check-in of an attendance check, by account. */
    checkins: (announcementId: number) => new Map((checkins.all(announcementId) as CheckinRow[]).map((r) => [r.user_id, r])),
    checkinCount: (announcementId: number) => (checkinCount.get(announcementId) as { n: number }).n,
    /**
     * Records where a reply to an attendance check came from. Returns false
     * when the account had already checked in, and the earlier row is kept.
     */
    recordCheckin: (row: { announcementId: number; userId: number; chatId: number; messageId: number; point: GeoPoint; ip: string | null; ipCountry: string | null }) =>
      insertCheckin.run(row.announcementId, row.userId, row.chatId, row.messageId, row.point.latitude, row.point.longitude, row.point.accuracyM, row.ip, row.ipCountry, nowIso()).changes > 0,

    replies: (id: number) => {
      const out = new Map<number, { userId: number; email: string; displayName: string | null; institute: string | null; chatId: number; messages: Array<{ content: string; createdAt: string }> }>();
      for (const r of replies.all(id) as Array<{ chat_id: number; user_id: number; email: string; display_name: string | null; affiliation: string | null; content: string; created_at: string }>) {
        if (!out.has(r.user_id)) out.set(r.user_id, { userId: r.user_id, email: r.email, displayName: r.display_name, institute: r.affiliation, chatId: r.chat_id, messages: [] });
        out.get(r.user_id)!.messages.push({ content: r.content, createdAt: r.created_at });
      }
      return [...out.values()];
    },
  };
}
