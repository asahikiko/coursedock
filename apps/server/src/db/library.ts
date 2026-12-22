import type { Db } from './index.ts';

export type LibraryItemRow = {
  id: number;
  user_id: number;
  scope: 'course' | 'personal';
  category: 'material' | 'slides' | 'solutions';
  name: string;
  kind: 'files' | 'repo';
  source_url: string | null;
  created_at: string;
  /** 1 unless the viewing user has a deactivation row. Only present on `visibleFor` rows. */
  active?: number;
};
export type LibraryFileRow = { id: number; item_id: number; name: string; mime: string; size: number; stored_path: string };

/**
 * The Library: the same rows and files v1 manages under data/library. Shared
 * ('course') items are visible to everyone, personal ones to their uploader,
 * and each user keeps their own on/off switch per item (`library_deactivations`).
 */
export function libraryRepo(db: Db) {
  const ITEM_COLS = 'li.id, li.user_id, li.scope, li.category, li.name, li.kind, li.source_url, li.created_at';
  const visible = db.prepare(
    `SELECT ${ITEM_COLS},
            NOT EXISTS (SELECT 1 FROM library_deactivations d WHERE d.item_id = li.id AND d.user_id = ?) AS active
       FROM library_items li
      WHERE li.scope = 'course' OR li.user_id = ?
      ORDER BY li.scope, CASE WHEN li.category IN ('slides', 'solutions') THEN li.created_at END DESC, li.name`,
  );
  const visibleOne = db.prepare(
    `SELECT ${ITEM_COLS},
            NOT EXISTS (SELECT 1 FROM library_deactivations d WHERE d.item_id = li.id AND d.user_id = ?) AS active
       FROM library_items li WHERE li.id = ? AND (li.scope = 'course' OR li.user_id = ?)`,
  );
  const activeFor = db.prepare(
    `SELECT ${ITEM_COLS} FROM library_items li
      WHERE (li.scope = 'course' OR li.user_id = ?)
        AND NOT EXISTS (SELECT 1 FROM library_deactivations d WHERE d.item_id = li.id AND d.user_id = ?)
      ORDER BY li.scope, li.name`,
  );
  const files = db.prepare('SELECT id, item_id, name, mime, size, stored_path FROM library_files WHERE item_id = ? ORDER BY id');
  const insertItem = db.prepare(
    "INSERT INTO library_items (user_id, scope, category, name, mime, size, stored_path, kind, source_url) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)",
  );
  const insertFile = db.prepare('INSERT INTO library_files (item_id, name, mime, size, stored_path) VALUES (?, ?, ?, ?, ?)');
  const rename = db.prepare('UPDATE library_items SET name = ? WHERE id = ?');
  const activate = db.prepare('DELETE FROM library_deactivations WHERE user_id = ? AND item_id = ?');
  const deactivate = db.prepare('INSERT OR IGNORE INTO library_deactivations (user_id, item_id) VALUES (?, ?)');
  const del = db.prepare('DELETE FROM library_items WHERE id = ?');
  return {
    visibleFor: (userId: number) => visible.all(userId, userId) as LibraryItemRow[],
    visibleOne: (userId: number, id: number) => (visibleOne.get(userId, id, userId) as LibraryItemRow | undefined) ?? null,
    /** Items switched on for this user: what a turn stages into the workspace. */
    activeFor: (userId: number) => activeFor.all(userId, userId) as LibraryItemRow[],
    filesOf: (itemId: number) => files.all(itemId) as LibraryFileRow[],
    create: (item: {
      userId: number; scope: 'course' | 'personal'; category: 'material' | 'slides' | 'solutions'; name: string; kind: 'files' | 'repo'; sourceUrl: string | null;
      files: Array<{ name: string; mime: string; size: number; storedPath: string }>;
    }) => {
      db.exec('BEGIN');
      try {
        const size = item.files.reduce((s, f) => s + f.size, 0);
        const mime = item.kind === 'repo' ? 'inode/directory' : '';
        const id = Number(insertItem.run(item.userId, item.scope, item.category, item.name, mime, size, item.kind, item.sourceUrl).lastInsertRowid);
        for (const f of item.files) insertFile.run(id, f.name, f.mime, f.size, f.storedPath);
        db.exec('COMMIT');
        return id;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    rename: (id: number, name: string) => rename.run(name, id),
    setActive: (userId: number, id: number, active: boolean) => (active ? activate.run(userId, id) : deactivate.run(userId, id)),
    /** Removes the rows; the caller deletes the stored files (a repo item stores a directory). */
    delete: (id: number) => del.run(id).changes > 0,
  };
}
