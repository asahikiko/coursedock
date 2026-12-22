import type { Db } from './index.ts';

export type CourseSectionRow = { id: number; title: string; content: string; sort_order: number; updated_at: string | null };

/**
 * Course info tabs, the same `course_sections` rows v1 edits. Older databases
 * may hold rows with an empty title (before names were independent of the
 * Markdown heading); `inferredTitle` reproduces the label v1 showed for them.
 */
export function inferredTitle(content: string, index: number): string {
  if (index === 0 && /^#\s+/m.test(content)) return 'Introduction';
  const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(content)?.[1];
  return heading || `Section ${index + 1}`;
}

export function courseInfoRepo(db: Db) {
  const list = db.prepare('SELECT id, title, content, sort_order, updated_at FROM course_sections ORDER BY sort_order, id');
  const get = db.prepare('SELECT id, title, content, sort_order, updated_at FROM course_sections WHERE id = ?');
  const nextOrder = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM course_sections');
  const insert = db.prepare("INSERT INTO course_sections (title, content, sort_order, updated_at) VALUES (?, ?, ?, datetime('now'))");
  const update = db.prepare("UPDATE course_sections SET title = ?, content = ?, updated_at = datetime('now') WHERE id = ?");
  const del = db.prepare('DELETE FROM course_sections WHERE id = ?');
  const legacySite = db.prepare(
    `SELECT li.id FROM library_items li JOIN library_files lf ON lf.item_id = li.id
      WHERE li.scope = 'course' AND lower(lf.name) = 'index.html' ORDER BY li.id LIMIT 1`,
  );
  return {
    list: () => (list.all() as CourseSectionRow[]).map((r, i) => ({ ...r, title: r.title.trim() || inferredTitle(r.content, i) })),
    get: (id: number) => (get.get(id) as CourseSectionRow | undefined) ?? null,
    create: (title: string, content: string) => Number(insert.run(title, content, (nextOrder.get() as { n: number }).n).lastInsertRowid),
    update: (id: number, title: string, content: string) => update.run(title, content, id).changes > 0,
    delete: (id: number) => del.run(id).changes > 0,
    /** The shared Library item whose bundle contains an index.html: the legacy course site at /course/. */
    legacySiteItemId: () => (legacySite.get() as { id: number } | undefined)?.id ?? null,
  };
}
