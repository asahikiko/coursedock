import type { MessagePart } from '@coursedock/contracts';
import type { Db } from './index.ts';
import type { AuthorColumns } from './threads.ts';
import { attachmentsRepo } from './attachments.ts';

export type MessageRow = AuthorColumns & {
  id: number;
  chat_id: number;
  role: 'user' | 'assistant';
  content: string;
  parts_json: string | null;
  attempt_id: string | null;
  status: 'complete' | 'running' | 'error';
  created_at: string;
  duration_ms: number | null;
  /** The sender of a user message; null for the AI. */
  user_id: number | null;
  endorsed: number;
  /** Soft-deleted: content is emptied and the row stays as a tombstone. */
  deleted: number;
  edited_at: string | null;
  /** A course admin endorsed or deleted it; an institute TA may not undo that. */
  moderated_by_admin: number;
  /** Copied into this chat when it was branched: the chat the copy came from. */
  inherited_from_chat_id: number | null;
};

const COLS = `m.id, m.chat_id, m.role, m.content, m.parts_json, m.attempt_id, m.status, m.created_at, u.duration_ms,
  m.user_id, m.endorsed, m.deleted, m.edited_at, m.moderated_by_admin, m.inherited_from_chat_id,
  a.nickname AS author_nickname, a.legal_name AS author_legal_name, a.email AS author_email, a.avatar AS author_avatar,
  a.staff_role AS author_staff_role, a.affiliation AS author_affiliation`;
const FROM = `FROM messages m LEFT JOIN usage_log u ON u.attempt_id = m.attempt_id LEFT JOIN users a ON a.id = m.user_id`;

