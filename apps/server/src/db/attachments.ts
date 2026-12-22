import crypto from 'node:crypto';
import type { Db } from './index.ts';

/** v1's `attachments` table, reused for files sent with a chat message. */
export type AttachmentRow = {
  id: string;
  message_id: number;
  user_id: number;
  name: string;
  mime: string;
  size: number;
  /** The durable copy under data/uploads; the workspace holds a hard link or copy the student may delete. */
  stored_path: string;
  /** `uploads/<name>` in the chat workspace, where the AI TA reads it; null on v1-era rows, which were never placed there. */
  workspace_path: string | null;
};

const COLS = 'id, message_id, user_id, name, mime, size, stored_path, workspace_path';

export function attachmentsRepo(db: Db) {
  const ofMessage = db.prepare(`SELECT ${COLS} FROM attachments WHERE message_id = ? ORDER BY rowid`);
  const byId = db.prepare(`SELECT ${COLS} FROM attachments WHERE id = ?`);
  const insert = db.prepare(`INSERT INTO attachments (id, message_id, user_id, name, mime, size, stored_path, workspace_path, extracted_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`);
  return {
    ofMessage: (messageId: number) => ofMessage.all(messageId) as AttachmentRow[],
    get: (id: string) => (byId.get(id) as AttachmentRow | undefined) ?? null,
    insert: (row: AttachmentRow) => insert.run(row.id, row.message_id, row.user_id, row.name, row.mime, row.size, row.stored_path, row.workspace_path),
    /** A copied message keeps its files: new rows under new ids, pointing at the same durable copy. */
    copy: (fromMessageId: number, toMessageId: number) => {
      for (const a of ofMessage.all(fromMessageId) as AttachmentRow[]) {
        insert.run(crypto.randomBytes(10).toString('hex'), toMessageId, a.user_id, a.name, a.mime, a.size, a.stored_path, a.workspace_path);
      }
    },
  };
}