export function messagesRepo(db: Db) {
  // Deleted rows are listed as tombstones so a discussion still reads; their content is empty.
  const list = db.prepare(`SELECT ${COLS} ${FROM} WHERE m.chat_id = ? AND m.role IN ('user','assistant') ORDER BY m.id`);
  const insertUser = db.prepare(
    `INSERT INTO messages (chat_id, role, content, user_id, status) VALUES (?, 'user', ?, ?, 'complete')`,
  );
  const insertAssistant = db.prepare(
    `INSERT INTO messages (chat_id, role, content, attempt_id, status) VALUES (?, 'assistant', '', ?, 'running')`,
  );
  // A finished assistant-role message with no turn behind it: the opening message of an assignment chat, as v1 seeded it.
  const insertNote = db.prepare(
    `INSERT INTO messages (chat_id, role, content, status) VALUES (?, 'assistant', ?, 'complete')`,
  );
  const finalize = db.prepare(
    `UPDATE messages SET content = ?, parts_json = ?, status = ? WHERE id = ?`,
  );
  const get = db.prepare(`SELECT ${COLS} ${FROM} WHERE m.id = ?`);
  const countRunning = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND status = 'running'`);
  const edit = db.prepare(`UPDATE messages SET content = ?, edited_at = datetime('now') WHERE id = ?`);
  const softDelete = db.prepare(
    `UPDATE messages SET deleted = 1, content = '', parts_json = NULL, endorsed = 0, moderated_by_admin = MAX(moderated_by_admin, ?) WHERE id = ?`,
  );
  const setEndorsed = db.prepare(`UPDATE messages SET endorsed = ?, moderated_by_admin = MAX(moderated_by_admin, ?) WHERE id = ?`);
  const authorIds = db.prepare(`SELECT DISTINCT user_id FROM messages WHERE chat_id = ? AND deleted = 0 AND user_id IS NOT NULL`);
  // The rows a branch inherits: the conversation through the branch point, tombstones and the harness's private columns left out.
  const throughMessage = db.prepare(
    `SELECT id, role, content, user_id, parts_json, attempt_id, status, created_at FROM messages
      WHERE chat_id = ? AND id <= ? AND deleted = 0 AND role IN ('user', 'assistant') AND status != 'running' ORDER BY id`,
  );
  const insertCopy = db.prepare(
    `INSERT INTO messages (chat_id, role, content, user_id, parts_json, attempt_id, status, created_at, inherited_from_chat_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // Everything a copy carries: the finished conversation, tombstones and running rows left out.
  const allFinished = db.prepare(
    `SELECT id, role, content, user_id, parts_json, attempt_id, status, created_at FROM messages
      WHERE chat_id = ? AND deleted = 0 AND role IN ('user', 'assistant') AND status != 'running' ORDER BY id`,
  );
  const attachments = attachmentsRepo(db);
  type CopyRow = Pick<MessageRow, 'id' | 'role' | 'content' | 'user_id' | 'parts_json' | 'attempt_id' | 'status' | 'created_at'>;
  return {
    listForChat: (chatId: number) => list.all(chatId) as MessageRow[],
    insertUser: (chatId: number, userId: number, content: string) =>
      Number(insertUser.run(chatId, content, userId).lastInsertRowid),
    insertAssistantPlaceholder: (chatId: number, attemptId: string) =>
      Number(insertAssistant.run(chatId, attemptId).lastInsertRowid),
    insertNote: (chatId: number, content: string) => Number(insertNote.run(chatId, content).lastInsertRowid),
    finalizeAssistant: (id: number, content: string, parts: MessagePart[], status: 'complete' | 'error') =>
      finalize.run(content, JSON.stringify(parts), status, id),
    get: (id: number) => (get.get(id) as MessageRow | undefined) ?? null,
    hasRunning: (chatId: number) => (countRunning.get(chatId) as { n: number }).n > 0,
    edit: (id: number, content: string) => edit.run(content, id),
    /** `adminMark` stamps the row when a course admin deleted it, so the decision outlives the admin. */
    softDelete: (id: number, adminMark: boolean) => softDelete.run(adminMark ? 1 : 0, id),
    setEndorsed: (id: number, endorsed: boolean, adminMark: boolean) => setEndorsed.run(endorsed ? 1 : 0, adminMark ? 1 : 0, id),
    /** Everyone who wrote a surviving message in the chat. */
    authorIds: (chatId: number) => (authorIds.all(chatId) as Array<{ user_id: number }>).map((r) => r.user_id),
    /**
     * Copies `srcChatId`'s conversation through `throughMessageId` into `destChatId`,
     * in order, each row stamped with where it came from. The copies keep their
     * timestamps, parts and attempt id, so a copied reply renders exactly as the
     * original (activity cards and "Worked for" included). Returns how many rows were copied.
     */
    copyThrough: (srcChatId: number, destChatId: number, throughMessageId: number) => {
      const rows = throughMessage.all(srcChatId, throughMessageId) as CopyRow[];
      for (const r of rows) {
        const id = Number(insertCopy.run(destChatId, r.role, r.content, r.user_id, r.parts_json, r.attempt_id, r.status, r.created_at, srcChatId).lastInsertRowid);
        attachments.copy(r.id, id);
      }
      return rows.length;
    },
    /**
     * Duplicates a whole conversation into `destChatId` (v1's copy-to-group): the
     * copies keep their authors, parts, attempt ids and timestamps but are not
     * marked inherited, since the new chat is a fresh shared copy rather than a
     * branch of the original. Returns how many rows were copied.
     */
    copyAll: (srcChatId: number, destChatId: number) => {
      const rows = allFinished.all(srcChatId) as CopyRow[];
      for (const r of rows) {
        const id = Number(insertCopy.run(destChatId, r.role, r.content, r.user_id, r.parts_json, r.attempt_id, r.status, r.created_at, null).lastInsertRowid);
        attachments.copy(r.id, id);
      }
      return rows.length;
    },
  };
}

export function parseParts(row: MessageRow): MessagePart[] | null {
  if (!row.parts_json) return null;
  try {
    return JSON.parse(row.parts_json) as MessagePart[];
  } catch {
    return null;
  }
}
